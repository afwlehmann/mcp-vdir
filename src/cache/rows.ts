import { Result } from "effect";
import { classification } from "../events.js";
import { calendarWarnings, classifyFile, decodeIcs, events } from "../ics.js";
import { type FileRead, MAX_FILE_BYTES } from "../vdir.js";
import type { StoredRow } from "./schema.js";

// Pure builders of the rows the cache stores for one calendar file, worded exactly as the direct
// reader (`src/reader.ts`) words them, only without the file name: the tools print a row's message
// as `${file}: ${message}`.

const reasonOf = (u: unknown): string => (u instanceof Error ? u.message : String(u));

const problem = (name: string, stamp: string, message: string): StoredRow => ({
  name,
  stamp,
  row: { kind: "problem", name, message },
});

/** A file that could not be read at all (the stamp is the one the caller saw when it listed). */
export const unreadableRow = (name: string, stamp: string, error: unknown): StoredRow =>
  problem(name, stamp, `unreadable (${reasonOf(error)})`);

/** Whether any VEVENT of the file keeps its details from the tools (CLASS absent means PUBLIC). */
const hasHiddenEvent = (lines: readonly string[]): boolean =>
  events(lines).some((e) => classification(e) !== "PUBLIC");

const decodedRow = (
  name: string,
  stamp: string,
  decoded: Result.Result<string[], { readonly message: string }>,
): StoredRow =>
  Result.match(decoded, {
    onFailure: (e) => problem(name, stamp, `${e.message}, skipped`),
    onSuccess: (lines) => {
      const cls = classifyFile(lines);
      if (cls.kind === "unusable") return problem(name, stamp, cls.reason);
      if (hasHiddenEvent(lines)) return { name, stamp, row: { kind: "hidden", name, uid: cls.uid } };
      return {
        name,
        stamp,
        row: { kind: "event", name, uid: cls.uid },
        lines,
        warnings: calendarWarnings(lines),
      };
    },
  });

/**
 * The row of a file that was read: nothing for a file that is not a regular file (`ignored`), a
 * problem row for one that is too big (with the stamp the caller saw), and otherwise an event, a
 * hidden or a problem row with the stamp of the bytes that were read.
 */
export const rowOf = (name: string, stamp: string, read: FileRead): StoredRow | undefined => {
  if (read.kind === "ignored") return undefined;
  if (read.kind === "toobig") return problem(name, stamp, `skipped, larger than ${MAX_FILE_BYTES} bytes`);
  return decodedRow(name, read.stamp, decodeIcs(read.bytes));
};

/** A file name with the state of the file (`stampOf`). */
export interface FileStamp {
  readonly name: string;
  readonly stamp: string;
}

/** The listed files that must be read again: the cache has no row for them, or one of another state. */
export const toRead = (listed: readonly FileStamp[], known: readonly FileStamp[]): readonly string[] => {
  const stamps = new Map(known.map((k) => [k.name, k.stamp] as const));
  return listed.filter((f) => stamps.get(f.name) !== f.stamp).map((f) => f.name);
};
