import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker, type WorkerOptions } from "node:worker_threads";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { removeDir } from "../testlib.js";
import { type Scheduler, type SchedulerOptions, startScheduler } from "./scheduler.js";
import { CACHE_VERSION, type Task, type TaskResult } from "./schema.js";

// The scheduler with a fake worker: a worker script that reports every task it receives and
// answers only when the test tells it to, crashes or says it is unavailable.

const FAKE = `
import { parentPort, workerData } from "node:worker_threads";
const post = (m) => parentPort.postMessage(m);
parentPort.on("message", (m) => {
  if (m.type === "task") {
    post({ type: "got", task: m.task });
    if (workerData.crashOnTask) process.exit(1);
  } else if (m.type === "finish") post({ type: "result", id: m.id, result: m.result ?? { kind: "done" } });
  else if (m.type === "unavailable") post({ type: "unavailable", reason: m.reason });
  else if (m.type === "crash") process.exit(1);
  else if (m.type === "throw") throw new Error("boom");
  else if (m.type === "log") post({ type: "log", line: m.line });
  else if (m.type === "garbage") post(m.message);
});
if (workerData.startUnavailable) post({ type: "unavailable", reason: workerData.startUnavailable });
if (!workerData.silent && !workerData.startUnavailable) post({ type: "ready" });
`;

interface Harness {
  readonly scheduler: Scheduler;
  /** the tasks the workers received, in order */
  readonly received: readonly Task[];
  readonly spawned: readonly Worker[];
  readonly logs: readonly string[];
  readonly options: readonly WorkerOptions[];
  /** the worker that received the task with this id answers */
  readonly answer: (task: Task | undefined, result?: TaskResult) => void;
  readonly tell: (task: Task | undefined, message: Record<string, unknown>) => void;
  /** waits until `n` tasks were received */
  readonly got: (n: number) => Promise<void>;
  /** answers every task as it comes until `done` holds */
  readonly runUntil: (done: () => boolean) => Promise<void>;
}

let fakeUrl: URL;
let tmp: string;
let cachePath: string;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "mcp-vdir-sched-"));
  const file = join(tmp, "fake-worker.mjs");
  await writeFile(file, FAKE);
  fakeUrl = pathToFileURL(file);
  cachePath = join(tmp, "cache.sqlite");
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const start = (
  overrides: Partial<SchedulerOptions> = {},
  behaviour: Record<string, unknown> = {},
): Harness => {
  const received: Task[] = [];
  const spawned: Worker[] = [];
  const logs: string[] = [];
  const options: WorkerOptions[] = [];
  const owner = new Map<number, Worker>();
  const answered = new Set<number>();
  const scheduler = startScheduler({
    cachePath,
    workerUrl: fakeUrl,
    workers: 1,
    log: (line) => logs.push(line),
    dirs: [],
    reconcileMs: 0,
    watch: false,
    backoffMs: 20,
    debounceMs: 30,
    ...overrides,
    newWorker: (url, o) => {
      overrides.newWorker?.(url, o); // a test may fail the start itself
      options.push(o);
      const w = new Worker(url, { ...o, workerData: { ...(o.workerData as object), ...behaviour } });
      spawned.push(w);
      w.on("message", (u) => {
        const m = u as { type?: string; task?: Task };
        if (m.type === "got" && m.task !== undefined) {
          received.push(m.task);
          owner.set(m.task.id, w);
        }
      });
      return w;
    },
  });
  const got = async (n: number): Promise<void> => {
    await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(n), {
      timeout: 5000,
      interval: 10,
    });
  };
  const send = (t: Task | undefined, result: TaskResult | undefined): void => {
    if (t === undefined) return;
    answered.add(t.id);
    owner.get(t.id)?.postMessage({ type: "finish", id: t.id, result });
  };
  return {
    scheduler,
    received,
    spawned,
    logs,
    options,
    got,
    answer: (t, result) => send(t, result),
    tell: (t, message) => {
      if (t !== undefined) owner.get(t.id)?.postMessage(message);
    },
    runUntil: async (done) => {
      for (let guard = 0; guard < 50; guard++) {
        // everything that came so far is answered, then the next task is waited for
        for (const t of received) if (!answered.has(t.id)) send(t, { kind: "done" });
        if (done()) return;
        await got(received.length + 1);
      }
      expect(done()).toBe(true);
    },
  };
};

const scansOf = (h: Harness, vdir: string): readonly Task[] =>
  h.received.filter((t) => t.kind === "scan" && t.vdir === vdir);

describe("scheduler queue", () => {
  let a: string;
  let b: string;

  beforeAll(async () => {
    a = await mkdtemp(join(tmpdir(), "mcp-vdir-a-"));
    b = await mkdtemp(join(tmpdir(), "mcp-vdir-b-"));
  });
  afterAll(async () => {
    await Promise.all([removeDir(a), removeDir(b)]);
  });

  const startOn = (overrides: Partial<SchedulerOptions> = {}, behaviour: Record<string, unknown> = {}) =>
    start({ dirs: [a, b], ...overrides }, behaviour);

  /** Finishes the two start-up scans and the purge; the worker(s) are idle afterwards. */
  const settle = (h: Harness): Promise<void> => h.runUntil(() => h.received.length >= 3);

  it("queues one scan per directory and one purge at start, in order, and hands them to an idle worker", async () => {
    const h = startOn();
    try {
      await h.got(1);
      expect(h.received[0]).toMatchObject({ kind: "scan", vdir: a });
      expect(h.received).toHaveLength(1);
      h.answer(h.received[0]);
      await h.got(2);
      expect(h.received[1]).toMatchObject({ kind: "scan", vdir: b });
      h.answer(h.received[1]);
      await h.got(3);
      expect(h.received[2]).toMatchObject({ kind: "purge" });
      expect(new Set(h.received.map((t) => t.id)).size).toBe(3);
      h.answer(h.received[2]);
      await vi.waitFor(() => expect(h.scheduler.status()).toEqual({ running: true, queued: 0, active: 0 }));
    } finally {
      await h.scheduler.close();
    }
  });

  it("coalesces scan requests: a scan asked for again runs once more, not once per request", async () => {
    const h = startOn();
    try {
      await settle(h);
      expect(h.scheduler.enqueue({ kind: "scan", vdir: a })).toBe("new");
      await h.got(4);
      expect(h.scheduler.enqueue({ kind: "scan", vdir: a })).toBe("coalesced");
      expect(h.scheduler.enqueue({ kind: "scan", vdir: b })).toBe("new");
      expect(h.scheduler.enqueue({ kind: "scan", vdir: b })).toBe("coalesced");
      expect(h.scheduler.status()).toEqual({ running: true, queued: 2, active: 1 });
      h.answer(h.received[3]);
      await h.got(5);
      expect(h.received[4]).toMatchObject({ kind: "scan", vdir: b });
      h.answer(h.received[4]);
      await h.got(6);
      expect(h.received[5]).toMatchObject({ kind: "scan", vdir: a });
      expect(scansOf(h, a)).toHaveLength(3); // start, the request, its repeat
      await vi.waitFor(() => expect(h.scheduler.status()).toMatchObject({ queued: 0 }));
    } finally {
      await h.scheduler.close();
    }
  });

  it("stops a worker that does not answer in time and queues its task again", async () => {
    const h = startOn({ taskMs: 40 });
    try {
      await h.got(1);
      const hung = h.received[0];
      const gone = new Promise<number | undefined>((resolve) =>
        h.spawned[0]?.once("exit", (code) => resolve(code)),
      );
      await vi.waitFor(() =>
        expect(h.logs.some((l) => /did not answer within \d+ s; its task is queued again/.test(l))).toBe(
          true,
        ),
      );
      // the hung worker is terminated and a new one gets the same scan again
      expect(await gone).toBe(1);
      // the other directory goes first (it waited longer), then the queued scan of this one
      await vi.waitFor(() => expect(scansOf(h, a)).toHaveLength(2));
      expect(scansOf(h, a)[1]?.id).not.toBe(hung?.id);
      // the queue goes on with the restarted worker; whether a further task is in it is timing
      expect(h.scheduler.status()).toMatchObject({ running: true });
    } finally {
      await h.scheduler.close();
    }
  });

  it("merges files requests of one directory into one task with sorted names", async () => {
    const h = startOn();
    try {
      await settle(h);
      expect(h.scheduler.enqueue({ kind: "scan", vdir: a })).toBe("new");
      await h.got(4);
      expect(h.scheduler.enqueue({ kind: "files", vdir: a, names: ["b.ics", "a.ics"] })).toBe("new");
      expect(h.scheduler.enqueue({ kind: "files", vdir: a, names: ["a.ics", "c.ics"] })).toBe("coalesced");
      expect(h.scheduler.status()).toMatchObject({ queued: 1 });
      h.answer(h.received[3]);
      await h.got(5);
      expect(h.received[4]).toMatchObject({ kind: "files", vdir: a, names: ["a.ics", "b.ics", "c.ics"] });
    } finally {
      await h.scheduler.close();
    }
  });

  /** With two workers the two start-up scans run at once; which worker reports first is not fixed. */
  const twoScans = (h: Harness): readonly [Task | undefined, Task | undefined] => [
    scansOf(h, a)[0],
    scansOf(h, b)[0],
  ];

  it("a files task is never satisfied by a scan: it stays its own task", async () => {
    const h = startOn({ workers: 2 });
    try {
      await h.got(2);
      const [scanA, scanB] = twoScans(h);
      expect(scanA).toMatchObject({ kind: "scan", vdir: a });
      expect(scanB).toMatchObject({ kind: "scan", vdir: b });
      expect(h.scheduler.enqueue({ kind: "files", vdir: a, names: ["x.ics"] })).toBe("new");
      h.answer(scanB);
      await h.got(3);
      expect(h.received.find((t) => t !== scanA && t !== scanB)).toMatchObject({ kind: "purge" });
      h.answer(scanA);
      await h.got(4);
      expect(h.received[3]).toMatchObject({ kind: "files", vdir: a, names: ["x.ics"] });
      expect(scansOf(h, a)).toHaveLength(1);
    } finally {
      await h.scheduler.close();
    }
  });

  it("never runs two tasks of one directory at the same time", async () => {
    const h = startOn({ workers: 2 });
    try {
      await h.got(2);
      const [scanA, scanB] = twoScans(h);
      expect(scanA).toMatchObject({ kind: "scan", vdir: a });
      expect(scanB).toMatchObject({ kind: "scan", vdir: b });
      expect(h.scheduler.enqueue({ kind: "files", vdir: b, names: ["y.ics"] })).toBe("new");
      h.answer(scanA); // the purge is the only work that may run now
      await h.got(3);
      const purge = h.received.find((t) => t !== scanA && t !== scanB);
      expect(purge).toMatchObject({ kind: "purge" });
      expect(h.scheduler.status()).toEqual({ running: true, queued: 1, active: 2 });
      h.answer(purge);
      await vi.waitFor(() => expect(h.scheduler.status()).toEqual({ running: true, queued: 1, active: 1 }));
      await new Promise((r) => setTimeout(r, 50));
      expect(h.received).toHaveLength(3); // b's scan still runs: the files task keeps waiting
      h.answer(scanB);
      await h.got(4);
      expect(h.received[3]).toMatchObject({ kind: "files", vdir: b, names: ["y.ics"] });
    } finally {
      await h.scheduler.close();
    }
  });

  it("a change during a running scan is not lost: the directory is scanned again afterwards", async () => {
    const h = startOn();
    try {
      await settle(h);
      expect(h.scheduler.enqueue({ kind: "scan", vdir: a })).toBe("new");
      await h.got(4);
      expect(h.scheduler.enqueue({ kind: "scan", vdir: a })).toBe("coalesced");
      expect(h.received).toHaveLength(4);
      h.answer(h.received[3]);
      await h.got(5);
      expect(h.received[4]).toMatchObject({ kind: "scan", vdir: a });
      expect(scansOf(h, a)).toHaveLength(3);
    } finally {
      await h.scheduler.close();
    }
  });

  it("goes round-robin between directories: the one that waited longest is next", async () => {
    const h = startOn();
    try {
      await h.runUntil(() => h.received.length >= 2);
      await h.got(3); // the purge runs while both directories are free
      const purge = h.received[2];
      expect(purge).toMatchObject({ kind: "purge" });
      expect(h.scheduler.enqueue({ kind: "scan", vdir: b })).toBe("new");
      expect(h.scheduler.enqueue({ kind: "scan", vdir: a })).toBe("new");
      h.answer(purge);
      await h.got(4);
      expect(h.received[3]).toMatchObject({ kind: "scan", vdir: a }); // asked later, waited longer
      h.answer(h.received[3]);
      await h.got(5);
      expect(h.received[4]).toMatchObject({ kind: "scan", vdir: b });
    } finally {
      await h.scheduler.close();
    }
  });

  it("starts as many workers as configured, clamped to 1..8, with the cache path and version only", async () => {
    const many = startOn({ workers: 99 });
    try {
      await vi.waitFor(() => expect(many.spawned).toHaveLength(8));
      expect(many.options[0]).toMatchObject({
        workerData: { cachePath, version: CACHE_VERSION },
        stdout: false,
        stderr: false,
        env: {},
      });
    } finally {
      await many.scheduler.close();
    }
    const one = startOn({ workers: 0 });
    try {
      expect(one.spawned).toHaveLength(1);
    } finally {
      await one.scheduler.close();
    }
  });

  it("forwards a worker's log line to the log", async () => {
    const h = startOn();
    try {
      await h.got(1);
      h.tell(h.received[0], { type: "log", line: "from the worker" });
      await vi.waitFor(() => expect(h.logs).toContain("from the worker"));
    } finally {
      await h.scheduler.close();
    }
  });

  it("reports every finished task to the onResult hook", async () => {
    const h = startOn();
    const seen: [Task, TaskResult][] = [];
    h.scheduler.onResult = (task, result) => seen.push([task, result]);
    try {
      await h.got(1);
      const first = h.received[0];
      if (first === undefined) throw new Error("no task");
      h.answer(first);
      await vi.waitFor(() => expect(seen).toEqual([[first, { kind: "done" }]]));
    } finally {
      await h.scheduler.close();
    }
  });

  it("queues a task again when the worker answers retry", async () => {
    const h = startOn();
    try {
      await settle(h);
      expect(h.scheduler.enqueue({ kind: "scan", vdir: a })).toBe("new");
      await h.got(4);
      h.answer(h.received[3], { kind: "retry", reason: "a file changed while it was read" });
      await h.got(5);
      expect(h.received[4]).toMatchObject({ kind: "scan", vdir: a });
      expect(scansOf(h, a)).toHaveLength(3);
    } finally {
      await h.scheduler.close();
    }
  });

  it("keys a directory by its normal absolute path", async () => {
    const h = startOn();
    try {
      await settle(h);
      expect(h.scheduler.enqueue({ kind: "scan", vdir: join(a, "sub", "..") })).toBe("new");
      await h.got(4);
      expect(h.received[3]).toMatchObject({ kind: "scan", vdir: a });
    } finally {
      await h.scheduler.close();
    }
  });
});

describe("scheduler and failing workers", () => {
  let a: string;
  let b: string;

  beforeAll(async () => {
    a = await mkdtemp(join(tmpdir(), "mcp-vdir-a-"));
    b = await mkdtemp(join(tmpdir(), "mcp-vdir-b-"));
  });
  afterAll(async () => {
    await Promise.all([removeDir(a), removeDir(b)]);
  });

  const startOn = (overrides: Partial<SchedulerOptions> = {}, behaviour: Record<string, unknown> = {}) =>
    start({ dirs: [a, b], ...overrides }, behaviour);

  it("a worker that crashes loses nothing: its task is queued again and the slot restarts after a backoff", async () => {
    const h = startOn();
    try {
      await h.got(1);
      h.tell(h.received[0], { type: "crash" });
      await vi.waitFor(() =>
        expect(
          h.logs.some((l) => /cache worker .* before it answered; its task is queued again/.test(l)),
        ).toBe(true),
      );
      await vi.waitFor(() => expect(h.spawned).toHaveLength(2), { timeout: 3000 });
      await h.runUntil(() => scansOf(h, a).length >= 2);
      expect(scansOf(h, a)[0]?.id).not.toBe(scansOf(h, a)[1]?.id);
      expect(h.logs.join("\n")).not.toContain(a);
    } finally {
      await h.scheduler.close();
    }
  });

  it("a worker that says busy or failed is treated like a crash", async () => {
    const h = startOn();
    try {
      await h.got(1);
      h.tell(h.received[0], { type: "unavailable", reason: "busy" });
      await vi.waitFor(() =>
        expect(h.logs.some((l) => /unavailable \(busy\); its task is queued again/.test(l))).toBe(true),
      );
      await vi.waitFor(() => expect(h.spawned).toHaveLength(2), { timeout: 3000 });
      // the other waiting work goes first; the queued-again scan of `a` is left unanswered
      await h.got(2);
      h.answer(h.received[1]);
      await h.got(3);
      h.answer(h.received[2]);
      await vi.waitFor(() => expect(scansOf(h, a)).toHaveLength(2));
      h.tell(scansOf(h, a)[1], { type: "unavailable", reason: "failed" });
      await vi.waitFor(() =>
        expect(h.logs.some((l) => /unavailable \(failed\); its task is queued again/.test(l))).toBe(true),
      );
      await vi.waitFor(() => expect(h.spawned).toHaveLength(3), { timeout: 3000 });
    } finally {
      await h.scheduler.close();
    }
  });

  it("unsafe stops the cache for the rest of the process, with one log line", async () => {
    const h = startOn();
    try {
      await h.got(1);
      h.tell(h.received[0], { type: "unavailable", reason: "unsafe" });
      await vi.waitFor(() => expect(h.scheduler.status()).toEqual({ running: false, reason: "unsafe" }));
      expect(h.logs.filter((l) => /cache stopped/.test(l))).toEqual([
        "mcp-vdir: cache stopped (the cache directory cannot be used safely)",
      ]);
      expect(h.scheduler.enqueue({ kind: "scan", vdir: a })).toBe("ignored");
      await new Promise((r) => setTimeout(r, 80));
      expect(h.spawned).toHaveLength(1);
      expect(h.received).toHaveLength(1);
    } finally {
      await h.scheduler.close();
    }
  });

  it("newer stops the cache the same way, also as a task result", async () => {
    const h = startOn();
    try {
      await h.got(1);
      h.tell(h.received[0], { type: "unavailable", reason: "newer" });
      await vi.waitFor(() => expect(h.scheduler.status()).toEqual({ running: false, reason: "newer" }));
      expect(h.logs.filter((l) => /newer version of mcp-vdir/.test(l))).toHaveLength(1);
    } finally {
      await h.scheduler.close();
    }
    const r = startOn();
    try {
      await r.got(1);
      r.answer(r.received[0], { kind: "newer" });
      await vi.waitFor(() => expect(r.scheduler.status()).toEqual({ running: false, reason: "newer" }));
      expect(r.received).toHaveLength(1);
    } finally {
      await r.scheduler.close();
    }
  });

  it("a task is tried at most five times, then dropped with a log line that names no file", async () => {
    const h = startOn({ workers: 1 }, { crashOnTask: true });
    try {
      await vi.waitFor(() => expect(scansOf(h, a).length >= 5).toBe(true), { timeout: 8000, interval: 20 });
      await vi.waitFor(() =>
        expect(h.logs.some((l) => /gave up on a task .* after 5 failed attempts/.test(l))).toBe(true),
      );
      await new Promise((r) => setTimeout(r, 150));
      expect(scansOf(h, a)).toHaveLength(5);
      expect(h.logs.join("\n")).not.toContain(a);
      expect(h.logs.join("\n")).not.toContain(".ics");
    } finally {
      await h.scheduler.close();
    }
  });

  it("a worker that never says ready gets nothing to do", async () => {
    const h = startOn({ workers: 1 }, { silent: true });
    try {
      await new Promise((r) => setTimeout(r, 150));
      expect(h.received).toEqual([]);
      expect(h.scheduler.status()).toEqual({ running: true, queued: 3, active: 0 });
    } finally {
      await h.scheduler.close();
    }
  });

  it("resolves ready once a worker is ready, and false when the cache stops before", async () => {
    const h = startOn();
    try {
      await expect(h.scheduler.ready).resolves.toBe(true);
    } finally {
      await h.scheduler.close();
    }
    const stopped = startOn({}, { startUnavailable: "unsafe" });
    try {
      await expect(stopped.scheduler.ready).resolves.toBe(false);
      expect(stopped.scheduler.status()).toEqual({ running: false, reason: "unsafe" });
    } finally {
      await stopped.scheduler.close();
    }
  });

  it("an answer that cannot be read, an unknown reason and an uncaught error in the worker all count as a crash", async () => {
    const unreadable = startOn();
    try {
      await unreadable.got(1);
      unreadable.tell(unreadable.received[0], {
        type: "garbage",
        message: { type: "result", id: unreadable.received[0]?.id, result: { kind: "something" } },
      });
      await vi.waitFor(() =>
        expect(
          unreadable.logs.some((l) => /sent an unreadable answer; its task is queued again/.test(l)),
        ).toBe(true),
      );
    } finally {
      await unreadable.scheduler.close();
    }
    const odd = startOn();
    try {
      await odd.got(1);
      odd.tell(odd.received[0], { type: "garbage", message: { type: "unavailable", reason: "odd" } });
      await vi.waitFor(() =>
        expect(odd.logs.some((l) => /is unavailable; its task is queued again/.test(l))).toBe(true),
      );
    } finally {
      await odd.scheduler.close();
    }
    const thrown = startOn();
    try {
      await thrown.got(1);
      thrown.tell(thrown.received[0], { type: "throw" });
      await vi.waitFor(() =>
        expect(thrown.logs.some((l) => /cache worker failed; its task is queued again/.test(l))).toBe(true),
      );
      await vi.waitFor(() => expect(thrown.spawned).toHaveLength(2), { timeout: 3000 });
    } finally {
      await thrown.scheduler.close();
    }
  });

  it("a worker that cannot even be started is logged and tried again later", async () => {
    let attempts = 0;
    const h = start({
      dirs: [a],
      workers: 1,
      backoffMs: 20,
      newWorker: () => {
        attempts++;
        throw new Error("no threads left");
      },
    });
    try {
      await vi.waitFor(() =>
        expect(h.logs.filter((l) => /could not be started \(no threads left\)/.test(l))).toHaveLength(1),
      );
      await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2));
      expect(h.scheduler.status()).toMatchObject({ running: true, active: 0 });
    } finally {
      await h.scheduler.close();
    }
  });

  it("the onResult hook given as an option is called, and may be replaced later", async () => {
    const seen: string[] = [];
    const h = start({
      dirs: [a],
      onResult: (task) => seen.push(`option:${task.kind}`),
    });
    try {
      await h.got(1);
      h.answer(h.received[0]);
      await vi.waitFor(() => expect(seen).toEqual(["option:scan"]));
      h.scheduler.onResult = (task, result) => seen.push(`later:${task.kind}:${result.kind}`);
      await h.got(2);
      h.answer(h.received[1]);
      await vi.waitFor(() => expect(seen).toEqual(["option:scan", "later:purge:done"]));
      expect(h.scheduler.onResult).toBeDefined();
    } finally {
      await h.scheduler.close();
    }
  });

  it("close releases everything: nothing is dispatched, restarted or watched afterwards", async () => {
    const h = startOn();
    await h.got(1);
    h.tell(h.received[0], { type: "crash" });
    await h.scheduler.close();
    await h.scheduler.close();
    expect(h.scheduler.status()).toEqual({ running: false, reason: "closed" });
    expect(h.scheduler.enqueue({ kind: "scan", vdir: a })).toBe("ignored");
    await new Promise((r) => setTimeout(r, 120));
    expect(h.spawned).toHaveLength(1);
    expect(h.received).toHaveLength(1);
  });
});

describe("scheduler sources of work", () => {
  let a: string;

  beforeAll(async () => {
    a = await mkdtemp(join(tmpdir(), "mcp-vdir-a-"));
  });
  afterAll(() => removeDir(a));

  it("the periodic reconcile queues a scan per directory and a purge", async () => {
    const h = start({ dirs: [a], reconcileMs: 60 });
    try {
      await h.runUntil(() => h.received.length >= 6);
      expect(h.received.slice(0, 6).map((t) => t.kind)).toEqual([
        "scan",
        "purge",
        "scan",
        "purge",
        "scan",
        "purge",
      ]);
    } finally {
      await h.scheduler.close();
    }
  });

  it("reconcileMs 0 disables the periodic scan", async () => {
    const h = start({ dirs: [a], reconcileMs: 0 });
    try {
      await h.runUntil(() => h.received.length >= 2);
      await new Promise((r) => setTimeout(r, 120));
      expect(h.received.map((t) => t.kind)).toEqual(["scan", "purge"]);
    } finally {
      await h.scheduler.close();
    }
  });

  it("the watcher turns plain event file changes into files tasks that name every changed file (debounced)", async () => {
    const h = start({ dirs: [a], watch: true, debounceMs: 40 });
    try {
      await h.runUntil(() => h.received.length >= 2);
      await writeFile(join(a, "new.ics"), "x");
      await writeFile(join(a, "new.ics"), "y");
      await writeFile(join(a, "other.ics"), "z");
      // events the file system delivers within the debounce end up in one task; a name may
      // occur in more than one when they come in separate bursts
      const names = (): readonly string[] =>
        h.received.flatMap((t) => (t.kind === "files" ? [...t.names] : [])).sort();
      await h.runUntil(() => ["new.ics", "other.ics"].every((n) => names().includes(n)));
      await new Promise((r) => setTimeout(r, 150));
      expect([...new Set(names())]).toEqual(["new.ics", "other.ics"]);
      expect(h.received.slice(2).every((t) => t.kind === "files" && t.vdir === a)).toBe(true);
      expect(h.received.slice(2).length).toBeLessThanOrEqual(3);
    } finally {
      await h.scheduler.close();
    }
  });

  it("the watcher turns a change without a usable file name into a scan", async () => {
    const h = start({ dirs: [a], watch: true });
    try {
      await h.runUntil(() => h.received.length >= 2);
      await mkdir(join(a, "subdir"));
      await vi.waitFor(() => expect(scansOf(h, a)).toHaveLength(2));
      await rm(join(a, "subdir"), { recursive: true });
    } finally {
      await h.scheduler.close();
    }
  });

  it("a directory whose watcher fails is logged once and still reconciled", async () => {
    const missing = join(a, "missing");
    const h = start({ dirs: [missing], watch: true, reconcileMs: 40 });
    try {
      await vi.waitFor(() => expect(h.logs.filter((l) => /not watched/.test(l))).toHaveLength(1));
      await h.runUntil(() => scansOf(h, missing).length >= 2);
      expect(h.logs.filter((l) => /not watched/.test(l))).toHaveLength(1);
    } finally {
      await h.scheduler.close();
    }
  });
});
