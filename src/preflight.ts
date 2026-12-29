import { access, constants, lstat, stat } from "node:fs/promises";
import { Effect, Result } from "effect";
import { cacheLocationProblem } from "./config.js";
import type { AppError } from "./errors.js";
import { type Settings, withoutCache } from "./settings.js";
import { collect, collectAll, problem, toInvalidInput, type Validated, valid } from "./validation.js";

/** Runs an effect as a validation: a failure becomes one problem instead of aborting the checks. */
const attempt = <A>(
  eff: Effect.Effect<A, AppError>,
  describe: (e: AppError) => string,
): Effect.Effect<Validated<A>> =>
  Effect.match(eff, { onFailure: (e) => problem(describe(e)), onSuccess: (a) => valid(a) });

/**
 * Every configured calendar `path` must be a directory the server can read; all unreadable ones are
 * listed together. A directory that cannot be written does not stop the server: the tools that
 * write fail with a message, the others work.
 */
export const checkVdirs = (settings: Settings): Effect.Effect<Validated<readonly unknown[]>> =>
  Effect.map(
    Effect.all(
      Object.entries(settings.calendars)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, c]) =>
          attempt(
            Effect.tryPromise({
              try: async () => {
                if (!(await stat(c.path)).isDirectory()) throw new Error("not a directory");
                await access(c.path, constants.R_OK);
              },
              catch: (u) => u as AppError,
            }),
            () => `calendars.${name}.path ${c.path} is not a directory that can be read`,
          ),
        ),
    ),
    (checks) => collectAll(checks),
  );

/** How every cache problem ends: the server works without the cache. */
const CACHE_OFF = "the cache is switched off, so events are read from the calendar files directly";

/** What the file system says about the cache directory. */
type CacheDir =
  | { readonly kind: "missing" }
  | { readonly kind: "writable" }
  | { readonly kind: "other"; readonly what: string }
  | { readonly kind: "not-writable" };

const isENOENT = (e: unknown): boolean => (e as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** `lstat` and `access` of the cache directory; nothing is created. */
const inspectCacheDir = (dir: string): Effect.Effect<CacheDir, AppError> =>
  Effect.tryPromise({
    try: async (): Promise<CacheDir> => {
      const stats = await lstat(dir).catch((e: unknown): undefined => {
        if (isENOENT(e)) return undefined;
        throw e;
      });
      // the directory is created on first use: a missing one is fine
      if (stats === undefined) return { kind: "missing" };
      if (stats.isSymbolicLink()) return { kind: "other", what: "a symbolic link" };
      if (!stats.isDirectory()) return { kind: "other", what: "not a directory" };
      const writable = await access(dir, constants.W_OK | constants.X_OK).then(
        () => true,
        () => false,
      );
      return { kind: writable ? "writable" : "not-writable" };
    },
    catch: (u) => u as AppError,
  });

/**
 * Whether the event cache can be used on this machine: its location must not be a calendar's
 * vdir, the directory of the config file, or inside or around either; a directory that exists
 * must be a real directory (not a symbolic link) the server can write and search. A problem
 * never stops the server: it only switches the cache off.
 */
export const checkCache = (settings: Settings): Effect.Effect<Validated<void>> =>
  Effect.gen(function* () {
    const dir = settings.cacheDir;
    const located = cacheLocationProblem(dir, settings.calendars, settings.configPath);
    if (located !== undefined) return problem(`${located} (to another absolute directory); ${CACHE_OFF}`);

    return yield* Effect.match(
      Effect.flatMap(
        inspectCacheDir(dir),
        (state): Effect.Effect<Validated<void>, AppError> =>
          Effect.sync(() => {
            switch (state.kind) {
              case "missing":
              case "writable":
                return valid(undefined);
              case "other":
                return problem(
                  `the cache directory ${dir} is ${state.what}: the cache needs a real directory of its own; set XDG_CACHE_HOME to another absolute directory; ${CACHE_OFF}`,
                );
              case "not-writable":
                return problem(
                  `the cache directory ${dir} cannot be written to: the server must be able to create and search files there; make it writable or set XDG_CACHE_HOME to another absolute directory; ${CACHE_OFF}`,
                );
            }
          }),
      ),
      {
        onFailure: (e) =>
          problem(
            `the cache directory ${dir} cannot be checked (${e.message}); set XDG_CACHE_HOME to another absolute directory; ${CACHE_OFF}`,
          ),
        onSuccess: (v: Validated<void>) => v,
      },
    );
  });

/**
 * Checks at server start that what the configuration says matches the machine. All checks run and
 * all their problems are reported together. A problem with the cache is not one of them: it only
 * switches the cache off (`cacheProblem`).
 */
export const preflight = (settings: Settings): Effect.Effect<Settings, AppError> =>
  Effect.gen(function* () {
    const configFile: Validated<void> =
      settings.configSource === "MCP_VDIR_CONFIG" && !settings.configFound
        ? problem(`MCP_VDIR_CONFIG points to ${settings.configPath}, which does not exist`)
        : valid(undefined);

    const noCalendars: Validated<void> =
      Object.keys(settings.calendars).length === 0
        ? problem(
            `no calendars are configured in ${settings.configPath}: add calendars.<name>.path (the folder of the calendar's .ics files), set MCP_VDIR_CALENDARS_<NAME>_PATH, or run \`mcp-vdir setup\``,
          )
        : valid(undefined);

    const vdirs = yield* checkVdirs(settings);
    const cache = yield* checkCache(settings);

    return yield* Result.match(collect({ configFile, noCalendars, vdirs }), {
      onFailure: (problems) => Effect.fail(toInvalidInput(problems)),
      // the cache never stops the server: its first problem switches it off
      onSuccess: () =>
        Effect.succeed(
          Result.match(cache, {
            onFailure: ([first]) => withoutCache(settings, first),
            onSuccess: () => settings,
          }),
        ),
    });
  });
