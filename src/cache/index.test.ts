import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { Result } from "effect";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { decodeIcs } from "../ics.js";
import { readCalendar } from "../reader.js";
import { removeDir, runOk, testSettings } from "../testlib.js";
import { readIcsFile } from "../vdir.js";
import { type CacheDeps, cacheDirs, disabledCache, refreshWith, startCache } from "./index.js";
import type { RowsSource } from "./read.js";
import type { Enqueued, Scheduler, SchedulerStatus, StopReason, TaskInput } from "./scheduler.js";
import { type Cache, type RefreshRequest, type StoredRow, vdirKey } from "./schema.js";

const ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//test//EN",
  "BEGIN:VEVENT",
  "UID:u1",
  "DTSTAMP:20261101T000000Z",
  "DTSTART;TZID=Europe/Berlin:20261103T100000",
  "DTEND;TZID=Europe/Berlin:20261103T110000",
  "SUMMARY:Lunch",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");

const FAKE_WORKER = `
import { parentPort } from "node:worker_threads";
parentPort.on("message", (m) => {
  if (m.type === "task") parentPort.postMessage({ type: "got", task: m.task });
  else if (m.type === "finish") parentPort.postMessage({ type: "result", id: m.id, result: { kind: "done" } });
});
parentPort.postMessage({ type: "ready" });
`;

/** A scheduler that only records what is queued and can be told to stop. */
interface Fake extends Scheduler {
  readonly tasks: TaskInput[];
  close: Mock<() => Promise<void>>;
  readonly stop: (reason: StopReason) => void;
}

const fakeScheduler = (state: SchedulerStatus = { running: true, queued: 0, active: 0 }): Fake => {
  const tasks: TaskInput[] = [];
  let current = state;
  return {
    tasks,
    enqueue: (t) => {
      if (!current.running) return "ignored";
      const same = tasks.some(
        (x) => ("vdir" in x ? "vdir" in t && x.vdir === t.vdir : t.kind === "purge") && x.kind === t.kind,
      );
      tasks.push(t);
      return (same ? "coalesced" : "new") satisfies Enqueued;
    },
    status: () => current,
    onResult: undefined,
    ready: Promise.resolve(true),
    close: vi.fn(async () => {
      current = { running: false, reason: "closed" };
    }),
    stop: (reason) => {
      current = { running: false, reason };
    },
  };
};

describe("the cache of the server", () => {
  let dir: string;
  let work: string;
  let home: string;
  let settings: ReturnType<typeof testSettings>;
  let logs: string[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mcp-vdir-cache-"));
    work = join(dir, "work");
    home = join(dir, "home");
    await mkdir(work);
    await mkdir(home);
    settings = testSettings({
      calendars: { work: { path: work }, home: { path: home } },
      cachePath: join(dir, "cache", "cache.sqlite"),
    });
    logs = [];
  });
  afterEach(() => removeDir(dir));

  const deps = (extra: Partial<CacheDeps> = {}): CacheDeps => ({
    workerUrl: new URL("file:///nowhere/worker.js"),
    log: (line) => logs.push(line),
    ...extra,
  });

  /** A store with the given rows per cache key and a `close` spy. */
  const storeOf = (
    rows: Readonly<Record<string, readonly StoredRow[]>>,
  ): RowsSource & { readonly closed: Mock<() => void> } => {
    const closed = vi.fn<() => void>();
    return {
      read: (key) =>
        key in rows ? { complete: true, rows: rows[key] ?? [] } : { unavailable: true, reason: "notready" },
      close: closed,
      closed,
    };
  };

  /** The rows an index makes of `a.ics` of this directory. */
  const rowsFor = async (vdir: string): Promise<readonly StoredRow[]> => {
    const read = await readIcsFile(join(vdir, "a.ics"));
    const lines = decodeIcs(read.kind === "ok" ? read.bytes : Buffer.alloc(0));
    return Result.isFailure(lines) || read.kind !== "ok"
      ? []
      : [
          {
            name: "a.ics",
            stamp: read.stamp,
            row: { kind: "event", name: "a.ics", uid: "u1" },
            lines: lines.success,
            warnings: [],
          },
        ];
  };

  const withFake = async (
    fake: Scheduler,
    store: RowsSource,
    extra: Partial<CacheDeps> = {},
  ): Promise<Cache> => startCache(settings, deps({ scheduler: () => fake, open: () => store, ...extra }));

  it("cacheDirs is the sorted set of the calendars' cache keys", () => {
    expect(cacheDirs(settings)).toEqual([vdirKey(home), vdirKey(work)]);
    expect(cacheDirs(testSettings({ calendars: { a: { path: "/x" }, b: { path: "/x" } } }))).toEqual(["/x"]);
    expect(cacheDirs(testSettings())).toEqual([]);
  });

  it("a cache the preflight found unusable is not started", async () => {
    const open = vi.fn<(p: string) => RowsSource>();
    const cache = await startCache({ ...settings, cacheProblem: "unsafe location" }, deps({ open }));
    expect(open).not.toHaveBeenCalled();
    expect(cache.refresh({ kind: "all" })).toEqual({ queued: false, reason: "disabled" });
    await cache.close();
  });

  it("without a calendar nothing is started", async () => {
    const open = vi.fn<(p: string) => RowsSource>();
    const cache = await startCache(testSettings({ cachePath: settings.cachePath }), deps({ open }));
    expect(open).not.toHaveBeenCalled();
    expect(cache.refresh({ kind: "all" })).toEqual({ queued: false, reason: "disabled" });
  });

  it("disabledCache reads the files directly, indexes nothing and answers disabled", async () => {
    await writeFile(join(work, "a.ics"), ICS);
    const cache = disabledCache(settings);
    expect(await runOk(cache.readCalendar(work))).toEqual(await runOk(readCalendar(work)));
    cache.directoryChanged(work);
    expect(cache.refresh({ kind: "all" })).toEqual({ queued: false, reason: "disabled" });
    await cache.close();
  });

  it("reads through the rows when they match the files, without indexing anything", async () => {
    await writeFile(join(work, "a.ics"), ICS);
    const fake = fakeScheduler();
    const cache = await withFake(fake, storeOf({ [vdirKey(work)]: await rowsFor(work) }));
    expect(await runOk(cache.readCalendar(work))).toEqual(await runOk(readCalendar(work)));
    expect(fake.tasks).toEqual([]);
    await cache.close();
  });

  it("a fallback reads the files directly and has the directory indexed in the background", async () => {
    await writeFile(join(work, "a.ics"), ICS);
    const fake = fakeScheduler();
    const cache = await withFake(fake, storeOf({}));
    expect(await runOk(cache.readCalendar(work))).toEqual(await runOk(readCalendar(work)));
    expect(fake.tasks).toEqual([{ kind: "scan", vdir: vdirKey(work) }]);
  });

  it("directoryChanged queues a scan of the directory's cache key", async () => {
    const fake = fakeScheduler();
    const cache = await withFake(fake, storeOf({}));
    cache.directoryChanged(join(work, "sub", ".."));
    expect(fake.tasks).toEqual([{ kind: "scan", vdir: vdirKey(work) }]);
  });

  it("refresh of everything queues a scan per calendar and a purge and answers at once", async () => {
    const fake = fakeScheduler();
    const cache = await withFake(fake, storeOf({}));
    const all = cache.refresh({ kind: "all" });
    expect(all.queued).toBe(true);
    expect(fake.tasks).toEqual([
      { kind: "scan", vdir: vdirKey(home) },
      { kind: "scan", vdir: vdirKey(work) },
      { kind: "purge" },
    ]);
    const text = all.queued ? all.text : "";
    expect(text).toMatch(/^Queued: index every configured calendar \(2\) in the background\. /);
    expect(text).toContain("no calendar file is changed");
    expect(text).toContain("only says that the work is queued, not that it has finished");
    expect(text).not.toContain("queued already");
    expect(logs).toEqual([]);
    await cache.close();
  });

  it("refresh of one calendar queues one scan; of files one files task with the given names", async () => {
    const fake = fakeScheduler();
    const cache = await withFake(fake, storeOf({}));
    const one = cache.refresh({ kind: "calendar", name: "work", vdir: work });
    expect(one.queued && one.text).toMatch(/^Queued: index calendar 'work' in the background\. /);
    const files = cache.refresh({ kind: "files", name: "home", vdir: home, names: ["b.ics", "a.ics"] });
    expect(files.queued && files.text).toMatch(
      /^Queued: read 2 files of calendar 'home' again in the background\. /,
    );
    const single = cache.refresh({ kind: "files", name: "home", vdir: home, names: ["a.ics"] });
    expect(single.queued && single.text).toMatch(/read 1 file of calendar 'home'/);
    expect(fake.tasks).toEqual([
      { kind: "scan", vdir: vdirKey(work) },
      { kind: "files", vdir: vdirKey(home), names: ["b.ics", "a.ics"] },
      { kind: "files", vdir: vdirKey(home), names: ["a.ics"] },
    ]);
    await cache.close();
  });

  it("a repeated identical request coalesces and its text says that it was queued already", async () => {
    const fake = fakeScheduler();
    const cache = await withFake(fake, storeOf({}));
    cache.refresh({ kind: "calendar", name: "work", vdir: work });
    const again = cache.refresh({ kind: "calendar", name: "work", vdir: work });
    expect(again.queued && again.text).toContain("It was queued already.");
    expect(fake.tasks).toHaveLength(2); // both requests were queued; the text tells the second apart
    const every = cache.refresh({ kind: "all" });
    expect(every.queued && every.text).not.toContain("It was queued already."); // the other calendar is new
    await cache.close();
  });

  it("refresh answers not queued with the scheduler's reason and queues nothing", () => {
    const all: RefreshRequest = { kind: "all" };
    const newer = fakeScheduler({ running: false, reason: "newer" });
    expect(refreshWith(newer, [work], all)).toEqual({ queued: false, reason: "newer" });
    for (const reason of ["unsafe", "closed"] as const) {
      const stopped = fakeScheduler({ running: false, reason });
      expect(refreshWith(stopped, [work], all)).toEqual({ queued: false, reason: "unavailable" });
      expect(
        refreshWith(stopped, [work], { kind: "files", name: "work", vdir: work, names: ["a.ics"] }),
      ).toEqual({
        queued: false,
        reason: "unavailable",
      });
      expect(stopped.tasks).toEqual([]);
    }
  });

  it("close stops the scheduler, closes the store and waits no longer than bounded", async () => {
    const slow = fakeScheduler();
    slow.close = vi.fn(() => new Promise<void>(() => undefined));
    const store = storeOf({});
    const cache = await withFake(slow, store, { closeMs: 30 });
    const started = Date.now();
    await cache.close();
    await cache.close();
    expect(Date.now() - started).toBeLessThan(500);
    expect(slow.close).toHaveBeenCalledTimes(1);
    expect(store.closed).toHaveBeenCalledTimes(1);
  });

  it("startCache rejects when no worker becomes ready in time", async () => {
    await expect(
      startCache(settings, deps({ startMs: 100, backoffMs: 10, open: () => storeOf({}) })),
    ).rejects.toThrow(/did not start/);
  });

  it("startCache composes the real scheduler with a worker that answers", async () => {
    const file = join(dir, "fake-worker.mjs");
    await writeFile(file, FAKE_WORKER);
    await writeFile(join(work, "a.ics"), ICS);
    const got: { kind: string; vdir?: string }[] = [];
    const workers: Worker[] = [];
    const cache = await startCache(
      settings,
      deps({
        workerUrl: pathToFileURL(file),
        reconcileMs: 0,
        watch: false,
        open: () => storeOf({}),
        newWorker: (url, o) => {
          const w = new Worker(url, o);
          workers.push(w);
          w.on("message", (u) => {
            const m = u as { type?: string; task?: { kind: string; vdir?: string; id: number } };
            if (m.type === "got" && m.task) {
              got.push({ kind: m.task.kind, vdir: m.task.vdir });
              w.postMessage({ type: "finish", id: m.task.id });
            }
          });
          return w;
        },
      }),
    );
    try {
      await vi.waitFor(() => expect(got.length).toBeGreaterThanOrEqual(3), { timeout: 5000 });
      expect(
        got
          .slice(0, 3)
          .map((t) => t.kind)
          .sort(),
      ).toEqual(["purge", "scan", "scan"]);
      expect(new Set(got.slice(0, 3).flatMap((t) => (t.vdir === undefined ? [] : [t.vdir])))).toEqual(
        new Set([vdirKey(home), vdirKey(work)]),
      );
      expect(cache.refresh({ kind: "calendar", name: "work", vdir: work }).queued).toBe(true);
    } finally {
      await cache.close();
    }
  });

  it("two servers share one database through the real worker and both always see the files", async () => {
    const workerUrl = new URL("../../dist/cache/workerMain.js", import.meta.url);
    const ics = (uid: string, day: string): string =>
      ICS.replace("UID:u1", `UID:${uid}`).replaceAll("20261103", day);
    await writeFile(join(work, "a.ics"), ics("u1", "20261103"));
    await writeFile(join(work, "b.ics"), ics("u2", "20261104"));
    // one server knows both calendars, the other only `work`; both index at their start
    const one = await startCache(settings, deps({ workerUrl, reconcileMs: 0, watch: false }));
    const two = await startCache(
      { ...settings, cacheWorkers: 1, calendars: { work: { path: work } } },
      deps({
        workerUrl,
        reconcileMs: 0,
        watch: false,
      }),
    ).catch((u: unknown) => {
      throw new Error(`${u instanceof Error ? u.message : String(u)}\nlog:\n${logs.join("\n")}`);
    });
    const uids = async (cache: Cache): Promise<readonly string[]> =>
      (await runOk(cache.readCalendar(work))).events.map((e) => e.uid);
    try {
      await vi.waitFor(async () => expect(await uids(one)).toEqual(["u1", "u2"]));
      await vi.waitFor(async () => expect(await uids(two)).toEqual(["u1", "u2"]));
      // a file added by hand: the server told to read it and the other one both show it
      await writeFile(join(work, "c.ics"), ics("u3", "20261105"));
      expect(two.refresh({ kind: "files", name: "work", vdir: work, names: ["c.ics"] }).queued).toBe(true);
      await vi.waitFor(async () => expect(await uids(two)).toEqual(["u1", "u2", "u3"]));
      await vi.waitFor(async () => expect(await uids(one)).toEqual(["u1", "u2", "u3"]));
      // a file removed by hand: after one server scanned, neither shows it, and nothing is stale
      await rm(join(work, "a.ics"));
      expect(one.refresh({ kind: "calendar", name: "work", vdir: work }).queued).toBe(true);
      await vi.waitFor(async () => expect(await uids(one)).toEqual(["u2", "u3"]));
      await vi.waitFor(async () => expect(await uids(two)).toEqual(["u2", "u3"]));
      // both wrote into the same file: the rows are the two remaining files, indexed as a whole
      const stored = await runOk(one.readCalendar(home));
      expect(stored.events).toEqual([]);
      expect(logs.filter((l) => /gave up|stopped/.test(l))).toEqual([]);
    } finally {
      await Promise.all([one.close(), two.close()]);
    }
  });
});
