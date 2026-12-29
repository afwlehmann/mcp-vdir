import { resolve } from "node:path";
import type { Effect } from "effect";
import type { CalendarRead } from "../reader.js";

// The contract of the event cache: its version, its tables, the rows as the code sees them and
// the messages between the scheduler (main thread) and the worker threads. Everything here is
// pure. The cache is derived from the calendar files and never a source of truth: a tool that
// cannot trust it reads the files directly, and nothing the cache says is ever written to a
// calendar file.

/**
 * Version of everything the cache stores: the tables and whatever the index derives from a file
 * (lines, uid, whether an event is hidden, problems, warnings). Bump it whenever either changes;
 * a database with another version is rebuilt (older) or left alone (newer, see below).
 */
export const CACHE_VERSION = 1;

/** Name of the database file inside the server's cache directory. */
export const DB_FILE = "cache.sqlite";

/** Tables in the order they are created; a database that has others or lacks one is rebuilt. */
export const CACHE_TABLES: readonly string[] = ["files", "scans", "seq"];

/**
 * The tables. `seq` only allocates numbers that grow with every write (a scan compares them to
 * tell its own rows from rows written later by someone else); `scans` says whether a whole
 * directory was indexed; `files` holds one row per calendar file.
 */
export const CACHE_DDL: readonly string[] = [
  `CREATE TABLE files (
     vdir TEXT NOT NULL,
     name TEXT NOT NULL,
     seq INTEGER NOT NULL,
     kind TEXT NOT NULL,
     stamp TEXT NOT NULL,
     uid TEXT,
     lines TEXT,
     message TEXT,
     warnings TEXT,
     PRIMARY KEY (vdir, name)
   )`,
  "CREATE TABLE scans (vdir TEXT PRIMARY KEY, seq INTEGER NOT NULL)",
  "CREATE TABLE seq (n INTEGER PRIMARY KEY)",
];

/** Rows of `files` that are whole files: an event with its lines, or a file that cannot be used. */
export type FileRow =
  | { readonly kind: "event"; readonly name: string; readonly uid: string }
  /** a file whose details are hidden (CLASS not PUBLIC): only what the tools may say is kept */
  | { readonly kind: "hidden"; readonly name: string; readonly uid: string }
  | { readonly kind: "problem"; readonly name: string; readonly message: string };

export interface StoredRow {
  readonly name: string;
  /** state of the file the row was made from (`stampOf`) */
  readonly stamp: string;
  readonly row: FileRow;
  /** content lines of an `event` row; otherwise absent */
  readonly lines?: readonly string[];
  /** warnings of an `event` row without the file name; otherwise absent */
  readonly warnings?: readonly string[];
}

/** What the reader asks for and gets: `undefined` when the directory was never indexed as a whole. */
export interface VdirRows {
  readonly complete: boolean;
  readonly rows: readonly StoredRow[];
}

// ---------- messages ----------

/** Work for one worker. `vdir` is always the configured directory of a calendar. */
export type Task =
  /** index the files of the directory that changed since they were indexed */
  | { readonly kind: "scan"; readonly id: number; readonly vdir: string }
  /** read the named files again whatever their state, and forget the ones that are gone */
  | { readonly kind: "files"; readonly id: number; readonly vdir: string; readonly names: readonly string[] }
  /** forget the directories that no longer exist */
  | { readonly kind: "purge"; readonly id: number };

/** How a task ended. The reason never names an event or quotes a file. */
export type TaskResult =
  | { readonly kind: "done" }
  | { readonly kind: "retry"; readonly reason: string }
  /** the database belongs to a newer server; this instance must not write it */
  | { readonly kind: "newer" };

export type ToWorker = { readonly type: "task"; readonly task: Task };

export type FromWorker =
  /** the worker opened the database and is ready for its first task */
  | { readonly type: "ready" }
  | { readonly type: "result"; readonly id: number; readonly result: TaskResult }
  /** the worker cannot work; `busy` means someone else held the cache, anything else is final */
  | { readonly type: "unavailable"; readonly reason: "busy" | "unsafe" | "newer" | "failed" }
  /** a line for the server's log (stderr); the worker's own output never reaches stdout */
  | { readonly type: "log"; readonly line: string };

/** What a worker is started with. */
export interface WorkerInput {
  readonly cachePath: string;
  readonly version: number;
}

// ---------- calendar identity ----------

/** The key of a calendar directory in the cache: its absolute, lexically normal path. */
export const vdirKey = (dir: string): string => resolve(dir);

// ---------- what the server uses ----------

/** A cache refresh an agent asked for with `refresh_cache`. Paths come from the config, never from the call. */
export type RefreshRequest =
  | { readonly kind: "all" }
  | { readonly kind: "calendar"; readonly name: string; readonly vdir: string }
  | {
      readonly kind: "files";
      readonly name: string;
      readonly vdir: string;
      readonly names: readonly string[];
    };

/** Answer of `refresh_cache`: work was put in the queue; none of it has run yet. */
export type RefreshAnswer =
  | { readonly queued: true; readonly text: string }
  | {
      readonly queued: false;
      /** why nothing was queued; `newer` when a newer server owns the cache */
      readonly reason: "disabled" | "newer" | "unavailable";
    };

/**
 * The cache as the tools use it. Reading a calendar goes through the cache when it can be
 * trusted and reads the files directly otherwise (and has the directory indexed in the
 * background); a write tool tells the cache afterwards that a directory changed.
 */
export interface Cache {
  /** the events and problems of one calendar directory, from the cache or the files */
  readonly readCalendar: (dir: string) => Effect.Effect<CalendarRead>;
  /** a calendar file was written or read directly: index the directory in the background */
  readonly directoryChanged: (dir: string) => void;
  readonly refresh: (request: RefreshRequest) => RefreshAnswer;
  /** stops the watchers, timers and workers; resolves when they are gone or the wait ran out */
  readonly close: () => Promise<void>;
}

export type { CalendarRead };
