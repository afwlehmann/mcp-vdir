import { Result } from "effect";
import { InvalidInput } from "../errors.js";
import type { Settings } from "../settings.js";
import { vdirOf } from "../vdir.js";
import type { RefreshRequest } from "./schema.js";

// Pure: the parameters of the `refresh_cache` tool as a `RefreshRequest`. The directory always
// comes from the configuration (never from the call), and the file names are checked before they
// are handed to a worker; every problem is reported at once.

export interface RefreshParams {
  readonly calendar?: string | undefined;
  readonly files?: readonly string[] | undefined;
}

/** Most files one call may name. */
export const MAX_REFRESH_FILES = 1000;

/** A plain file name: letters, digits and `._-`, not starting with a dot, at most 201 characters. */
const PLAIN_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,200}$/;

/** Is this a plain `.ics` file name (no path, not hidden, not a temporary file)? */
export const isPlainIcsName = (name: string): boolean => PLAIN_NAME.test(name) && /\.ics$/i.test(name);

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const quoted = (names: readonly string[]): string => names.map((n) => JSON.stringify(n)).join(", ");

const FILES_NEED_CALENDAR =
  "files needs calendar (the calendar the files are in); without calendar every configured calendar is refreshed";
const NO_FILES = "files names no file; omit it to refresh the whole calendar";
const tooMany = (given: number): string =>
  `files names ${given} files, more than the ${MAX_REFRESH_FILES} allowed; split the call or omit files to refresh the whole calendar`;
const badNames = (names: readonly string[]): string =>
  `files must be plain .ics file names (no directory, no hidden or temporary name, no '@', at most 201 characters): ${quoted(names)}`;

type Parsed = Result.Result<RefreshRequest, InvalidInput>;

const fail = (message: string): Parsed => Result.fail(new InvalidInput({ message }));

const oneMessage = (problems: readonly string[]): Parsed => {
  const [first, ...rest] = problems;
  return fail(
    rest.length === 0
      ? (first ?? "invalid")
      : `${problems.length} problems:\n${problems.map((p) => `- ${p}`).join("\n")}`,
  );
};

/**
 * The request behind the parameters of `refresh_cache`: nothing means every calendar, a
 * `calendar` alone its whole directory, `calendar` with `files` those files (sorted, without
 * duplicates). A failure says everything that is wrong with the call.
 */
export const parseRefresh = (settings: Settings, p: RefreshParams): Parsed => {
  const calendar = p.calendar;
  if (calendar === undefined) {
    return p.files === undefined ? Result.succeed({ kind: "all" }) : fail(FILES_NEED_CALENDAR);
  }
  const dir = vdirOf(settings, calendar);
  const name = calendar.trim();
  if (p.files === undefined) {
    return typeof dir === "string" ? Result.succeed({ kind: "calendar", name, vdir: dir }) : Result.fail(dir);
  }
  const files = p.files;
  const bad = files.filter((f) => !isPlainIcsName(f));
  const problems = [
    ...(typeof dir === "string" ? [] : [dir.message]),
    ...(files.length === 0 ? [NO_FILES] : []),
    ...(files.length > MAX_REFRESH_FILES ? [tooMany(files.length)] : []),
    ...(bad.length === 0 ? [] : [badNames(bad)]),
  ];
  if (problems.length > 0 || typeof dir !== "string") return oneMessage(problems);
  return Result.succeed({
    kind: "files",
    name,
    vdir: dir,
    names: [...new Set(files)].sort(compare),
  });
};
