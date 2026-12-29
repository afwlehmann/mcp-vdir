import type { BigIntStats } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { type FileRead, isEventFile, readIcsFile, stampOf } from "../vdir.js";
import { isNewer, type OpenOutcome, openStore, type Store } from "./db.js";
import { type FileStamp, rowOf, toRead, unreadableRow } from "./rows.js";
import type { FromWorker, StoredRow, Task, TaskResult, ToWorker, WorkerInput } from "./schema.js";

// The entry of a cache worker thread (effect layer): it opens the store, runs one task per
// message and answers the scheduler. It never writes to stdout or stderr; a line worth logging
// goes to the parent, and no reason it names a file, an event or a calendar path.

/** How many files are read at the same time. */
export const READ_CONCURRENCY = 8;

/** How long the thread waits for its last message to reach the parent before it exits. */
export const FLUSH_MS = 20;

/** The file names a `files` task accepts: the second check after the caller's validation. */
export const isPlainEventName = (name: string): boolean =>
  /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,200}$/.test(name) && /\.ics$/i.test(name);

type Attempt<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: unknown };

/** A promise as a value, so failures are handled without try/catch. */
const attempt = <A>(p: Promise<A>): Promise<Attempt<A>> =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

const codeOf = (u: unknown): string | undefined =>
  typeof u === "object" && u !== null && "code" in u && typeof u.code === "string" ? u.code : undefined;

/** The result of a step that only ends in a value or in the task's answer. */
type Step<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly result: TaskResult };

const DONE: TaskResult = { kind: "done" };
const NEWER: TaskResult = { kind: "newer" };
const retry = (reason: string): TaskResult => ({ kind: "retry", reason });

/** Reasons of a retry: they name the step, never a file. */
export const REASONS = {
  ensure: (state: "busy" | "unsafe"): string => `the cache database is ${state}`,
  list: "the directory cannot be listed",
  state: "the state of a file cannot be read",
  changed: "a file changed while it was read",
  write: "the cache database cannot be written",
  unknown: "unknown task",
  internal: "internal error",
} as const;

/** Runs a write on the store; a newer database answers `newer`, anything else is a retry. */
const write = (f: () => unknown): TaskResult | undefined => {
  try {
    f();
    return undefined;
  } catch (u) {
    return isNewer(u) ? NEWER : retry(REASONS.write);
  }
};

/** Reads a value from the store the same way. */
const read = <A>(f: () => A): Step<A> => {
  try {
    return { ok: true, value: f() };
  } catch (u) {
    return { ok: false, result: isNewer(u) ? NEWER : retry(REASONS.write) };
  }
};

// ---------- decisions (pure) ----------

export type EntryVerdict = "seen" | "skipped" | "gone" | "retry";

/**
 * What the `stat` of a listed entry means: `seen` (a regular file), `skipped` (anything else, a
 * directory called `x.ics`, a socket), `gone` (removed since the listing) or `retry` (the task
 * cannot know the directory's state).
 */
export const statVerdict = (s: Attempt<Pick<BigIntStats, "isFile">>): EntryVerdict =>
  s.ok ? (s.value.isFile() ? "seen" : "skipped") : codeOf(s.error) === "ENOENT" ? "gone" : "retry";

export type ReadVerdict =
  | { readonly kind: "row"; readonly row: StoredRow }
  /** the entry is not a regular file any more */
  | { readonly kind: "none" }
  /** the file changed while it was read; the task runs again */
  | { readonly kind: "retry" };

/**
 * The row a read makes: none for an entry that is not a regular file, the row of what was read
 * (with the stamp the caller saw when the read has none of its own), an unreadable row for any
 * other failure, and a retry when the file changed while it was read.
 */
export const readVerdict = (name: string, stamp: string, r: Attempt<FileRead>): ReadVerdict => {
  if (!r.ok)
    return codeOf(r.error) === "ECHANGED"
      ? { kind: "retry" }
      : { kind: "row", row: unreadableRow(name, stamp, r.error) };
  const row = rowOf(name, stamp, r.value);
  return row === undefined ? { kind: "none" } : { kind: "row", row };
};

type Entry =
  | { readonly kind: "seen"; readonly name: string; readonly stamp: string }
  | { readonly kind: "gone" | "skipped" | "retry"; readonly name: string };

/** The state of one listed entry, or why the task cannot go on. */
const entryOf = async (vdir: string, name: string): Promise<Entry> => {
  const s = await attempt(stat(join(vdir, name), { bigint: true }));
  const verdict = statVerdict(s);
  const stamp = s.ok && s.value.isFile() ? stampOf(s.value) : "";
  return verdict === "seen" ? { kind: verdict, name, stamp } : { kind: verdict, name };
};

/** Slices of at most `READ_CONCURRENCY` names. */
const groups = <A>(xs: readonly A[]): readonly (readonly A[])[] =>
  xs.flatMap((_, i) => (i % READ_CONCURRENCY === 0 ? [xs.slice(i, i + READ_CONCURRENCY)] : []));

// ---------- tasks ----------

/** Reads the listed files that changed; a file that changed while it was read stops the task. */
const readChanged = async (
  vdir: string,
  listed: readonly FileStamp[],
  known: readonly FileStamp[],
): Promise<Step<readonly StoredRow[]>> => {
  const stamps = new Map(listed.map((f) => [f.name, f.stamp] as const));
  const rows: StoredRow[] = [];
  for (const group of groups(toRead(listed, known))) {
    const reads = await Promise.all(
      group.map(async (name) =>
        readVerdict(name, stamps.get(name) ?? "", await attempt(readIcsFile(join(vdir, name)))),
      ),
    );
    if (reads.some((r) => r.kind === "retry")) return { ok: false, result: retry(REASONS.changed) };
    for (const r of reads) if (r.kind === "row") rows.push(r.row);
  }
  return { ok: true, value: rows };
};

const scan = async (store: Store, vdir: string): Promise<TaskResult> => {
  const listed = await attempt(readdir(vdir));
  if (!listed.ok) {
    const code = codeOf(listed.error);
    return code === "ENOENT" || code === "ENOTDIR"
      ? (write(() => store.forget(vdir)) ?? DONE)
      : retry(REASONS.list);
  }
  const entries = await Promise.all(listed.value.filter(isEventFile).map((name) => entryOf(vdir, name)));
  if (entries.some((e) => e.kind === "retry")) return retry(REASONS.state);
  const files = entries.flatMap((e) => (e.kind === "seen" ? [e] : []));
  const known = read(() => store.list(vdir));
  if (!known.ok) return known.result;
  const rows = await readChanged(vdir, files, known.value);
  if (!rows.ok) return rows.result;
  return (
    write(() =>
      store.scanCommit(
        vdir,
        rows.value,
        files.map((f) => f.name),
      ),
    ) ?? DONE
  );
};

const files = async (store: Store, vdir: string, names: readonly string[]): Promise<TaskResult> => {
  const ticket = read(() => store.ticket());
  if (!ticket.ok) return ticket.result;
  const rows: StoredRow[] = [];
  const missing: string[] = [];
  const irregular: string[] = [];
  for (const name of names.filter(isPlainEventName)) {
    const file = join(vdir, name);
    const s = await attempt(stat(file, { bigint: true }));
    if (!s.ok) {
      if (codeOf(s.error) !== "ENOENT") return retry(REASONS.state);
      missing.push(name);
      continue;
    }
    const verdict = readVerdict(name, stampOf(s.value), await attempt(readIcsFile(file)));
    if (verdict.kind === "retry") return retry(REASONS.changed);
    if (verdict.kind === "row") rows.push(verdict.row);
    else irregular.push(name);
  }
  let gone = missing;
  if (irregular.length > 0) {
    const known = read(() => store.list(vdir));
    if (!known.ok) return known.result;
    const kept = new Set(known.value.map((k) => k.name));
    gone = [...missing, ...irregular.filter((n) => kept.has(n))];
  }
  return write(() => store.filesCommit(vdir, rows, gone, ticket.value)) ?? DONE;
};

const purge = async (store: Store): Promise<TaskResult> => {
  const known = read(() => store.vdirs());
  if (!known.ok) return known.result;
  for (const vdir of known.value) {
    const s = await attempt(stat(vdir));
    if (s.ok || (codeOf(s.error) !== "ENOENT" && codeOf(s.error) !== "ENOTDIR")) continue;
    const result = write(() => store.forget(vdir));
    if (result !== undefined) return result;
  }
  return DONE;
};

/** Runs one task to its end; it never throws. */
export const runTask = async (store: Store, task: Task): Promise<TaskResult> =>
  task.kind === "scan"
    ? scan(store, task.vdir)
    : task.kind === "files"
      ? files(store, task.vdir, task.names)
      : purge(store);

/**
 * Runs one task: the store is checked first (`newer` when the database is not ours, a retry when
 * it is busy or unsafe for now); any unexpected error is a retry with a generic reason.
 */
export const checkedTask = async (store: Store, task: Task): Promise<TaskResult> => {
  try {
    const state = await store.ensure();
    if (state !== "ok") return state === "newer" ? NEWER : retry(REASONS.ensure(state));
    return await runTask(store, task);
  } catch {
    return retry(REASONS.internal);
  }
};

// ---------- messages ----------

type Parsed = { readonly id: number; readonly task: Task | undefined };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The task of a message; `task` is `undefined` for a task the worker does not know. */
export const parseMessage = (u: unknown): Parsed | undefined => {
  if (!isRecord(u) || u.type !== "task" || !isRecord(u.task) || typeof u.task.id !== "number")
    return undefined;
  const { id, kind, vdir, names } = u.task;
  const task: Task | undefined =
    kind === "purge"
      ? { kind, id }
      : kind === "scan" && typeof vdir === "string"
        ? { kind, id, vdir }
        : kind === "files" &&
            typeof vdir === "string" &&
            Array.isArray(names) &&
            names.every((n) => typeof n === "string")
          ? { kind, id, vdir, names: names as string[] }
          : undefined;
  return { id, task };
};

type Post = (m: FromWorker) => void;

/** Answers one message: a task runs and gets its result, anything else is ignored. */
export const answer = async (store: Store, post: Post, u: unknown): Promise<void> => {
  const parsed = parseMessage(u);
  if (parsed === undefined) return;
  const result = parsed.task === undefined ? retry(REASONS.unknown) : await checkedTask(store, parsed.task);
  post({ type: "result", id: parsed.id, result });
};

/** The input of the worker, or why the worker cannot start. */
const inputOf = (u: unknown): WorkerInput | "failed" =>
  isRecord(u) && typeof u.cachePath === "string" && u.cachePath !== "" && typeof u.version === "number"
    ? { cachePath: u.cachePath, version: u.version }
    : "failed";

const main = async (): Promise<void> => {
  const port = parentPort;
  if (port === null) return;
  const post: Post = (m) => port.postMessage(m satisfies FromWorker);
  const input = inputOf(workerData);
  /** Says why the worker cannot work and ends the thread with code 1; the message goes out first. */
  const unavailable = async (reason: "failed" | "busy" | "unsafe" | "newer"): Promise<void> => {
    post({ type: "unavailable", reason });
    await new Promise<void>((resolve) => setTimeout(resolve, FLUSH_MS));
    process.exit(1);
  };
  if (input === "failed") return unavailable("failed");
  let outcome: OpenOutcome;
  try {
    // the store takes its lock inside this directory, so the directory has to be there first
    await mkdir(dirname(input.cachePath), { recursive: true, mode: 0o700 });
    outcome = await openStore(input.cachePath, input.version);
  } catch {
    return unavailable("failed");
  }
  if (!outcome.ok) return unavailable(outcome.reason);
  if (outcome.recovered === true) {
    post({ type: "log", line: "mcp-vdir: cache: a damaged cache database was set aside and built again" });
  }
  post({ type: "ready" });
  port.on("message", (u: ToWorker) => void answer(outcome.store, post, u));
};

void main();
