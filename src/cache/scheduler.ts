import { type FSWatcher, watch } from "node:fs";
import { Worker, type WorkerOptions } from "node:worker_threads";
import {
  CACHE_VERSION,
  type FromWorker,
  type Task,
  type TaskResult,
  type ToWorker,
  vdirKey,
} from "./schema.js";

// The background queue of the event cache, owned by the main thread. It never parses a file and
// never opens the database: workers do that. It hands tasks to idle workers, one task per
// directory at a time, restarts a worker that dies (a bounded number of times per task) and stops
// the whole cache when a worker says the cache cannot be used. Nothing here keeps the process alive.

/** Work without its id; the scheduler numbers the tasks it sends. `vdir` is a calendar directory. */
export type TaskInput =
  | { readonly kind: "scan"; readonly vdir: string }
  | { readonly kind: "files"; readonly vdir: string; readonly names: readonly string[] }
  | { readonly kind: "purge" };

export type Enqueued = "new" | "coalesced" | "ignored";

/** Why no more work is done: a worker said so (`unsafe`, `newer`), or the cache was closed. */
export type StopReason = "unsafe" | "newer" | "closed";

export type SchedulerStatus =
  | { readonly running: true; readonly queued: number; readonly active: number }
  | { readonly running: false; readonly reason: StopReason };

export type ResultHook = (task: Task, result: TaskResult) => void;

export interface SchedulerOptions {
  readonly cachePath: string;
  /** the entry point of the workers */
  readonly workerUrl: URL;
  /** how many workers to run (1 to 8) */
  readonly workers: number;
  readonly log: (line: string) => void;
  /** the configured calendar directories: each is watched and indexed now and then */
  readonly dirs: readonly string[];
  /** how often every directory is scanned and the cache purged; 0 turns it off (default 60 s) */
  readonly reconcileMs?: number;
  /** watch the directories for changes (default) */
  readonly watch?: boolean;
  /** called with every finished task */
  readonly onResult?: ResultHook;
  /** how a worker is started; `new Worker(url, options)` unless a test says otherwise */
  readonly newWorker?: (url: URL, options: WorkerOptions) => Worker;
  /** the first delay before a dead worker is restarted; it doubles up to a minute (default 1 s) */
  readonly backoffMs?: number;
  /** how long changes of one directory are collected before they become one task (default 250 ms) */
  readonly debounceMs?: number;
  /** how long one task may take before its worker is stopped and the task queued again (default 120 s) */
  readonly taskMs?: number;
}

export interface Scheduler {
  /** `new`: queued; `coalesced`: the same work was queued or running already; `ignored`: the cache is stopped */
  readonly enqueue: (task: TaskInput) => Enqueued;
  readonly status: () => SchedulerStatus;
  /** called with every finished task (for acknowledgements); may be set later */
  onResult?: ResultHook;
  /** resolves when a worker said it is ready, or `false` when the cache stopped before */
  readonly ready: Promise<boolean>;
  /** releases the watchers, timers and workers; resolves when the workers are gone */
  readonly close: () => Promise<void>;
}

/** Most tries of one task before it is dropped. */
export const MAX_ATTEMPTS = 5;
export const MAX_WORKERS = 8;
export const DEFAULT_RECONCILE_MS = 60_000;
export const DEFAULT_BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 60_000;
export const DEFAULT_DEBOUNCE_MS = 250;
export const DEFAULT_TASK_MS = 120_000;

const PURGE = "purge";

interface Entry {
  readonly kind: Task["kind"];
  /** the directory of a scan or a files task */
  readonly vdir: string | undefined;
  /** the file names of a files task */
  readonly names: Set<string> | undefined;
  /** when the entry was queued: the dispatch order */
  readonly seq: number;
  /** tries behind it when it comes back from a worker that failed */
  attempts: number;
}

interface Slot {
  worker: Worker | undefined;
  /** `starting` until the worker says it is ready, then `idle` or `busy`; `gone` while it is restarted */
  state: "starting" | "idle" | "busy" | "gone";
  task: Task | undefined;
  /** which try of the task the worker is on */
  tries: number;
  /** the next restart delay; it starts over when the worker is ready */
  backoff: number;
  /** fires when the task in the worker takes too long */
  watchdog: Timer | undefined;
}

type Timer = ReturnType<typeof setTimeout>;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const parseResult = (u: unknown): TaskResult | undefined =>
  isRecord(u)
    ? u.kind === "done"
      ? { kind: "done" }
      : u.kind === "newer"
        ? { kind: "newer" }
        : u.kind === "retry"
          ? { kind: "retry", reason: typeof u.reason === "string" ? u.reason : "unspecified" }
          : undefined
    : undefined;

const keyOf = (t: { readonly kind: string; readonly vdir: string | undefined }): string =>
  t.vdir === undefined ? t.kind : `${t.kind}:${t.vdir}`;

const isPlainEventName = (name: string): boolean =>
  name.toLowerCase().endsWith(".ics") && !name.startsWith(".") && !name.includes("/") && !name.includes("\\");

const STOPPED: Record<"unsafe" | "newer", string> = {
  unsafe: "the cache directory cannot be used safely",
  newer: "the cache was made by a newer version of mcp-vdir",
};

/**
 * Starts the workers, the watchers and the periodic scan, and queues one scan per directory and
 * one purge. Nothing runs until a worker says it is ready.
 */
export const startScheduler = (options: SchedulerOptions): Scheduler => {
  const count = Math.min(MAX_WORKERS, Math.max(1, Math.trunc(options.workers) || 1));
  const reconcileMs = options.reconcileMs ?? DEFAULT_RECONCILE_MS;
  const firstBackoff = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const taskMs = options.taskMs ?? DEFAULT_TASK_MS;
  const spawn = options.newWorker ?? ((url: URL, o: WorkerOptions): Worker => new Worker(url, o));
  const dirs = [...new Set(options.dirs.map(vdirKey))].sort();
  const log = options.log;
  let onResult: ResultHook | undefined = options.onResult;

  let stopped: StopReason | undefined;
  let seq = 0;
  let nextId = 1;
  let tick = 0;
  const pending = new Map<string, Entry>();
  /** directories with a task in a worker */
  const busy = new Set<string>();
  /** when a directory (or the purge) last got a task: the one that waited longest goes next */
  const lastDispatch = new Map<string, number>();
  const slots: Slot[] = [];
  const timers = new Set<Timer>();
  const watchers: FSWatcher[] = [];
  const debounced = new Map<string, { names: Set<string>; timer: Timer }>();
  const terminating: Promise<void>[] = [];
  let interval: ReturnType<typeof setInterval> | undefined;
  let settleReady: (ready: boolean) => void = () => undefined;
  const ready = new Promise<boolean>((resolve) => {
    settleReady = resolve;
  });

  const release = (): void => {
    for (const t of timers) clearTimeout(t);
    timers.clear();
    for (const d of debounced.values()) clearTimeout(d.timer);
    debounced.clear();
    if (interval !== undefined) clearInterval(interval);
    interval = undefined;
    for (const w of watchers) w.close();
    watchers.length = 0;
  };

  /** No more work is done; the workers are terminated. */
  const stop = (reason: StopReason): void => {
    if (stopped !== undefined) return;
    stopped = reason;
    if (reason !== "closed") log(`mcp-vdir: cache stopped (${STOPPED[reason]})`);
    pending.clear();
    busy.clear();
    release();
    for (const slot of slots) {
      const { worker } = slot;
      slot.worker = undefined;
      slot.task = undefined;
      slot.watchdog = undefined;
      slot.state = "gone";
      if (worker !== undefined) terminating.push(terminate(worker));
    }
    settleReady(false);
  };

  const terminate = (worker: Worker): Promise<void> =>
    Promise.resolve(worker.terminate()).then(
      () => undefined,
      () => undefined,
    );

  /** Restarts the slot after its delay; the delay doubles with every restart before a worker is ready. */
  const restartLater = (slot: Slot): void => {
    slot.backoff = Math.min(slot.backoff === 0 ? firstBackoff : slot.backoff * 2, MAX_BACKOFF_MS);
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (stopped === undefined) start(slot);
    }, slot.backoff);
    timer.unref();
    timers.add(timer);
  };

  /** Puts a task (back) in the queue; a task that was tried too often is dropped. */
  const requeue = (task: Task, attempts: number): void => {
    if (stopped !== undefined) return;
    if (attempts >= MAX_ATTEMPTS) {
      log(
        `mcp-vdir: cache: gave up on a task for one calendar after ${attempts} failed attempts; the next periodic scan indexes the directory again`,
      );
      return;
    }
    const key = task.kind === "purge" ? PURGE : keyOf({ kind: task.kind, vdir: task.vdir });
    const existing = pending.get(key);
    if (existing !== undefined) {
      existing.attempts = Math.max(existing.attempts, attempts);
      if (existing.names !== undefined && task.kind === "files")
        for (const n of task.names) existing.names.add(n);
      return;
    }
    pending.set(key, {
      kind: task.kind,
      vdir: task.kind === "purge" ? undefined : task.vdir,
      names: task.kind === "files" ? new Set(task.names) : undefined,
      seq: ++seq,
      attempts,
    });
  };

  const taskOf = (e: Entry): Task =>
    e.kind === "scan"
      ? { kind: "scan", id: nextId++, vdir: e.vdir ?? "" }
      : e.kind === "files"
        ? { kind: "files", id: nextId++, vdir: e.vdir ?? "", names: [...(e.names ?? [])].sort() }
        : { kind: "purge", id: nextId++ };

  /** The entry that goes next: the directory that waited longest since its last task, then the oldest request. */
  const next = (): [string, Entry] | undefined => {
    let best: [string, Entry] | undefined;
    let bestRank: [number, number] | undefined;
    for (const entry of pending) {
      const e = entry[1];
      if (e.vdir !== undefined && busy.has(e.vdir)) continue;
      const rank: [number, number] = [lastDispatch.get(e.vdir ?? e.kind) ?? -1, e.seq];
      if (
        bestRank === undefined ||
        rank[0] < bestRank[0] ||
        (rank[0] === bestRank[0] && rank[1] < bestRank[1])
      ) {
        best = entry;
        bestRank = rank;
      }
    }
    return best;
  };

  /** Hands waiting work to every idle worker, one task per directory at a time. */
  const dispatch = (): void => {
    if (stopped !== undefined) return;
    for (const slot of slots) {
      if (slot.state !== "idle" || slot.worker === undefined) continue;
      const pick = next();
      if (pick === undefined) return;
      const [key, e] = pick;
      pending.delete(key);
      const task = taskOf(e);
      if (e.vdir !== undefined) busy.add(e.vdir);
      lastDispatch.set(e.vdir ?? e.kind, ++tick);
      slot.state = "busy";
      slot.task = task;
      slot.tries = e.attempts + 1;
      arm(slot);
      slot.worker.postMessage({ type: "task", task } satisfies ToWorker);
    }
  };

  /** Stops the watchdog of a slot: its task is over. */
  const disarm = (slot: Slot): void => {
    if (slot.watchdog !== undefined) {
      clearTimeout(slot.watchdog);
      timers.delete(slot.watchdog);
    }
    slot.watchdog = undefined;
  };

  /** A worker that does not answer in time counts as hung: its worker is stopped and the task queued again. */
  const arm = (slot: Slot): void => {
    disarm(slot);
    const timer = setTimeout(() => {
      timers.delete(timer);
      slot.watchdog = undefined;
      if (stopped === undefined && slot.state === "busy")
        crash(slot, `did not answer within ${Math.round(taskMs / 1000)} s`);
    }, taskMs);
    timer.unref();
    timers.add(timer);
    slot.watchdog = timer;
  };

  /** A worker is gone or cannot work: its task is queued again and the slot starts over after a delay. */
  const crash = (slot: Slot, what: string): void => {
    if (stopped !== undefined || slot.state === "gone") return;
    disarm(slot);
    const { task, tries, worker } = slot;
    slot.task = undefined;
    if (task !== undefined && task.kind !== "purge") busy.delete(task.vdir);
    slot.worker = undefined;
    slot.state = "gone";
    if (worker !== undefined) terminating.push(terminate(worker));
    if (task !== undefined) requeue(task, tries);
    restartLater(slot);
    log(
      `mcp-vdir: cache worker ${what}${task === undefined ? "" : "; its task is queued again"}; a worker restarts in ${Math.ceil(slot.backoff / 1000)} s`,
    );
  };

  const finish = (slot: Slot, id: number, result: TaskResult): void => {
    const task = slot.task;
    if (task === undefined || task.id !== id) return;
    disarm(slot);
    slot.task = undefined;
    slot.state = "idle";
    if (task.kind !== "purge") busy.delete(task.vdir);
    onResult?.(task, result);
    if (result.kind === "newer") stop("newer");
    else {
      if (result.kind === "retry") requeue(task, slot.tries);
      dispatch();
    }
  };

  const onMessage = (slot: Slot, worker: Worker) => (u: unknown) => {
    if (stopped !== undefined || slot.worker !== worker || !isRecord(u)) return;
    const m = u as FromWorker;
    switch (m.type) {
      case "ready":
        slot.backoff = 0;
        settleReady(true);
        if (slot.state === "starting") slot.state = "idle";
        dispatch();
        break;
      case "log":
        log(String(m.line));
        break;
      case "result": {
        const result = parseResult(m.result);
        if (result === undefined) crash(slot, "sent an unreadable answer");
        else if (typeof m.id === "number" && slot.state === "busy") finish(slot, m.id, result);
        break;
      }
      case "unavailable":
        if (m.reason === "busy" || m.reason === "failed") crash(slot, `is unavailable (${m.reason})`);
        else if (m.reason === "unsafe" || m.reason === "newer") stop(m.reason);
        else crash(slot, "is unavailable");
        break;
      default:
        break;
    }
  };

  const start = (slot: Slot): void => {
    if (stopped !== undefined) return;
    slot.state = "starting";
    let worker: Worker;
    try {
      worker = spawn(options.workerUrl, {
        stdout: false,
        stderr: false,
        env: {},
        workerData: { cachePath: options.cachePath, version: CACHE_VERSION },
      });
    } catch (u) {
      slot.state = "gone";
      restartLater(slot);
      log(`mcp-vdir: cache worker could not be started (${u instanceof Error ? u.message : "error"})`);
      return;
    }
    worker.unref();
    slot.worker = worker;
    worker.on("message", onMessage(slot, worker));
    // an old worker's end must not touch a slot that was restarted meanwhile
    const own = (what: string) => () => {
      if (slot.worker === worker) crash(slot, what);
    };
    worker.on("error", own("failed"));
    worker.on("exit", own("exited before it answered"));
  };

  const enqueue: (task: TaskInput) => Enqueued = (input) => {
    if (stopped !== undefined) return "ignored";
    if (input.kind === "purge") {
      if (pending.has(PURGE)) return "coalesced";
      pending.set(PURGE, { kind: "purge", vdir: undefined, names: undefined, seq: ++seq, attempts: 0 });
      dispatch();
      return "new";
    }
    const vdir = vdirKey(input.vdir);
    const key = keyOf({ kind: input.kind, vdir });
    const waiting = pending.get(key);
    if (waiting !== undefined) {
      if (waiting.names !== undefined && input.kind === "files")
        for (const n of input.names) waiting.names.add(n);
      return "coalesced";
    }
    pending.set(key, {
      kind: input.kind,
      vdir,
      names: input.kind === "files" ? new Set(input.names) : undefined,
      seq: ++seq,
      attempts: 0,
    });
    dispatch();
    const sameRunning = slots.some(
      (s) =>
        s.task !== undefined && s.task.kind !== "purge" && s.task.kind === input.kind && s.task.vdir === vdir,
    );
    return sameRunning ? "coalesced" : "new";
  };

  /** A change in a directory: plain event file names become one files task, anything else a scan. */
  const changed = (dir: string, filename: string | Buffer | null): void => {
    if (stopped !== undefined) return;
    if (typeof filename !== "string" || !isPlainEventName(filename)) {
      enqueue({ kind: "scan", vdir: dir });
      return;
    }
    const waiting = debounced.get(dir);
    if (waiting !== undefined) {
      waiting.names.add(filename);
      return;
    }
    const names = new Set([filename]);
    const timer = setTimeout(() => {
      debounced.delete(dir);
      if (stopped === undefined) enqueue({ kind: "files", vdir: dir, names: [...names].sort() });
    }, debounceMs);
    timer.unref();
    debounced.set(dir, { names, timer });
  };

  const watchDir = (dir: string): void => {
    let reported = false;
    const failed = (u: unknown): void => {
      if (reported) return;
      reported = true;
      log(
        `mcp-vdir: cache: the changes of one calendar directory are not watched (${u instanceof Error ? u.message : "error"}); every directory is still indexed every ${Math.round(reconcileMs / 1000)} s`,
      );
    };
    try {
      const watcher = watch(dir, { persistent: false }, (_type, filename) => changed(dir, filename));
      watcher.on("error", failed);
      watchers.push(watcher);
    } catch (u) {
      failed(u);
    }
  };

  const reconcile = (): void => {
    for (const dir of dirs) enqueue({ kind: "scan", vdir: dir });
    enqueue({ kind: "purge" });
  };

  for (let i = 0; i < count; i++) {
    const slot: Slot = {
      worker: undefined,
      state: "gone",
      task: undefined,
      tries: 0,
      backoff: 0,
      watchdog: undefined,
    };
    slots.push(slot);
    start(slot);
  }
  if (options.watch !== false) for (const dir of dirs) watchDir(dir);
  reconcile();
  if (reconcileMs > 0) {
    interval = setInterval(reconcile, reconcileMs);
    interval.unref();
  }

  return {
    enqueue,
    status: () =>
      stopped !== undefined
        ? { running: false, reason: stopped }
        : {
            running: true,
            queued: pending.size,
            active: slots.filter((s) => s.state === "busy").length,
          },
    get onResult() {
      return onResult;
    },
    set onResult(hook: ResultHook | undefined) {
      onResult = hook;
    },
    ready,
    close: () => {
      stop("closed");
      return Promise.all(terminating).then(() => undefined);
    },
  };
};
