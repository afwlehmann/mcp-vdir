import { readCalendar } from "../reader.js";
import type { Settings } from "../settings.js";
import { createCacheReader, type RowsSource } from "./read.js";
import { type Scheduler, type SchedulerOptions, startScheduler } from "./scheduler.js";
import { type Cache, type RefreshAnswer, type RefreshRequest, vdirKey } from "./schema.js";

// The cache as the tools use it: the queue of the main thread and the reading of one calendar
// through it, composed. It never changes a calendar file, and a tool that cannot use it reads the
// files directly.

export interface CacheDeps {
  /** the entry point of the workers (dist/cache/workerMain.js of the running server) */
  readonly workerUrl: URL;
  readonly log: (line: string) => void;
  readonly reconcileMs?: number;
  readonly watch?: boolean;
  /** how long `close` waits for the workers to end (default 500 ms) */
  readonly closeMs?: number;
  /** how long the start waits for a worker to say it is ready (default 10 s) */
  readonly startMs?: number;
  /** the store of the cache; the SQLite reader of db.ts unless a test provides one */
  readonly open?: (cachePath: string) => RowsSource;
  /** the queue; `startScheduler` unless a test provides one */
  readonly scheduler?: (options: SchedulerOptions) => Scheduler;
  readonly newWorker?: SchedulerOptions["newWorker"];
  readonly backoffMs?: number;
  readonly debounceMs?: number;
  /** how long one task may take before its worker is stopped and the task queued again (default 120 s) */
  readonly taskMs?: number;
}

export const DEFAULT_CLOSE_MS = 500;
export const DEFAULT_START_MS = 10_000;

const BACKGROUND =
  "The work runs in the background and no calendar file is changed: this answer only says that the work is queued, not that it has finished.";

/** The configured calendar directories (the keys of the cache), sorted and without duplicates. */
export const cacheDirs = (settings: Settings): readonly string[] =>
  [...new Set(Object.values(settings.calendars).map((c) => vdirKey(c.path)))].sort();

/**
 * The cache that is not used: every calendar is read from its files, nothing is indexed and
 * `refresh_cache` answers that the cache is disabled.
 */
export const disabledCache = (_settings: Settings): Cache => ({
  readCalendar: (dir) => readCalendar(dir),
  directoryChanged: () => undefined,
  refresh: () => ({ queued: false, reason: "disabled" }),
  close: () => Promise.resolve(),
});

/** Resolves after `ms`; the timer is released at once when the caller stops waiting. */
const delay = (ms: number): { readonly done: Promise<void>; readonly cancel: () => void } => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const done = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timer = undefined;
      resolve();
    }, ms);
  });
  return { done, cancel };
};

const within = async (ms: number, work: Promise<unknown>): Promise<"done" | "timeout"> => {
  const timer = delay(ms);
  const first = await Promise.race([
    work.then(() => "done" as const),
    timer.done.then(() => "timeout" as const),
  ]);
  timer.cancel();
  return first;
};

/** The text of `refresh_cache` for a request that was queued. */
export const queuedText = (request: RefreshRequest, calendars: number, fresh: boolean): string => {
  const scope =
    request.kind === "all"
      ? `index every configured calendar (${calendars})`
      : request.kind === "calendar"
        ? `index calendar '${request.name}'`
        : `read ${request.names.length} file${request.names.length === 1 ? "" : "s"} of calendar '${request.name}' again`;
  return `Queued: ${scope} in the background. ${BACKGROUND}${fresh ? "" : " It was queued already."}`;
};

/**
 * Starts the cache of the server: the workers, the watchers and the reading through the rows.
 * Rejects when no worker becomes ready in time (the caller then runs without the cache). With a
 * cache the preflight found unusable, or without a calendar, nothing is started.
 */
export const startCache = async (settings: Settings, deps: CacheDeps): Promise<Cache> => {
  const dirs = cacheDirs(settings);
  if (settings.cacheProblem !== undefined || dirs.length === 0) return disabledCache(settings);
  const store = (deps.open ?? (await import("./db.js")).reader)(settings.cachePath);
  const scheduler = (deps.scheduler ?? startScheduler)({
    cachePath: settings.cachePath,
    workerUrl: deps.workerUrl,
    workers: settings.cacheWorkers,
    log: deps.log,
    dirs,
    reconcileMs: deps.reconcileMs,
    watch: deps.watch,
    backoffMs: deps.backoffMs,
    debounceMs: deps.debounceMs,
    taskMs: deps.taskMs,
    newWorker: deps.newWorker,
  });
  const reader = createCacheReader({
    source: store,
    changed: (dir) => {
      scheduler.enqueue({ kind: "scan", vdir: dir });
    },
  });
  let closed: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closed ??= (async () => {
      await within(deps.closeMs ?? DEFAULT_CLOSE_MS, scheduler.close());
      store.close();
    })());
  if ((await within(deps.startMs ?? DEFAULT_START_MS, scheduler.ready)) === "timeout") {
    await close();
    throw new Error("mcp-vdir: the cache workers did not start");
  }
  return {
    readCalendar: (dir) => reader.readCalendar(dir),
    directoryChanged: (dir) => {
      scheduler.enqueue({ kind: "scan", vdir: vdirKey(dir) });
    },
    refresh: (request) => refreshWith(scheduler, dirs, request),
    close,
  };
};

/** What `refresh_cache` answers: the work is queued at once, or nothing is done and the answer says why. */
export const refreshWith = (
  scheduler: Scheduler,
  dirs: readonly string[],
  request: RefreshRequest,
): RefreshAnswer => {
  const status = scheduler.status();
  if (!status.running) return { queued: false, reason: status.reason === "newer" ? "newer" : "unavailable" };
  const added: readonly string[] =
    request.kind === "files"
      ? [scheduler.enqueue({ kind: "files", vdir: vdirKey(request.vdir), names: request.names })]
      : request.kind === "calendar"
        ? [scheduler.enqueue({ kind: "scan", vdir: vdirKey(request.vdir) })]
        : [
            ...dirs.map((dir) => scheduler.enqueue({ kind: "scan", vdir: dir })),
            scheduler.enqueue({ kind: "purge" }),
          ];
  const fresh = added.length > 0 && added.includes("new");
  return { queued: true, text: queuedText(request, dirs.length, fresh) };
};
