import {
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { removeDir, tempDir } from "../testlib.js";
import { isNewer, openStore, reader, type Store } from "./db.js";
import { CACHE_DDL, CACHE_TABLES, CACHE_VERSION, type StoredRow } from "./schema.js";

// The SQLite store: files are made safe, rows go in and come out sorted, an older or broken database
// is rebuilt, a newer one is left alone, and the read-only reader never throws.

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => removeDir(d)));
});

const sandbox = async (): Promise<string> => {
  const dir = await tempDir();
  dirs.push(dir);
  return dir;
};

const eventRow = (name: string, uid: string, stamp = `st-${name}`): StoredRow => ({
  name,
  stamp,
  row: { kind: "event", name, uid },
  lines: ["BEGIN:VCALENDAR", "END:VCALENDAR"],
  warnings: [],
});

const problemRow = (name: string, message = "skipped, larger than 2097152 bytes"): StoredRow => ({
  name,
  stamp: `st-${name}`,
  row: { kind: "problem", name, message },
});

const opened = async (path: string, version = CACHE_VERSION): Promise<Store> => {
  const o = await openStore(path, version);
  if (!o.ok) throw new Error(`could not open: ${o.reason}`);
  return o.store;
};

const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

/** A database written with another schema or version, by hand. */
const rawDatabase = async (path: string, userVersion: number, ddl: readonly string[] = []): Promise<void> => {
  const db = new DatabaseSync(path);
  db.exec(ddl.join(";"));
  db.exec(`PRAGMA user_version = ${userVersion}`);
  db.close();
};

const names = async (dir: string): Promise<string[]> => (await readdir(dir)).sort();

describe("node:sqlite", () => {
  it("has DatabaseSync in this Node", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE t (a TEXT)");
    db.prepare("INSERT INTO t VALUES (?)").run("x");
    expect(db.prepare("SELECT a FROM t").get()).toEqual({ a: "x" });
    db.close();
  });
});

describe("openStore", () => {
  it("makes the cache directory 0700 and the database 0600 whatever the umask gave them", async () => {
    const dir = await sandbox();
    const path = join(dir, "cache", "cache.sqlite");
    await mkdir(join(dir, "cache"), { mode: 0o777 });
    await writeFile(path, "", { mode: 0o644 });
    const umask = process.umask(0);
    try {
      await opened(path).then((s) => s.close());
    } finally {
      process.umask(umask);
    }
    expect(await mode(join(dir, "cache"))).toBe(0o700);
    expect(await mode(path)).toBe(0o600);
  });

  it("answers newer for a database of a higher version and leaves the file alone", async () => {
    const path = join(await sandbox(), "cache.sqlite");
    await rawDatabase(path, CACHE_VERSION + 1, ["CREATE TABLE theirs (a TEXT)"]);
    const before = await readFile(path);
    expect(await openStore(path, CACHE_VERSION)).toEqual({ ok: false, reason: "newer" });
    expect(await readFile(path)).toEqual(before);
  });

  it("rebuilds a database of an older version", async () => {
    const path = join(await sandbox(), "cache.sqlite");
    await rawDatabase(path, 0, ["CREATE TABLE old (a TEXT)"]);
    const store = await opened(path);
    expect(store.vdirs()).toEqual([]);
    store.scanCommit("/cal", [eventRow("a.ics", "u")], ["a.ics"]);
    store.close();
    const db = new DatabaseSync(path, { readOnly: true });
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: CACHE_VERSION });
    expect(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((r) => r.name),
    ).toEqual([...CACHE_TABLES].sort());
    db.close();
  });

  it("rebuilds a database of the right version with another table set", async () => {
    const path = join(await sandbox(), "cache.sqlite");
    await rawDatabase(path, CACHE_VERSION, [...CACHE_DDL, "CREATE VIEW other AS SELECT 1 AS n"]);
    const store = await opened(path);
    store.filesCommit("/cal", [eventRow("a.ics", "u")], [], store.ticket());
    expect(store.list("/cal")).toEqual([{ name: "a.ics", stamp: "st-a.ics" }]);
    store.close();
  });

  it("quarantines a corrupt database with its sidecars and creates a fresh one", async () => {
    const dir = await sandbox();
    const path = join(dir, "cache.sqlite");
    for (const suffix of ["", "-wal", "-shm"]) await writeFile(`${path}${suffix}`, Buffer.alloc(4096, 0x5a));
    const outcome = await openStore(path, CACHE_VERSION);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.recovered).toBe(true);
    const kept = await names(dir);
    expect(kept.filter((n) => n === "cache.sqlite" || n.startsWith("cache.sqlite-"))).toContain(
      "cache.sqlite",
    );
    const quarantined = kept.filter((n) => n.startsWith("cache.corrupt-"));
    expect(quarantined.some((n) => /^cache\.corrupt-[0-9a-f]{16}\.sqlite$/.test(n))).toBe(true);
    expect(quarantined.some((n) => /^cache\.corrupt-[0-9a-f]{16}\.sqlite-wal$/.test(n))).toBe(true);
    expect(quarantined.some((n) => /^cache\.corrupt-[0-9a-f]{16}\.sqlite-shm$/.test(n))).toBe(true);
    const tag = quarantined[0]?.slice("cache.corrupt-".length, -".sqlite".length);
    expect(quarantined).toHaveLength(3);
    expect(new Set(quarantined.map((n) => n.slice(14, 30))).size).toBe(1);
    expect(tag).toMatch(/^[0-9a-f]{16}$/);
    outcome.store.scanCommit("/cal", [eventRow("a.ics", "u")], ["a.ics"]);
    expect(outcome.store.list("/cal")).toEqual([{ name: "a.ics", stamp: "st-a.ics" }]);
    outcome.store.close();
  });

  it("answers unsafe for a database that is a symbolic link", async () => {
    const dir = await sandbox();
    const target = join(dir, "elsewhere.sqlite");
    await rawDatabase(target, CACHE_VERSION, CACHE_DDL);
    const path = join(dir, "cache.sqlite");
    await symlink(target, path);
    expect(await openStore(path, CACHE_VERSION)).toEqual({ ok: false, reason: "unsafe" });
    expect(await names(dir)).not.toContain("cache.sqlite.lock");
  });

  it("answers unsafe when the cache directory is a symbolic link", async () => {
    const dir = await sandbox();
    await mkdir(join(dir, "real"));
    await symlink(join(dir, "real"), join(dir, "link"));
    expect(await openStore(join(dir, "link", "cache.sqlite"), CACHE_VERSION)).toEqual({
      ok: false,
      reason: "unsafe",
    });
  });

  it("answers unsafe for a database with a second link", async () => {
    const dir = await sandbox();
    const path = join(dir, "cache.sqlite");
    await rawDatabase(path, CACHE_VERSION, CACHE_DDL);
    await link(path, join(dir, "second.sqlite"));
    expect(await openStore(path, CACHE_VERSION)).toEqual({ ok: false, reason: "unsafe" });
  });

  it("answers busy while another lock is held", async () => {
    const dir = await sandbox();
    const path = join(dir, "cache.sqlite");
    await mkdir(`${path}.lock`);
    await writeFile(join(`${path}.lock`, "owner"), JSON.stringify({ pid: process.pid, time: Date.now() }));
    expect(await openStore(path, CACHE_VERSION)).toEqual({ ok: false, reason: "busy" });
    expect((await names(dir)).filter((n) => n !== "cache.sqlite.lock")).toEqual([]);
  });

  it("takes over a stale lock (a dead owner, an old one, an unreadable one)", async () => {
    const dir = await sandbox();
    const path = join(dir, "cache.sqlite");
    for (const owner of [
      { pid: 2 ** 31 - 2, time: Date.now() },
      { pid: process.pid, time: Date.now() - 120_000 },
    ]) {
      await mkdir(`${path}.lock`);
      await writeFile(join(`${path}.lock`, "owner"), JSON.stringify(owner));
      (await opened(path)).close();
      expect(await names(dir)).toEqual(["cache.sqlite"]);
    }
    await mkdir(`${path}.lock`);
    await writeFile(join(`${path}.lock`, "owner"), "not json");
    await utimes(`${path}.lock`, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
    (await opened(path)).close();
    expect(await names(dir)).toEqual(["cache.sqlite"]);
  });

  it("answers unsafe for a version that is not a number", async () => {
    const path = join(await sandbox(), "cache.sqlite");
    expect(await openStore(path, 1.5)).toEqual({ ok: false, reason: "unsafe" });
    expect(await openStore(path, -1)).toEqual({ ok: false, reason: "unsafe" });
  });
});

describe("store", () => {
  it("stores the rows of a scan, marks it complete and grows the numbers", async () => {
    const store = await opened(join(await sandbox(), "cache.sqlite"));
    try {
      expect(store.ticket()).toBe(1);
      expect(store.list("/cal")).toEqual([]);
      expect(
        store.scanCommit("/cal", [eventRow("b.ics", "v"), eventRow("a.ics", "u")], ["a.ics", "b.ics"]),
      ).toBe(0);
      expect(store.list("/cal")).toEqual([
        { name: "a.ics", stamp: "st-a.ics" },
        { name: "b.ics", stamp: "st-b.ics" },
      ]);
      expect(store.vdirs()).toEqual(["/cal"]);
      expect(store.ticket()).toBeGreaterThan(1);
    } finally {
      store.close();
    }
  });

  it("forgets a directory: its rows and its scan", async () => {
    const store = await opened(join(await sandbox(), "cache.sqlite"));
    try {
      store.scanCommit("/a", [eventRow("a.ics", "u")], ["a.ics"]);
      store.scanCommit("/b", [eventRow("b.ics", "v")], ["b.ics"]);
      store.forget("/a");
      expect(store.list("/a")).toEqual([]);
      expect(store.vdirs()).toEqual(["/b"]);
    } finally {
      store.close();
    }
  });

  it("deletes the rows of files that a scan did not see only when they carry a lower number", async () => {
    const store = await opened(join(await sandbox(), "cache.sqlite"));
    try {
      store.scanCommit(
        "/cal",
        [eventRow("old.ics", "o"), eventRow("keep.ics", "k")],
        ["old.ics", "keep.ics"],
      );
      const later = store.ticket();
      expect(later).toBeGreaterThan(1);
      expect(store.scanCommit("/cal", [eventRow("keep.ics", "k", "new")], ["keep.ics"])).toBe(1);
      expect(store.list("/cal")).toEqual([{ name: "keep.ics", stamp: "new" }]);
      expect(store.scanCommit("/cal", [eventRow("keep.ics", "k", "new")], ["keep.ics"])).toBe(0);
      // rows that are seen keep their number; an unseen one is deleted whatever wrote it
      store.filesCommit("/cal", [eventRow("late.ics", "l")], [], later);
      expect(store.scanCommit("/cal", [], ["keep.ics", "late.ics"])).toBe(0);
      expect(store.scanCommit("/cal", [], ["keep.ics"])).toBe(1);
      expect(store.list("/cal")).toEqual([{ name: "keep.ics", stamp: "new" }]);
    } finally {
      store.close();
    }
  });

  it("filesCommit writes rows and deletes only the missing names older than the ticket", async () => {
    const store = await opened(join(await sandbox(), "cache.sqlite"));
    try {
      store.scanCommit("/cal", [eventRow("a.ics", "a"), problemRow("b.ics")], ["a.ics", "b.ics"]);
      const ticket = store.ticket();
      store.filesCommit("/cal", [eventRow("c.ics", "c")], [], ticket);
      expect(store.list("/cal")).toEqual([
        { name: "a.ics", stamp: "st-a.ics" },
        { name: "b.ics", stamp: "st-b.ics" },
        { name: "c.ics", stamp: "st-c.ics" },
      ]);
      store.filesCommit("/cal", [eventRow("b.ics", "b")], ["a.ics", "c.ics"], ticket);
      expect(store.list("/cal")).toEqual([
        { name: "b.ics", stamp: "st-b.ics" },
        { name: "c.ics", stamp: "st-c.ics" },
      ]);
    } finally {
      store.close();
    }
  });

  it("throws the newer error when the version changed underneath, and rolls nothing back", async () => {
    const path = join(await sandbox(), "cache.sqlite");
    const store = await opened(path);
    try {
      store.scanCommit("/cal", [eventRow("a.ics", "u")], ["a.ics"]);
      const other = new DatabaseSync(path);
      other.exec(`PRAGMA user_version = ${CACHE_VERSION + 1}`);
      other.close();
      let caught: unknown;
      try {
        store.filesCommit("/cal", [eventRow("b.ics", "v")], [], 2);
      } catch (e) {
        caught = e;
      }
      expect(isNewer(caught)).toBe(true);
      expect(isNewer(new Error("x"))).toBe(false);
      const db = new DatabaseSync(path, { readOnly: true });
      expect(
        db
          .prepare("SELECT name FROM files")
          .all()
          .map((r) => r.name),
      ).toEqual(["a.ics"]);
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: CACHE_VERSION + 1 });
      db.close();
    } finally {
      store.close();
    }
  });

  it("re-runs the init when the file was replaced (ensure)", async () => {
    const dir = await sandbox();
    const path = join(dir, "cache.sqlite");
    const store = await opened(path);
    try {
      store.scanCommit("/cal", [eventRow("a.ics", "u")], ["a.ics"]);
      expect(await store.ensure()).toBe("ok");
      await rm(path);
      expect(await store.ensure()).toBe("ok");
      expect(store.list("/cal")).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("answers newer from ensure when the replaced file is newer", async () => {
    const dir = await sandbox();
    const path = join(dir, "cache.sqlite");
    const store = await opened(path);
    try {
      await rm(path);
      await rawDatabase(path, CACHE_VERSION + 1, CACHE_DDL);
      expect(await store.ensure()).toBe("newer");
      expect(() => store.ticket()).toThrow("closed");
      expect(() => store.forget("/cal")).toThrow("closed");
    } finally {
      store.close();
    }
  });

  it("refuses to write through a closed store", async () => {
    const store = await opened(join(await sandbox(), "cache.sqlite"));
    store.close();
    expect(() => store.list("/cal")).toThrow("closed");
    expect(() => store.ticket()).toThrow("closed");
  });
});

describe("reader", () => {
  it("reads the rows of a complete scan, sorted by name, and says so for an unknown one", async () => {
    const path = join(await sandbox(), "cache.sqlite");
    const store = await opened(path);
    store.scanCommit(
      "/cal",
      [
        eventRow("z.ics", "z"),
        problemRow("m.ics"),
        { name: "hidden.ics", stamp: "s-h", row: { kind: "hidden", name: "hidden.ics", uid: "h" } },
      ],
      ["z.ics", "m.ics", "hidden.ics"],
    );
    store.filesCommit("/other", [eventRow("a.ics", "a")], [], store.ticket());
    store.close();
    const r = reader(path);
    try {
      expect(r.read("/cal")).toEqual({
        complete: true,
        rows: [
          { name: "hidden.ics", stamp: "s-h", row: { kind: "hidden", name: "hidden.ics", uid: "h" } },
          problemRow("m.ics"),
          eventRow("z.ics", "z"),
        ],
      });
      expect(r.read("/other")).toEqual({ complete: false, rows: [eventRow("a.ics", "a")] });
      expect(r.read("/nowhere")).toEqual({ complete: false, rows: [] });
    } finally {
      r.close();
    }
  });

  it("answers notready for a missing, an older or a differently shaped database", async () => {
    const dir = await sandbox();
    const path = join(dir, "cache.sqlite");
    const missing = reader(path);
    expect(missing.read("/cal")).toEqual({ unavailable: true, reason: "notready" });
    missing.close();
    await rawDatabase(path, 0);
    const older = reader(path);
    expect(older.read("/cal")).toEqual({ unavailable: true, reason: "notready" });
    older.close();
    await rawDatabase(path, CACHE_VERSION, ["CREATE TABLE files (vdir TEXT)"]);
    const shaped = reader(path);
    expect(shaped.read("/cal")).toEqual({ unavailable: true, reason: "notready" });
    shaped.close();
  });

  it("answers newer for a newer database", async () => {
    const path = join(await sandbox(), "cache.sqlite");
    await rawDatabase(path, CACHE_VERSION + 1, CACHE_DDL);
    const r = reader(path);
    expect(r.read("/cal")).toEqual({ unavailable: true, reason: "newer" });
    r.close();
  });

  it("answers error for a file that is not a database and recovers when it is replaced", async () => {
    const dir = await sandbox();
    const path = join(dir, "cache.sqlite");
    const good = join(dir, "good.sqlite");
    const store = await opened(good);
    store.scanCommit("/cal", [eventRow("a.ics", "u")], ["a.ics"]);
    store.close();
    const r = reader(path);
    try {
      await writeFile(path, Buffer.alloc(8192, 0x31));
      expect(r.read("/cal")).toEqual({ unavailable: true, reason: "error" });
      await rename(good, path);
      expect(r.read("/cal")).toEqual({ complete: true, rows: [eventRow("a.ics", "u")] });
      await rm(path, { force: true });
      expect(r.read("/cal")).toEqual({ unavailable: true, reason: "notready" });
    } finally {
      r.close();
    }
  });

  it("turns a row it cannot decode into a problem row that says so", async () => {
    const dir = await sandbox();
    const path = join(dir, "cache.sqlite");
    await opened(path).then((s) => s.close());
    const db = new DatabaseSync(path);
    const insert = db.prepare(
      "INSERT INTO files (vdir, name, seq, kind, stamp, uid, lines, message, warnings) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const broken: readonly (readonly [string, string, string | null, string | null, string | null])[] = [
      ["b1", "event", "u", "not json", "[]"],
      ["b2", "event", "u", "[1, 2]", "[]"],
      ["b3", "event", "u", '["a", null]', "[]"],
      ["b4", "event", "u", JSON.stringify(["a"]), "{no"],
      ["b5", "event", "u", '["x"]', "[1]"],
      ["b6", "event", "u", null, "[]"],
      ["b7", "event", null, "[]", "[]"],
      ["b8", "hidden", null, null, null],
      ["b9", "problem", "u", null, null],
      ["b10", "weird", "u", null, null],
      ["b11", "event", "u", `[${JSON.stringify("x".repeat(4 * 1024 * 1024))}]`, "[]"],
    ];
    for (const [name, kind, uid, lines, warnings] of broken) {
      const n = name ?? "x";
      insert.run(
        "/cal",
        `${n}.ics`,
        1,
        kind ?? "",
        `s-${n}`,
        uid,
        lines,
        kind === "problem" ? null : "m",
        warnings,
      );
    }
    insert.run("/cal", "b12.ics", 1, "problem", "s-b12", null, null, "m");
    insert.run("/cal", "b14.ics", 1, "event", "s", "u", "[]", null, "[]");
    db.prepare("INSERT INTO scans VALUES (?, ?)").run("/cal", 1);
    db.close();
    const r = reader(path);
    const got = r.read("/cal");
    r.close();
    const unusable = (name: string, stamp: string): StoredRow => ({
      name,
      stamp,
      row: { kind: "problem", name, message: "not usable in the cache" },
    });
    const expected: StoredRow[] = [
      ...broken.map(([b]) => unusable(`${b}.ics`, `s-${b}`)),
      { name: "b12.ics", stamp: "s-b12", row: { kind: "problem", name: "b12.ics", message: "m" } },
      {
        name: "b14.ics",
        stamp: "s",
        row: { kind: "event", name: "b14.ics", uid: "u" },
        lines: [],
        warnings: [],
      },
    ];
    expect(got).toEqual({
      complete: true,
      rows: expected.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0)),
    });
  });
});
