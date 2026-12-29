import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { type CalendarRead, type RawEvent, readCalendar } from "../reader.js";
import { isEventFile, stampOf } from "../vdir.js";
import { type StoredRow, type VdirRows, vdirKey } from "./schema.js";

// Reading one calendar through the cache. The cache is trusted only when its rows describe
// exactly the files that lie in the directory now (same names, same stamps); otherwise the files
// are read directly, exactly as without a cache, and the directory is indexed in the background.
// Nothing here parses an ICS file or opens the database: the rows come from `source`.

/** What the store answers for one directory: the rows, or why there are none. */
export type RowsAnswer = VdirRows | { readonly unavailable: true; readonly reason: string };

export interface RowsSource {
  readonly read: (key: string) => RowsAnswer;
  readonly close: () => void;
}

/** The event files of a directory as it lies now. */
export interface Listing {
  /** every entry that is an event file by its name */
  readonly names: readonly string[];
  /** plain file name -> `stampOf` of its `stat`; a file that vanished since the listing is left out */
  readonly stamps: ReadonlyMap<string, string>;
  /** entries that are not plain files (a directory called `x.ics`, a socket): the direct reader ignores them */
  readonly irregular: ReadonlySet<string>;
}

export type Listed = { readonly ok: true; readonly listing: Listing } | { readonly ok: false };

/** `cache`: built from the rows. `direct`: the files are read (a hidden file keeps its details out of the cache). `fallback`: read the files and have the directory indexed again. */
export type Decision = "cache" | "direct" | "fallback";

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const codeOf = (u: unknown): string | undefined =>
  typeof u === "object" && u !== null && "code" in u && typeof u.code === "string" ? u.code : undefined;

/** The event files of `dir` with their stamps. Never fails; a directory that cannot be listed, or a file that cannot be looked at, is not `ok`. */
export const listStamps = async (dir: string): Promise<Listed> => {
  let names: readonly string[];
  try {
    names = (await readdir(dir)).filter(isEventFile);
  } catch {
    return { ok: false };
  }
  const stamps = new Map<string, string>();
  const irregular = new Set<string>();
  const looked = await Promise.all(
    names.map(async (name): Promise<boolean> => {
      try {
        const s = await stat(join(dir, name), { bigint: true });
        if (s.isFile()) stamps.set(name, stampOf(s));
        else irregular.add(name);
        return true;
      } catch (u) {
        return codeOf(u) === "ENOENT"; // gone since the listing: left out
      }
    }),
  );
  return looked.every((ok) => ok) ? { ok: true, listing: { names, stamps, irregular } } : { ok: false };
};

type Usable = Result.Result<readonly StoredRow[], "unavailable" | "incomplete">;

/** Are there rows at all (the directory was indexed as a whole)? */
export const rowsUsable = (rows: RowsAnswer): Usable =>
  "unavailable" in rows
    ? Result.fail("unavailable")
    : rows.complete
      ? Result.succeed(rows.rows)
      : Result.fail("incomplete");

/**
 * Whether the rows may stand in for the files that were listed: only when every listed plain file
 * has a row with the same stamp and no row names a file that is gone. Rows of hidden files mean
 * the files are read directly.
 */
export const decide = (rows: RowsAnswer, listed: Listed): Decision => {
  const usable = rowsUsable(rows);
  if (Result.isFailure(usable) || !listed.ok) return "fallback";
  const byName = new Map(usable.success.map((r) => [r.name, r] as const));
  const { names, stamps, irregular } = listed.listing;
  if ([...stamps].some(([name, stamp]) => byName.get(name)?.stamp !== stamp)) return "fallback";
  const orphan = usable.success.some(
    (r) => !names.includes(r.name) || (!stamps.has(r.name) && !irregular.has(r.name)),
  );
  return orphan ? "fallback" : usable.success.some((r) => r.row.kind === "hidden") ? "direct" : "cache";
};

type Placed = {
  readonly file: string;
  readonly event: RawEvent | undefined;
  readonly problem: string | undefined;
  readonly warnings: readonly string[];
};

/**
 * The calendar as the direct reader returns it, built from the rows: files in path order, the
 * first file with a UID is used and each later one is reported, problems and warnings sorted.
 * A hidden row counts for duplicates but yields no event.
 */
export const rowsToRead = (dir: string, rows: readonly StoredRow[]): CalendarRead => {
  const fileOf = (name: string): string => join(dir, name);
  const sorted = [...rows].sort((a, b) => compare(fileOf(a.name), fileOf(b.name)));
  const seen = new Map<string, string>();
  const placed: readonly Placed[] = sorted.map((r) => {
    const file = fileOf(r.name);
    const row = r.row;
    if (row.kind === "problem")
      return { file, problem: `${file}: ${row.message}`, event: undefined, warnings: [] };
    const first = seen.get(row.uid);
    if (first !== undefined)
      return {
        file,
        problem: `${file}: duplicate UID '${row.uid}' (also in ${first}), skipped`,
        event: undefined,
        warnings: [],
      };
    seen.set(row.uid, file);
    return {
      file,
      problem: undefined,
      warnings: row.kind === "event" ? (r.warnings ?? []).map((w) => `${file}: ${w}`) : [],
      event: row.kind === "event" ? { file, lines: r.lines ?? [], uid: row.uid } : undefined,
    };
  });
  return {
    events: placed.flatMap((p) => (p.event === undefined ? [] : [p.event])),
    problems: placed.flatMap((p) => (p.problem === undefined ? [] : [p.problem])).sort(compare),
    warnings: placed.flatMap((p) => p.warnings ?? []).sort(compare),
  };
};

export interface CacheReaderOptions {
  readonly source: RowsSource;
  /** the directory was read directly: have it indexed in the background */
  readonly changed: (dir: string) => void;
  /** how the files are read directly; `readCalendar` unless a test says otherwise */
  readonly direct?: (dir: string) => Effect.Effect<CalendarRead>;
}

export interface CacheReader {
  readonly readCalendar: (dir: string) => Effect.Effect<CalendarRead>;
  readonly close: () => void;
}

/**
 * Reads one calendar directory: from the cache when its rows match the files, otherwise directly
 * (and the directory is indexed in the background). Never fails.
 */
export const createCacheReader = (options: CacheReaderOptions): CacheReader => {
  const direct = options.direct ?? readCalendar;
  const fallback = (dir: string): Effect.Effect<CalendarRead> =>
    Effect.sync(() => options.changed(dir)).pipe(Effect.andThen(direct(dir)));
  return {
    readCalendar: (dir) =>
      Effect.gen(function* () {
        const rows = options.source.read(vdirKey(dir));
        const usable = rowsUsable(rows);
        if (Result.isFailure(usable)) return yield* fallback(dir);
        const listed = yield* Effect.promise(() => listStamps(dir));
        const decision = decide({ complete: true, rows: usable.success }, listed);
        return decision === "cache"
          ? rowsToRead(dir, usable.success)
          : decision === "direct"
            ? yield* direct(dir)
            : yield* fallback(dir);
      }),
    close: options.source.close,
  };
};
