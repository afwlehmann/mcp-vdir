import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stampOf } from "../vdir.js";
import { CACHE_DDL, CACHE_TABLES, CACHE_VERSION, type StoredRow, type VdirRows } from "./schema.js";

// The SQLite store of the event cache (effect layer, `node:sqlite`): a read-only connection for the
// main thread and a writing store for the worker thread. Nothing from the calendar files, the
// database or the caller is ever spliced into SQL text; every statement is fixed and bound.
// Reasons and error messages never name an event, a uid, a value or a calendar path.

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const fsCode = (u: unknown): string | undefined =>
  typeof u === "object" && u !== null && "code" in u && typeof u.code === "string" ? u.code : undefined;

const sqliteCode = (u: unknown): number | undefined =>
  typeof u === "object" && u !== null && "errcode" in u && typeof u.errcode === "number"
    ? u.errcode
    : undefined;

const isBusyError = (u: unknown): boolean => {
  const c = sqliteCode(u);
  return c === 5 || c === 6;
};

/** SQLite's "database disk image is malformed" and "file is not a database", and nothing else. */
const isCorruptError = (u: unknown): boolean => {
  const c = sqliteCode(u);
  return c === 11 || c === 26 || (u instanceof Error && /malformed|not a database/.test(u.message));
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const sidecars = (path: string): readonly string[] => [path, `${path}-wal`, `${path}-shm`];

/** The identity of the file (`stampOf`), `undefined` when there is no such file. */
const fileStamp = async (path: string): Promise<string | undefined> => {
  try {
    return stampOf(await stat(path, { bigint: true }));
  } catch (u) {
    if (fsCode(u) === "ENOENT") return undefined;
    throw u;
  }
};

const fileStampSync = (path: string): string | undefined => {
  try {
    return stampOf(statSync(path, { bigint: true }));
  } catch (u) {
    if (fsCode(u) === "ENOENT") return undefined;
    throw u;
  }
};

// ---------- SQL (fixed statements) ----------

const INSERT_ROW =
  "INSERT OR REPLACE INTO files (vdir, name, seq, kind, stamp, uid, lines, message, warnings) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)";
const SELECT_ROWS = "SELECT name, kind, stamp, uid, lines, message, warnings FROM files WHERE vdir = ?";
const SELECT_SCAN = "SELECT 1 AS done FROM scans WHERE vdir = ?";
const SELECT_STAMPS = "SELECT name, stamp FROM files WHERE vdir = ?";
const SELECT_NAMES = "SELECT name FROM files WHERE vdir = ? AND seq < ?";
const DELETE_FILE = "DELETE FROM files WHERE vdir = ? AND name = ? AND seq < ?";
const DELETE_VDIR = "DELETE FROM files WHERE vdir = ?";
const DELETE_SCAN = "DELETE FROM scans WHERE vdir = ?";
const INSERT_SEQ = "INSERT INTO seq DEFAULT VALUES";
const SELECT_TABLES =
  "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'";

const userVersion = (db: DatabaseSync): number => {
  const row = db.prepare("PRAGMA user_version").get();
  const v = row?.user_version;
  if (typeof v !== "number") throw new Error("user_version is not readable");
  return v;
};

/** The tables and views of the database: its name and the fixed word that drops it. */
const relations = (db: DatabaseSync): readonly { readonly name: string; readonly drop: string }[] =>
  db
    .prepare(SELECT_TABLES)
    .all()
    .flatMap((r) =>
      typeof r.name === "string" ? [{ name: r.name, drop: r.type === "view" ? "VIEW" : "TABLE" }] : [],
    );

const tableNames = (db: DatabaseSync): readonly string[] => relations(db).map((r) => r.name);

const expectedTables: readonly string[] = [...CACHE_TABLES].sort(compare);

const sameTables = (names: readonly string[]): boolean => {
  const sorted = [...names].sort(compare);
  return sorted.length === expectedTables.length && sorted.every((n, i) => n === expectedTables[i]);
};

const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** Thrown by a write method when the database no longer has the version this instance was opened for. */
export class NewerStore extends Error {
  readonly _tag = "NewerStore";
  constructor() {
    super("the cache belongs to a newer server");
  }
}

export const isNewer = (e: unknown): boolean => e instanceof NewerStore;

// ---------- lock ----------

const LOCK_WAIT_MS = 5_000;
const LOCK_POLL_MS = 100;
const LOCK_STALE_MS = 60_000;

interface Owner {
  readonly pid: number;
  readonly time: number;
}

const parseOwner = (text: string): Owner | undefined => {
  try {
    const o: { pid?: unknown; time?: unknown } | null = JSON.parse(text);
    return typeof o === "object" && o !== null && typeof o.pid === "number" && typeof o.time === "number"
      ? { pid: o.pid, time: o.time }
      : undefined;
  } catch {
    return undefined;
  }
};

const isAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (u) {
    return fsCode(u) === "EPERM";
  }
};

const lockIsStale = async (lockDir: string, ownerPath: string): Promise<boolean> => {
  const owner = await readFile(ownerPath, "utf8").then(
    (t) => parseOwner(t),
    () => undefined,
  );
  if (owner !== undefined) return !isAlive(owner.pid) || Date.now() - owner.time > LOCK_STALE_MS;
  const age = await stat(lockDir).then(
    (s) => Date.now() - s.mtimeMs,
    () => 0,
  );
  return age > LOCK_STALE_MS;
};

/** Removes a stale lock under its own name first, so a lock taken in the meantime is not removed. */
const removeStale = async (lockDir: string): Promise<void> => {
  const gone = `${lockDir}.stale-${randomBytes(6).toString("hex")}`;
  try {
    await rename(lockDir, gone);
  } catch {
    return;
  }
  await rm(gone, { recursive: true, force: true });
};

/**
 * Takes the init lock (a directory made with mkdir, so only one process succeeds), waiting for a
 * held one for at most five seconds. A lock whose owner is dead or that is older than a minute is
 * removed. Rejects with the file system error of anything but a held lock.
 */
const takeLock = async (lockDir: string): Promise<(() => Promise<void>) | "busy"> => {
  const ownerPath = join(lockDir, "owner");
  const release = (): Promise<void> => rm(lockDir, { recursive: true, force: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    let taken = false;
    try {
      await mkdir(lockDir);
      taken = true;
    } catch (u) {
      if (fsCode(u) !== "EEXIST") throw u;
    }
    if (taken) {
      try {
        await writeFile(ownerPath, JSON.stringify({ pid: process.pid, time: Date.now() }));
      } catch (u) {
        await release();
        throw u;
      }
      return release;
    }
    if (await lockIsStale(lockDir, ownerPath)) await removeStale(lockDir);
    if (Date.now() >= deadline) return "busy";
    await sleep(LOCK_POLL_MS);
  }
};

// ---------- init ----------

type Reason = "busy" | "unsafe" | "newer";

type InitOutcome =
  | { readonly ok: true; readonly db: DatabaseSync; readonly recovered: boolean }
  | { readonly ok: false; readonly reason: Reason };

const closeQuietly = (db: DatabaseSync | undefined): void => {
  try {
    db?.close();
  } catch {
    // the connection is gone already
  }
};

/** Rebuilds an older or differently shaped database in one transaction. */
const rebuild = (db: DatabaseSync, version: number): void => {
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const { name, drop } of relations(db)) db.exec(`DROP ${drop} IF EXISTS ${quote(name)}`);
    for (const ddl of CACHE_DDL) db.exec(ddl);
    db.exec(`PRAGMA user_version = ${version}`);
    db.exec("COMMIT");
  } catch (u) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // nothing to roll back
    }
    throw u;
  }
};

const checkFiles = async (cachePath: string): Promise<"ok" | "unsafe"> => {
  for (const path of sidecars(cachePath)) {
    const info = await lstat(path).catch((u: unknown) => {
      if (fsCode(u) === "ENOENT") return undefined;
      throw u;
    });
    if (info !== undefined && !(info.isFile() && info.nlink === 1)) return "unsafe";
  }
  return "ok";
};

const quarantine = async (cachePath: string): Promise<void> => {
  const tag = randomBytes(8).toString("hex");
  const names = [
    [cachePath, join(dirname(cachePath), `cache.corrupt-${tag}.sqlite`)],
    [`${cachePath}-wal`, join(dirname(cachePath), `cache.corrupt-${tag}.sqlite-wal`)],
    [`${cachePath}-shm`, join(dirname(cachePath), `cache.corrupt-${tag}.sqlite-shm`)],
  ] as const;
  for (const [from, to] of names) {
    await rename(from, to).catch((u: unknown) => {
      if (fsCode(u) !== "ENOENT") throw u;
    });
  }
};

/** Prepares the files, opens the database and makes it current; a corrupt one is renamed away. */
const initUnderLock = async (cachePath: string, version: number): Promise<InitOutcome> => {
  if (!Number.isInteger(version) || version < 0) return { ok: false, reason: "unsafe" };
  const dir = dirname(cachePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) return { ok: false, reason: "unsafe" };
  await chmod(dir, 0o700);
  if ((await checkFiles(cachePath)) !== "ok") return { ok: false, reason: "unsafe" };
  let recovered = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    await writeFile(cachePath, "", { mode: 0o600, flag: "wx" }).catch((u: unknown) => {
      if (fsCode(u) !== "EEXIST") throw u;
    });
    await chmod(cachePath, 0o600);
    let db: DatabaseSync | undefined;
    let kept = false;
    try {
      db = new DatabaseSync(cachePath);
      db.exec("PRAGMA busy_timeout = 5000");
      const current = userVersion(db);
      if (current > version) return { ok: false, reason: "newer" };
      for (const pragma of ["journal_mode = WAL", "synchronous = NORMAL", "temp_store = MEMORY"])
        db.exec(`PRAGMA ${pragma}`);
      if (current < version || !sameTables(tableNames(db))) rebuild(db, version);
      kept = true;
      return { ok: true, db, recovered };
    } catch (u) {
      if (!isCorruptError(u)) throw u;
      recovered = true;
      await quarantine(cachePath);
    } finally {
      if (!kept) closeQuietly(db);
    }
  }
  return { ok: false, reason: "unsafe" };
};

const init = async (cachePath: string, version: number): Promise<InitOutcome> => {
  try {
    const lock = await takeLock(`${cachePath}.lock`);
    if (lock === "busy") return { ok: false, reason: "busy" };
    try {
      return await initUnderLock(cachePath, version);
    } finally {
      await lock();
    }
  } catch (u) {
    return { ok: false, reason: isBusyError(u) ? "busy" : "unsafe" };
  }
};

// ---------- reader ----------

export type Unavailable = {
  readonly unavailable: true;
  readonly reason: "newer" | "notready" | "error";
};

export interface CacheReader {
  read(key: string): VdirRows | Unavailable;
  close(): void;
}

const TEXT_LIMIT = 4 * 1024 * 1024;

const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const label = (v: unknown): string => (typeof v === "string" ? v : String(v));

/** A JSON text holding an array of strings, at most 4 MiB long. */
const stringList = (v: unknown): string[] | undefined => {
  if (typeof v !== "string" || v.length > TEXT_LIMIT) return undefined;
  try {
    const parsed: unknown = JSON.parse(v);
    return Array.isArray(parsed) && parsed.every((x) => typeof x === "string") ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const broken = (name: unknown, stamp: unknown): StoredRow => ({
  name: label(name),
  stamp: label(stamp),
  row: { kind: "problem", name: label(name), message: "not usable in the cache" },
});

/** One stored row as the tools may use it; anything unexpected becomes a problem row. */
const decodeRow = (r: Record<string, unknown>): StoredRow => {
  const { name, stamp } = r;
  const notUsable = (): StoredRow => broken(name, stamp);
  if (typeof name !== "string" || name === "" || typeof stamp !== "string") return notUsable();
  const kind = r.kind;
  if (kind === "problem") {
    const message = text(r.message);
    return message === undefined ? notUsable() : { name, stamp, row: { kind, name, message } };
  }
  if (kind === "hidden") {
    const uid = text(r.uid);
    return uid === undefined ? notUsable() : { name, stamp, row: { kind, name, uid } };
  }
  if (kind === "event") {
    const uid = text(r.uid);
    const lines = stringList(r.lines);
    const warnings = stringList(r.warnings ?? "[]");
    return uid === undefined || lines === undefined || warnings === undefined
      ? notUsable()
      : { name, stamp, row: { kind, name, uid }, lines, warnings };
  }
  return notUsable();
};

const rowsOfKey = (db: DatabaseSync, key: string): VdirRows => {
  const complete = db.prepare(SELECT_SCAN).get(key) !== undefined;
  const rows = db
    .prepare(SELECT_ROWS)
    .all(key)
    .map((r): StoredRow => (typeof r === "object" && r !== null ? decodeRow(r) : broken("?", "?")))
    .sort((a, b) => compare(a.name, b.name));
  return { complete, rows };
};

interface Handle {
  readonly db: DatabaseSync;
  readonly stamp: string | undefined;
}

/** Opens the read-only connection and notes the identity of the file it opened. */
const openReader = (path: string): Handle => {
  const before = fileStampSync(path);
  if (before === undefined) throw new Error("no cache file");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("PRAGMA query_only = ON");
    const after = fileStampSync(path);
    if (after !== before) throw new Error("replaced while opening");
    return { db, stamp: after };
  } catch (u) {
    closeQuietly(db);
    throw u;
  }
};

const query = (handle: Handle, key: string): VdirRows | Unavailable => {
  const db = handle.db;
  const version = userVersion(db);
  if (version > CACHE_VERSION) return { unavailable: true, reason: "newer" };
  const names = [...tableNames(db)].sort(compare);
  const shaped = names.length === expectedTables.length && names.every((n, i) => n === expectedTables[i]);
  if (version < CACHE_VERSION || !shaped) return { unavailable: true, reason: "notready" };
  return rowsOfKey(db, key);
};

/**
 * The cache as the main thread reads it: one lazily opened read-only connection. A file that was
 * replaced, reopened or unreadable is reopened once; then the cache counts as unavailable.
 */
export const reader = (cachePath: string): CacheReader => {
  let handle: Handle | undefined;
  const drop = (): void => {
    closeQuietly(handle?.db);
    handle = undefined;
  };
  const read = (key: string): VdirRows | Unavailable => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const now = fileStampSync(cachePath);
        if (now === undefined) {
          drop();
          return { unavailable: true, reason: "notready" };
        }
        handle ??= openReader(cachePath);
        if (now !== handle.stamp) throw new Error("replaced");
        return query(handle, key);
      } catch {
        drop();
      }
    }
    return { unavailable: true, reason: "error" };
  };
  return { read, close: drop };
};

// ---------- writer ----------

export type OpenOutcome =
  | { readonly ok: true; readonly store: Store; readonly recovered?: boolean }
  | { readonly ok: false; readonly reason: Reason };

export interface Store {
  /** re-checks the file's identity and the version; re-runs the init when they changed */
  ensure(): Promise<"ok" | "newer" | "busy" | "unsafe">;
  /** a growing number; rows written with a later one are never deleted by work started earlier */
  ticket(): number;
  /** the rows the database has for a vdir key */
  list(vdir: string): readonly { readonly name: string; readonly stamp: string }[];
  /** writes the rows of a whole-directory scan, marks the scan complete and deletes the rows of files that were not seen (only rows with a lower number than this scan's); returns how many rows were deleted */
  scanCommit(vdir: string, rows: readonly StoredRow[], seen: readonly string[]): number;
  /** writes the given rows and deletes the rows of `missing` names that have a number lower than `ticket` */
  filesCommit(vdir: string, rows: readonly StoredRow[], missing: readonly string[], ticket: number): void;
  /** forgets a directory: its rows and its scan */
  forget(vdir: string): void;
  /** every vdir key the database knows */
  vdirs(): readonly string[];
  close(): void;
}

const nextSeq = (db: DatabaseSync): number => Number(db.prepare(INSERT_SEQ).run().lastInsertRowid);

const rowParams = (vdir: string, row: StoredRow, seq: number): (string | number | null)[] => {
  const r = row.row;
  return [
    vdir,
    row.name,
    seq,
    r.kind,
    row.stamp,
    r.kind === "problem" ? null : r.uid,
    r.kind === "event" ? JSON.stringify(row.lines ?? []) : null,
    r.kind === "problem" ? r.message : null,
    r.kind === "event" ? JSON.stringify(row.warnings ?? []) : null,
  ];
};

const writeRows = (db: DatabaseSync, vdir: string, rows: readonly StoredRow[], seq: number): void => {
  const insert = db.prepare(INSERT_ROW);
  for (const row of rows) insert.run(...rowParams(vdir, row, seq));
};

/** Deletes the rows of the names that are gone, when they carry a number lower than `seq`. */
const deleteGone = (db: DatabaseSync, vdir: string, names: Iterable<string>, seq: number): number => {
  const del = db.prepare(DELETE_FILE);
  let deleted = 0;
  for (const name of names) deleted += Number(del.run(vdir, name, seq).changes);
  return deleted;
};

interface Current {
  readonly db: DatabaseSync;
  readonly stamp: string | undefined;
}

const createStore = (cachePath: string, version: number, first: DatabaseSync): Store => {
  let current: Current | undefined = { db: first, stamp: fileStampSync(cachePath) };
  const close = (): void => {
    closeQuietly(current?.db);
    current = undefined;
  };
  const connection = (): DatabaseSync => {
    if (current === undefined) throw new Error("the cache store is closed");
    return current.db;
  };
  const write = <A>(f: (db: DatabaseSync) => A): A => {
    const db = connection();
    db.exec("BEGIN IMMEDIATE");
    try {
      if (userVersion(db) !== version) throw new NewerStore();
      const result = f(db);
      db.exec("COMMIT");
      return result;
    } catch (u) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // the transaction is gone already
      }
      throw u;
    }
  };
  return {
    ensure: async () => {
      try {
        const c = current;
        if (c !== undefined && c.stamp === (await fileStamp(cachePath)) && userVersion(c.db) === version)
          return "ok";
      } catch {
        // checked again by a new init below
      }
      close();
      const again = await init(cachePath, version);
      if (!again.ok) return again.reason;
      current = { db: again.db, stamp: await fileStamp(cachePath) };
      return "ok";
    },
    ticket: () => nextSeq(connection()),
    list: (vdir) =>
      write((db) =>
        db
          .prepare(SELECT_STAMPS)
          .all(vdir)
          .map((r) => ({
            name: text(r.name) ?? "",
            stamp: text(r.stamp) ?? "",
          }))
          .sort((a, b) => compare(a.name, b.name)),
      ),
    scanCommit: (vdir, rows, seen) =>
      write((db) => {
        const seq = nextSeq(db);
        writeRows(db, vdir, rows, seq);
        db.prepare("INSERT OR REPLACE INTO scans (vdir, seq) VALUES (?, ?)").run(vdir, seq);
        const keep = new Set(seen);
        const gone = db
          .prepare(SELECT_NAMES)
          .all(vdir, seq)
          .map((r) => text(r.name))
          .filter((n): n is string => n !== undefined && !keep.has(n));
        return deleteGone(db, vdir, gone, seq);
      }),
    filesCommit: (vdir, rows, missing, ticket) =>
      write((db) => {
        writeRows(db, vdir, rows, nextSeq(db));
        deleteGone(db, vdir, missing, ticket);
      }),
    forget: (vdir) =>
      write((db) => {
        db.prepare(DELETE_VDIR).run(vdir);
        db.prepare(DELETE_SCAN).run(vdir);
      }),
    vdirs: () =>
      write((db) =>
        [
          ...new Set([
            ...db
              .prepare("SELECT DISTINCT vdir FROM files")
              .all()
              .map((r) => text(r.vdir)),
            ...db
              .prepare("SELECT vdir FROM scans")
              .all()
              .map((r) => text(r.vdir)),
          ]),
        ]
          .filter((v): v is string => v !== undefined)
          .sort(compare),
      ),
    close,
  };
};

/**
 * Opens the cache for writing (the worker thread): under the init lock the files are made safe,
 * the schema is created or rebuilt, a corrupt database is renamed away (`recovered`); a database
 * of a newer version is left alone (`newer`).
 */
export const openStore = async (cachePath: string, version: number): Promise<OpenOutcome> => {
  const outcome = await init(cachePath, version);
  if (!outcome.ok) return outcome;
  const store = createStore(cachePath, version, outcome.db);
  return outcome.recovered ? { ok: true, store, recovered: true } : { ok: true, store };
};
