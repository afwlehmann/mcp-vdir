import { chmod, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { readCalendar } from "../reader.js";
import { removeDir, runOk, tempDir } from "../testlib.js";
import { type FileRead, MAX_FILE_BYTES } from "../vdir.js";
import { openStore, reader, type Store } from "./db.js";
import { rowsToRead } from "./read.js";
import {
  CACHE_DDL,
  CACHE_VERSION,
  type FromWorker,
  type StoredRow,
  type TaskResult,
  type VdirRows,
  vdirKey,
} from "./schema.js";
import {
  checkedTask,
  isPlainEventName,
  parseMessage,
  REASONS,
  readVerdict,
  runTask,
  statVerdict,
} from "./workerMain.js";

// The worker thread of the cache, as the scheduler starts it: the compiled entry of dist/, a
// cache file and temporary calendar directories. The pure decisions are tested in this process.

const WORKER = new URL("../../dist/cache/workerMain.js", import.meta.url);

const ics = (uid: string, extra: readonly string[] = []): string =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//test//EN",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    "DTSTAMP:20261101T000000Z",
    "DTSTART;TZID=Europe/Berlin:20261103T100000",
    "DTEND;TZID=Europe/Berlin:20261103T110000",
    "SUMMARY:Lunch",
    ...extra,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

const root = process.getuid?.() === 0;

interface Box {
  readonly dir: string;
  readonly cal: string;
  readonly cachePath: string;
  /** a further directory next to `cal` */
  readonly more: (name: string) => Promise<string>;
}

const dirs: string[] = [];
const workers: Worker[] = [];

afterEach(async () => {
  await Promise.all(workers.splice(0).map((w) => w.terminate()));
  await Promise.all(dirs.splice(0).map((d) => removeDir(d)));
});

const box = async (): Promise<Box> => {
  const dir = await tempDir();
  dirs.push(dir);
  const cal = join(dir, "cal");
  await mkdir(cal);
  return {
    dir,
    cal,
    cachePath: join(dir, "cache", "cache.sqlite"),
    more: async (name) => {
      const path = join(dir, name);
      await mkdir(path);
      return path;
    },
  };
};

interface Running {
  readonly logs: readonly string[];
  readonly stderr: readonly string[];
  /** the first thing the worker said */
  readonly started: Promise<Extract<FromWorker, { type: "ready" | "unavailable" }>>;
  readonly messages: readonly FromWorker[];
  readonly exit: Promise<number>;
  readonly post: (message: unknown) => void;
  readonly task: (input: Work, timeoutMs?: number) => Promise<TaskResult>;
}

/** Starts a worker on `cachePath` and waits until it is ready or says why it is not. */
const startWorker = (cachePath: string, version = CACHE_VERSION, timeoutMs = 8000): Running => {
  const worker = new Worker(WORKER, {
    workerData: { cachePath, version },
    stdout: false,
    stderr: true,
    env: {},
  });
  workers.push(worker);
  const messages: FromWorker[] = [];
  const logs: string[] = [];
  const stderr: string[] = [];
  worker.stderr?.on("data", (d: Buffer) => stderr.push(d.toString()));
  const exit = new Promise<number>((resolve) => worker.on("exit", resolve));
  let failure: Error | undefined;
  worker.on("error", (e: Error) => {
    failure = e;
  });
  worker.on("message", (m: FromWorker) => {
    messages.push(m);
    if (m.type === "log") logs.push(m.line);
  });
  /** Waits for a message `pick` accepts; a worker that exits or fails first ends the wait. */
  const waitFor = async <A>(pick: () => A | undefined, ms: number): Promise<A> => {
    const deadline = Date.now() + ms;
    for (;;) {
      if (failure !== undefined) throw failure;
      const got = pick();
      if (got !== undefined) return got;
      const ended = await Promise.race([
        exit,
        new Promise<"waiting">((r) => setTimeout(() => r("waiting"), 20)),
      ]);
      if (ended !== "waiting")
        throw new Error(`the worker exited with code ${ended} before it answered (${stderr.join("")})`);
      if (Date.now() > deadline)
        throw new Error(`the worker did not answer in time (${JSON.stringify(messages)})`);
    }
  };
  let nextId = 1;
  return {
    logs,
    stderr,
    messages,
    exit,
    started: waitFor(() => {
      const m = messages.find((x) => x.type === "ready" || x.type === "unavailable");
      return m?.type === "ready" || m?.type === "unavailable" ? m : undefined;
    }, timeoutMs),
    post: (message) => worker.postMessage(message),
    task: (input, timeoutMs = 5000) => {
      const id = nextId++;
      worker.postMessage({ type: "task", task: { ...input, id } });
      return waitFor(() => {
        const m = messages.find((x) => x.type === "result" && x.id === id);
        return m?.type === "result" ? m.result : undefined;
      }, timeoutMs);
    },
  };
};

const scan = (dir: string): Work => ({ kind: "scan", vdir: vdirKey(dir) });

/** A database written by hand with another version. */
const rawDatabase = (path: string, version: number): void => {
  const db = new DatabaseSync(path);
  db.exec(CACHE_DDL.join(";"));
  db.exec(`PRAGMA user_version = ${version}`);
  db.close();
};

const writeFiles = async (dir: string, files: Record<string, string | Buffer>): Promise<void> => {
  await Promise.all(Object.entries(files).map(([name, content]) => writeFile(join(dir, name), content)));
};

/** Work without its id, as the scheduler hands it over. */
interface Work {
  readonly kind: string;
  readonly vdir?: string;
  readonly names?: readonly string[];
}

const rowsOf = (cachePath: string, dir: string): VdirRows => {
  const r = reader(cachePath);
  const got = r.read(vdirKey(dir));
  r.close();
  if ("unavailable" in got) throw new Error(`the cache is unavailable (${got.reason})`);
  return got;
};

describe("the worker's decisions", () => {
  it("isPlainEventName accepts plain .ics names only", () => {
    expect(isPlainEventName("a.ics")).toBe(true);
    expect(isPlainEventName("A_1-x.ICS")).toBe(true);
    for (const bad of [
      "",
      ".a.ics",
      "a",
      "a.ics ",
      "a/b.ics",
      "b\\a.ics",
      "@a.ics",
      `${"a".repeat(201)}.ics`,
    ]) {
      expect(isPlainEventName(bad), bad).toBe(false);
    }
    expect(isPlainEventName(`${"a".repeat(197)}.ics`)).toBe(true);
  });

  it("parseMessage takes a task it knows, says unknown for a task it does not, and ignores the rest", () => {
    expect(parseMessage({ type: "task", task: { kind: "purge", id: 3 } })).toEqual({
      id: 3,
      task: { kind: "purge", id: 3 },
    });
    expect(parseMessage({ type: "task", task: { kind: "scan", id: 1, vdir: "/cal" } })).toEqual({
      id: 1,
      task: { kind: "scan", id: 1, vdir: "/cal" },
    });
    expect(
      parseMessage({ type: "task", task: { kind: "files", id: 2, vdir: "/cal", names: ["b.ics", "a.ics"] } }),
    ).toEqual({
      id: 2,
      task: { kind: "files", id: 2, vdir: "/cal", names: ["b.ics", "a.ics"] },
    });
    expect(parseMessage({ type: "task", task: { kind: "vacuum", id: 9, vdir: "/cal" } })).toEqual({
      id: 9,
      task: undefined,
    });
    expect(parseMessage({ type: "task", task: { kind: "scan", id: 1 } })).toEqual({ id: 1, task: undefined });
    expect(parseMessage({ type: "task", task: { kind: "files", id: 1 } })).toEqual({
      id: 1,
      task: undefined,
    });
    expect(
      parseMessage({ type: "task", task: { kind: "files", id: 1, vdir: "/cal", names: "a.ics" } }),
    ).toEqual({
      id: 1,
      task: undefined,
    });
    expect(parseMessage({ type: "task", task: { kind: "files", id: 1, vdir: "/cal", names: [1] } })).toEqual({
      id: 1,
      task: undefined,
    });
    for (const other of [
      null,
      "task",
      { type: "ping" },
      { type: "task" },
      { type: "task", task: "x" },
      { type: "task", task: { kind: "purge" } },
      { type: "task", task: { kind: "purge", id: "7" } },
    ]) {
      expect(parseMessage(other), JSON.stringify(other)).toBeUndefined();
    }
  });

  it("statVerdict reads a regular file as seen, anything else as skipped, a vanished entry as gone, the rest as retry", () => {
    expect(statVerdict({ ok: true, value: { isFile: () => true } })).toBe("seen");
    expect(statVerdict({ ok: true, value: { isFile: () => false } })).toBe("skipped");
    const error = (code: string): { ok: false; error: unknown } => ({
      ok: false,
      error: Object.assign(new Error("stat"), { code }),
    });
    expect(statVerdict(error("ENOENT"))).toBe("gone");
    for (const code of ["EACCES", "EIO", "EPERM", "ENOTDIR"])
      expect(statVerdict(error(code)), code).toBe("retry");
    expect(statVerdict({ ok: false, error: "strange" })).toBe("retry");
  });

  it("readVerdict makes a row of what was read, none for a non-regular entry, a retry for a changed file", () => {
    const ok = (lines: readonly string[], stamp = "s-read"): FileRead => ({
      kind: "ok",
      bytes: Buffer.from(lines.join("\r\n")),
      etag: "e",
      stamp,
    });
    const plain = ics("u-1").split("\r\n").slice(0, -1);
    expect(readVerdict("a.ics", "s-listed", { ok: true, value: ok(plain) })).toEqual({
      kind: "row",
      row: {
        name: "a.ics",
        stamp: "s-read",
        row: { kind: "event", name: "a.ics", uid: "u-1" },
        lines: plain,
        warnings: [],
      },
    });
    expect(readVerdict("b.ics", "s-listed", { ok: true, value: { kind: "ignored" } })).toEqual({
      kind: "none",
    });
    expect(
      readVerdict("c.ics", "s-listed", { ok: true, value: { kind: "toobig", size: MAX_FILE_BYTES + 1 } }),
    ).toEqual({
      kind: "row",
      row: {
        name: "c.ics",
        stamp: "s-listed",
        row: { kind: "problem", name: "c.ics", message: `skipped, larger than ${MAX_FILE_BYTES} bytes` },
      },
    });
    const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    expect(readVerdict("d.ics", "s-listed", { ok: false, error: denied })).toEqual({
      kind: "row",
      row: {
        name: "d.ics",
        stamp: "s-listed",
        row: { kind: "problem", name: "d.ics", message: "unreadable (EACCES: permission denied)" },
      },
    });
    const changed = Object.assign(new Error("the file changed while it was read"), { code: "ECHANGED" });
    expect(readVerdict("e.ics", "s", { ok: false, error: changed })).toEqual({ kind: "retry" });
  });

  it("a second scan changes nothing when no file changed", async () => {
    const b = await box();
    await writeFile(join(b.cal, "a.ics"), ics("a"));
    const first = await startWorker(b.cachePath);
    await first.started;
    expect(await first.task(scan(b.cal))).toEqual({ kind: "done" });
    const before = rowsOf(b.cachePath, b.cal);
    expect(before.complete).toBe(true);
    expect(await first.task(scan(b.cal))).toEqual({ kind: "done" });
    expect(rowsOf(b.cachePath, b.cal)).toEqual(before);
  });

  /** The store of the sandbox, opened here (the cache directory is made first, as the worker does). */
  const storeOf = async (b: Box): Promise<Store> => {
    await mkdir(dirname(b.cachePath), { recursive: true, mode: 0o700 });
    const outcome = await openStore(b.cachePath, CACHE_VERSION);
    if (!outcome.ok) throw new Error(outcome.reason);
    return outcome.store;
  };

  it("checkedTask asks the store to ensure itself first and turns an unexpected error into a retry", async () => {
    const b = await box();
    const store = await storeOf(b);
    try {
      expect(await checkedTask(store, { kind: "purge", id: 1 })).toEqual({ kind: "done" });
      let asked = 0;
      const fake: Store = {
        ...store,
        ensure: async () => (++asked === 1 ? "busy" : asked === 2 ? "unsafe" : "newer"),
      };
      expect(await checkedTask(fake, { kind: "purge", id: 2 })).toEqual({
        kind: "retry",
        reason: REASONS.ensure("busy"),
      });
      expect(await checkedTask(fake, { kind: "purge", id: 3 })).toEqual({
        kind: "retry",
        reason: REASONS.ensure("unsafe"),
      });
      expect(await checkedTask(fake, { kind: "purge", id: 4 })).toEqual({ kind: "newer" });
      const broken: Store = { ...store, ensure: () => Promise.reject(new Error("EIO")) };
      expect(await checkedTask(broken, { kind: "purge", id: 5 })).toEqual({
        kind: "retry",
        reason: REASONS.internal,
      });
      const throwing: Store = {
        ...store,
        vdirs: () => {
          throw new Error("boom");
        },
      };
      expect(await checkedTask(throwing, { kind: "purge", id: 6 })).toEqual({
        kind: "retry",
        reason: REASONS.write,
      });
    } finally {
      store.close();
    }
  });
});

describe("the worker thread", () => {
  it("says ready, indexes the event files of a directory and forgets a vanished file", async () => {
    const b = await box();
    await writeFiles(b.cal, {
      "b.ics": ics("u-b", ["CLASS:PUBLIC"]),
      "a.ics": ics("u-a"),
      ".hidden.ics": ics("u-hidden"),
      "notes.txt": "not an event",
    });
    const w = await startWorker(b.cachePath);
    expect(await w.started).toEqual({ type: "ready" });
    expect(w.logs).toEqual([]);
    expect(await w.task(scan(b.cal))).toEqual({ kind: "done" });
    const got = rowsOf(b.cachePath, b.cal);
    expect(got).toEqual({
      complete: true,
      rows: [
        {
          name: "a.ics",
          stamp: expect.any(String),
          row: { kind: "event", name: "a.ics", uid: "u-a" },
          lines: expect.any(Array),
          warnings: [],
        },
        {
          name: "b.ics",
          stamp: expect.any(String),
          row: { kind: "event", name: "b.ics", uid: "u-b" },
          lines: expect.any(Array),
          warnings: [],
        },
      ],
    });
    expect(await w.task(scan(b.cal))).toEqual({ kind: "done" });
    await rm(join(b.cal, "b.ics"));
    expect(await w.task(scan(b.cal))).toEqual({ kind: "done" });
    expect(rowsOf(b.cachePath, b.cal).rows.map((r) => r.name)).toEqual(["a.ics"]);
  });

  it("reads a changed file and a new file again", async () => {
    const b = await box();
    await writeFiles(b.cal, { "a.ics": ics("u-a") });
    const w = await startWorker(b.cachePath);
    await w.started;
    await w.task(scan(b.cal));
    await writeFile(join(b.cal, "a.ics"), ics("u-a", ["DESCRIPTION:changed description"]));
    await writeFile(join(b.cal, "c.ics"), ics("u-c"));
    expect(await w.task(scan(b.cal))).toEqual({ kind: "done" });
    const rows = rowsOf(b.cachePath, b.cal).rows;
    expect(rows.map((r) => r.name)).toEqual(["a.ics", "c.ics"]);
    expect(rows[0]?.lines?.some((l) => l === "DESCRIPTION:changed description")).toBe(true);
    expect(rows[1]?.row).toEqual({ kind: "event", name: "c.ics", uid: "u-c" });
  });

  it("forgets a directory that no longer exists", async () => {
    const b = await box();
    const other = await b.more("other");
    await writeFiles(other, { "a.ics": ics("u-a") });
    const w = await startWorker(b.cachePath);
    await w.started;
    await w.task(scan(other));
    expect(rowsOf(b.cachePath, other).rows).toHaveLength(1);
    await removeDir(other);
    expect(await w.task(scan(other))).toEqual({ kind: "done" });
    expect(rowsOf(b.cachePath, other)).toEqual({ complete: false, rows: [] });
  });

  it("a directory that cannot be listed is not marked complete and keeps its rows", async (ctx) => {
    if (root) return ctx.skip();
    const b = await box();
    await writeFiles(b.cal, { "a.ics": ics("u-a") });
    const w = await startWorker(b.cachePath);
    await w.started;
    await w.task(scan(b.cal));
    const before = rowsOf(b.cachePath, b.cal);
    await chmod(b.cal, 0o000);
    try {
      expect(await w.task(scan(b.cal))).toEqual({ kind: "retry", reason: REASONS.list });
      expect(rowsOf(b.cachePath, b.cal)).toEqual(before);
    } finally {
      await chmod(b.cal, 0o700);
    }
  });

  it("hides a file whose event is not public", async () => {
    const b = await box();
    await writeFiles(b.cal, { "p.ics": ics("u-p", ["CLASS:PRIVATE", "SUMMARY:secret stuff"]) });
    const w = await startWorker(b.cachePath);
    await w.started;
    await w.task(scan(b.cal));
    const rows = rowsOf(b.cachePath, b.cal).rows;
    expect(rows).toEqual([
      { name: "p.ics", stamp: expect.any(String), row: { kind: "hidden", name: "p.ics", uid: "u-p" } },
    ]);
    expect("lines" in (rows[0] ?? {})).toBe(false);
  });

  it("stores problem rows for an unreadable file and for one that is not UTF-8, worded as the direct reader", async (ctx) => {
    if (root) return ctx.skip();
    const b = await box();
    await writeFiles(b.cal, {
      "a.ics": Buffer.from([0xff, 0xfe, 0x41]),
      "b.ics": ics("u-b"),
      "c.ics": ics("u-c"),
    });
    await chmod(join(b.cal, "c.ics"), 0o000);
    try {
      const w = await startWorker(b.cachePath);
      await w.started;
      expect(await w.task(scan(b.cal))).toEqual({ kind: "done" });
      const direct = await runOk(readCalendar(b.cal));
      const rows = rowsOf(b.cachePath, b.cal).rows;
      const own = rows.flatMap((r) =>
        r.row.kind === "problem" ? [`${b.cal}/${r.name}: ${r.row.message}`] : [],
      );
      expect(own.sort()).toEqual([...direct.problems].sort());
      expect(direct.problems).toHaveLength(2);
      expect(
        direct.problems.some((p) => p.includes(`${b.cal}/a.ics: the file is not valid UTF-8, skipped`)),
      ).toBe(true);
      expect(direct.problems.some((p) => p.includes(`${b.cal}/c.ics: unreadable (EACCES`))).toBe(true);
      expect(rows.map((r) => r.name)).toEqual(["a.ics", "b.ics", "c.ics"]);
    } finally {
      await chmod(join(b.cal, "c.ics"), 0o600);
    }
  });

  it("a `files` task reads the named files again whatever their stamp, and forgets a name that no longer exists", async () => {
    const b = await box();
    await writeFiles(b.cal, { "a.ics": ics("u-a"), "k.ics": ics("u-k") });
    const w = await startWorker(b.cachePath);
    await w.started;
    await w.task(scan(b.cal));
    const key = vdirKey(b.cal);
    const good = rowsOf(b.cachePath, b.cal).rows.find((r) => r.name === "a.ics");
    const wrong: StoredRow = {
      name: "a.ics",
      stamp: good?.stamp ?? "missing",
      row: { kind: "event", name: "a.ics", uid: "wrong" },
      lines: ["BEGIN:VCALENDAR"],
      warnings: ["bogus"],
    };
    const outcome = await openStore(b.cachePath, CACHE_VERSION);
    if (!outcome.ok) throw new Error(outcome.reason);
    outcome.store.filesCommit(
      key,
      [wrong, { ...wrong, name: "gone.ics", row: { kind: "event", name: "gone.ics", uid: "g" } }],
      [],
      outcome.store.ticket(),
    );
    outcome.store.close();
    const stale = rowsOf(b.cachePath, b.cal).rows;
    expect(stale.map((r) => r.name)).toEqual(["a.ics", "gone.ics", "k.ics"]);
    expect(await w.task({ kind: "files", vdir: key, names: ["a.ics", "gone.ics"] })).toEqual({
      kind: "done",
    });
    const rows = rowsOf(b.cachePath, b.cal).rows;
    expect(rows.map((r) => r.name)).toEqual(["a.ics", "k.ics"]);
    expect(rows[0]).toEqual({
      name: "a.ics",
      stamp: good?.stamp,
      row: { kind: "event", name: "a.ics", uid: "u-a" },
      lines: expect.any(Array),
      warnings: [],
    });
    expect(rows[1]).toEqual(stale.find((r) => r.name === "k.ics"));
  });

  it("a `files` task ignores a name with a path separator and one that is not a plain name", async () => {
    const b = await box();
    await writeFiles(b.cal, { "a.ics": ics("u-a") });
    const w = await startWorker(b.cachePath);
    await w.started;
    await w.task(scan(b.cal));
    const before = rowsOf(b.cachePath, b.cal);
    expect(
      await w.task({
        kind: "files",
        vdir: vdirKey(b.cal),
        names: ["../a.ics", "sub/a.ics", "/a.ics", ".a.ics", "a.tmp", "a.ics/../a.ics"],
      }),
    ).toEqual({ kind: "done" });
    expect(rowsOf(b.cachePath, b.cal)).toEqual(before);
    expect((await readdir(b.dir)).filter((n) => n.endsWith(".ics"))).toEqual([]);
  });

  it("a `files` task drops the row of a file that is not a regular file any more", async () => {
    const b = await box();
    await writeFiles(b.cal, { "a.ics": ics("u-a") });
    const w = await startWorker(b.cachePath);
    await w.started;
    await w.task(scan(b.cal));
    await rm(join(b.cal, "a.ics"));
    await mkdir(join(b.cal, "a.ics"));
    expect(await w.task({ kind: "files", vdir: vdirKey(b.cal), names: ["a.ics"] })).toEqual({ kind: "done" });
    expect(rowsOf(b.cachePath, b.cal).rows).toEqual([]);
  });

  it("a `files` task is retried when a file cannot be looked at", async (ctx) => {
    if (root) return ctx.skip();
    const b = await box();
    await writeFiles(b.cal, { "a.ics": ics("u-a") });
    const w = await startWorker(b.cachePath);
    await w.started;
    const sub = await b.more("sub");
    await mkdir(join(sub, "inner"));
    await writeFile(join(sub, "inner", "a.ics"), ics("u-a"));
    await chmod(sub, 0o000);
    try {
      expect(await w.task({ kind: "files", vdir: vdirKey(join(sub, "inner")), names: ["a.ics"] })).toEqual({
        kind: "retry",
        reason: REASONS.state,
      });
    } finally {
      await chmod(sub, 0o700);
    }
  });

  it("a purge forgets a deleted directory but keeps one that merely cannot be listed", async () => {
    const b = await box();
    const gone = await b.more("gone");
    const locked = await b.more("locked");
    await writeFiles(gone, { "a.ics": ics("u-a") });
    await writeFiles(locked, { "b.ics": ics("u-b") });
    const w = await startWorker(b.cachePath);
    await w.started;
    await w.task(scan(gone));
    await w.task(scan(locked));
    await removeDir(gone);
    if (!root) await chmod(locked, 0o000);
    try {
      expect(await w.task({ kind: "purge" })).toEqual({ kind: "done" });
      expect(rowsOf(b.cachePath, gone)).toEqual({ complete: false, rows: [] });
      const kept = rowsOf(b.cachePath, locked);
      expect(kept.complete).toBe(!root);
      if (!root) expect(kept.rows.map((r) => r.name)).toEqual(["b.ics"]);
    } finally {
      if (!root) await chmod(locked, 0o700);
    }
  });

  it("answers unavailable newer for a database of a higher version and exits with code 1", async () => {
    const b = await box();
    await mkdir(join(b.dir, "cache"));
    rawDatabase(b.cachePath, CACHE_VERSION + 1);
    const w = startWorker(b.cachePath);
    expect(await w.started).toEqual({ type: "unavailable", reason: "newer" });
    expect(await w.exit).toBe(1);
    expect(w.logs).toEqual([]);
  });

  it("answers newer for a task when the database became newer in the meantime", async () => {
    const b = await box();
    const w = await startWorker(b.cachePath);
    await w.started;
    const other = new DatabaseSync(b.cachePath);
    other.exec(`PRAGMA user_version = ${CACHE_VERSION + 1}`);
    other.close();
    expect(await w.task(scan(b.cal))).toEqual({ kind: "newer" });
    expect(await w.task({ kind: "purge" })).toEqual({ kind: "newer" });
  });

  it("answers unavailable busy while another process holds the init lock", async () => {
    const b = await box();
    await mkdir(`${b.cachePath}.lock`, { recursive: true });
    await writeFile(
      join(`${b.cachePath}.lock`, "owner"),
      JSON.stringify({ pid: process.pid, time: Date.now() }),
    );
    const w = startWorker(b.cachePath, CACHE_VERSION, 9000);
    expect(await w.started).toEqual({ type: "unavailable", reason: "busy" });
    expect(await w.exit).toBe(1);
  });

  it("answers unavailable unsafe for a database that is a symbolic link", async () => {
    const b = await box();
    const target = join(b.dir, "elsewhere.sqlite");
    await writeFile(target, "");
    await mkdir(join(b.dir, "cache"));
    await symlink(target, b.cachePath);
    const w = startWorker(b.cachePath);
    expect(await w.started).toEqual({ type: "unavailable", reason: "unsafe" });
    expect(await w.exit).toBe(1);
  });

  it("answers unavailable failed when the worker was started without a cache path", async () => {
    const b = await box();
    const worker = new Worker(WORKER, { workerData: {}, stdout: false, stderr: true, env: {} });
    workers.push(worker);
    const messages: FromWorker[] = [];
    const exit = new Promise<number>((resolve) => worker.on("exit", resolve));
    worker.on("message", (m: FromWorker) => messages.push(m));
    expect(await exit).toBe(1);
    expect(messages).toEqual([{ type: "unavailable", reason: "failed" }]);
    expect(b.dir).toBeDefined();
  });

  it("logs a line when a corrupt database was set aside, then says ready", async () => {
    const b = await box();
    await mkdir(join(b.dir, "cache"));
    await writeFile(b.cachePath, Buffer.alloc(4096, 0x5a));
    const w = await startWorker(b.cachePath);
    expect(await w.started).toEqual({ type: "ready" });
    expect(w.logs).toHaveLength(1);
    expect(w.logs[0]).toMatch(/damaged cache database was set aside/);
    expect(w.logs[0]).not.toContain(b.dir);
    expect(w.messages.map((m) => m.type)).toEqual(["log", "ready"]);
  });

  it("ignores a message that is not a task and answers a task it does not know with a retry", async () => {
    const b = await box();
    const w = await startWorker(b.cachePath);
    await w.started;
    w.post({ type: "ping" });
    w.post(null);
    w.post({ type: "task", task: { kind: "purge" } });
    expect(await w.task({ kind: "vacuum", vdir: vdirKey(b.cal) })).toEqual({
      kind: "retry",
      reason: REASONS.unknown,
    });
    expect(await w.task({ kind: "purge" })).toEqual({ kind: "done" });
    expect(w.logs).toEqual([]);
  });

  it("writes nothing to stderr", async (ctx) => {
    if (root) return ctx.skip();
    const b = await box();
    await writeFiles(b.cal, { "a.ics": ics("u-a") });
    const w = await startWorker(b.cachePath);
    await w.started;
    await w.task(scan(b.cal));
    await chmod(b.cal, 0o000);
    try {
      await w.task(scan(b.cal));
    } finally {
      await chmod(b.cal, 0o700);
    }
    await w.task({ kind: "vacuum" });
    expect(
      w.stderr
        .join("")
        .split("\n")
        .filter((l) => l !== "" && !/ExperimentalWarning/.test(l)),
    ).toEqual([]);
  });

  it("agrees with the direct reader: events in path order, problems and warnings", async () => {
    const b = await box();
    await writeFiles(b.cal, {
      "c.ics": ics("u-c", ["DESCRIPTION:with a comma, a semicolon; a backslash \\"]),
      "a.ics": ics("u-a"),
      "dup.ics": ics("u-a"),
      "warn.ics": ics("u-w").replace("PRODID:-//test//EN\r\n", ""),
      "todo.ics": [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//t//EN",
        "BEGIN:VTODO",
        "UID:u-t",
        "END:VTODO",
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    });
    const w = await startWorker(b.cachePath);
    await w.started;
    expect(await w.task(scan(b.cal))).toEqual({ kind: "done" });
    const got = rowsOf(b.cachePath, b.cal);
    expect(got.complete).toBe(true);
    if (!got.complete) return;
    const through = rowsToRead(b.cal, got.rows);
    expect(through).toEqual(await runOk(readCalendar(b.cal)));
    expect(through.events.map((e) => e.file)).toEqual([
      join(b.cal, "a.ics"),
      join(b.cal, "c.ics"),
      join(b.cal, "warn.ics"),
    ]);
    expect(through.problems).toHaveLength(2);
    expect(through.warnings).toEqual([`${b.cal}/warn.ics: PRODID is missing (RFC 5545 3.6)`]);
    for (const row of got.rows)
      if (row.row.kind === "event") expect(row.warnings?.every((x) => !x.includes(b.cal))).toBe(true);
  });
});

describe("runTask in this process", () => {
  const opened = async (b: Box): Promise<Store> => {
    await mkdir(dirname(b.cachePath), { recursive: true });
    const outcome = await openStore(b.cachePath, CACHE_VERSION);
    if (!outcome.ok) throw new Error(outcome.reason);
    return outcome.store;
  };

  it("a `files` task keeps a row written with a later ticket and forgets one written earlier", async () => {
    const b = await box();
    const store = await opened(b);
    try {
      const key = vdirKey(b.cal);
      const row = (name: string, uid: string): StoredRow => ({
        name,
        stamp: "s",
        row: { kind: "event", name, uid },
        lines: [],
        warnings: [],
      });
      store.filesCommit(key, [row("early.ics", "e")], [], store.ticket());
      const running = runTask(store, { kind: "files", id: 1, vdir: key, names: ["early.ics", "late.ics"] });
      // written while the task runs: with a number higher than the task's ticket
      store.filesCommit(key, [row("late.ics", "l")], [], store.ticket());
      expect(await running).toEqual({ kind: "done" });
      expect(store.list(key).map((r) => r.name)).toEqual(["late.ics"]);
      expect(await runTask(store, { kind: "files", id: 2, vdir: key, names: ["late.ics"] })).toEqual({
        kind: "done",
      });
      expect(store.list(key)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("a scan skips entries that are not regular files and forgets nothing", async () => {
    const b = await box();
    await writeFiles(b.cal, { "a.ics": ics("u-a") });
    await mkdir(join(b.cal, "dir.ics"));
    const store = await opened(b);
    try {
      expect(await runTask(store, { kind: "scan", id: 1, vdir: vdirKey(b.cal) })).toEqual({ kind: "done" });
      const r = reader(b.cachePath);
      const got = r.read(vdirKey(b.cal));
      r.close();
      expect("unavailable" in got ? got : got.rows.map((x) => x.name)).toEqual(["a.ics"]);
    } finally {
      store.close();
    }
  });
});
