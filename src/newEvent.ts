import { Effect } from "effect";
import { resolveAddress, resolveAlarm, resolveCalendar } from "./config.js";
import { type AppError, InvalidInput, IoError } from "./errors.js";
import { stamp, unfoldLines } from "./ics.js";
import { parseEventTimes } from "./range.js";
import { buildIcs, type RecurrenceSpec } from "./recurrence.js";
import type { Settings } from "./settings.js";
import { type Compat, positionsWarning, type SeriesPart, seriesParts } from "./singlePosition.js";
import { createEvent, findEvent, newFileIn, vdirOf } from "./vdir.js";

export interface NewEventInput {
  readonly calendar?: string | undefined;
  /** `YYYY-MM-DD` (all-day) or `YYYY-MM-DDTHH:MM[:SS]` (timed) */
  readonly start: string;
  /** same form as `start`; for all-day events the last day (inclusive) */
  readonly end?: string | undefined;
  /** `1h`, `30m`, `1h30m`, `2d`; excludes `end` */
  readonly duration?: string | undefined;
  /** IANA zone of a timed event; the host zone when unset */
  readonly zone?: string | undefined;
  readonly summary: string;
  readonly location?: string | undefined;
  readonly description?: string | undefined;
  readonly alarm?: string | undefined;
  readonly recurrence?: RecurrenceSpec | undefined;
  readonly attendees?: readonly string[] | undefined;
  readonly organizer?: string | undefined;
  /** `single_position_series`: a `monthly_weekdays` rule of several positions becomes one series per position */
  readonly compat?: Compat | undefined;
}

/** ICS DTSTAMP, e.g. 20261102T100000Z */
export const timestamp = stamp;

/** Advice for the calling agent when a title contains "/", else undefined. */
export const titleWarning = (summary: string): string | undefined =>
  summary.includes("/")
    ? 'WARNING: the title contains "/". Some CalDAV servers have synchronization problems with such titles. The event was created; tell the user, and suggest a title without "/" (e.g. "-" or "and") if sync trouble appears.'
    : undefined;

/**
 * Builds the event as ICS and writes it as a new file `<uid>.ics` into the calendar's vdir. The uid and the clock are passed in, so this never reads global state; the host
 * zone comes from the settings. A successful result names the uid and carries a warning for the
 * agent when the title contains "/".
 */
export const newEvent = (
  settings: Settings,
  input: NewEventInput,
  uid: string,
  now: Date,
): Effect.Effect<string, AppError> => {
  const warnings = [
    titleWarning(input.summary),
    input.compat === undefined ? positionsWarning(input.recurrence?.pattern) : undefined,
  ].filter((w): w is string => w !== undefined);
  return Effect.map(create(settings, input, uid, now), (out) => [out, ...warnings].join("\n"));
};

/** The failure `e` with the uids that were already written before it. */
const afterCreated = (e: AppError, created: readonly string[]): AppError => {
  const message = `${e.message} (already created before the failure: uid ${created.join(", ")}; remove those events or report the problem to the user)`;
  return e._tag === "IoError" ? new IoError({ message }) : new InvalidInput({ message });
};

interface Built {
  readonly uid: string;
  readonly file: string;
  readonly ics: string;
}

/** Writes the files one after the other; a failure names the uids written before it. */
const writeAll = (
  built: readonly Built[],
  created: readonly string[] = [],
): Effect.Effect<readonly string[], AppError> => {
  const [next, ...rest] = built;
  return next === undefined
    ? Effect.succeed(created)
    : createEvent(next.file, unfoldLines(next.ics)).pipe(
        Effect.mapError((e) => (created.length === 0 ? e : afterCreated(e, created))),
        Effect.flatMap(() => writeAll(rest, [...created, next.uid])),
      );
};

const create = (
  settings: Settings,
  {
    recurrence,
    attendees = [],
    organizer,
    calendar: named,
    start,
    end,
    duration,
    zone,
    compat,
    ...p
  }: NewEventInput,
  uid: string,
  now: Date,
): Effect.Effect<string, AppError> => {
  const invited = attendees.length > 0;
  if (!invited && organizer !== undefined)
    return Effect.fail(new InvalidInput({ message: "organizer is only valid together with attendees" }));
  // the calendar the call names, else the default calendar; there is no other default
  const calendar = resolveCalendar(settings, named);
  if (calendar === undefined)
    return Effect.fail(
      new InvalidInput({
        message:
          'no calendar given and no default calendar is configured: pass "calendar" (see list_calendars) or set "defaultCalendar" in the config',
      }),
    );
  return Effect.gen(function* () {
    const dir = vdirOf(settings, calendar);
    if (typeof dir !== "string") return yield* Effect.fail(dir);
    const parts: readonly SeriesPart[] = yield* Effect.fromResult(
      seriesParts({ uid, start, end, recurrence }, compat),
    );
    const from = invited
      ? yield* Effect.fromResult(resolveAddress(settings.calendars, calendar, organizer))
      : undefined;
    // everything is built and checked before the first file is written
    const built: readonly Built[] = yield* Effect.forEach(parts, (part) =>
      Effect.gen(function* () {
        const file = newFileIn(dir, `${part.uid}.ics`);
        if (typeof file !== "string") return yield* Effect.fail(file);
        const times = yield* Effect.fromResult(
          parseEventTimes({ start: part.start, end: part.end, duration, zone }, settings.timezone),
        );
        // an explicit alarm wins, then the calendar's own `alarm`; `none` or neither means no reminder
        const ics = yield* Effect.fromResult(
          buildIcs(
            {
              summary: p.summary,
              times,
              recurrence: part.recurrence?.pattern,
              ending: part.recurrence?.ending,
              location: p.location,
              description: p.description,
              alarm: resolveAlarm(settings, calendar, p.alarm),
              organizer: from,
              attendees: attendees.map((a) => a.trim()),
            },
            part.uid,
            timestamp(now),
          ),
        );
        // a UID is unique in its calendar collection (RFC 4791 4.1): another file with this UID means
        // no new file. The file of this very name is left to `createEvent`, which refuses to overwrite it.
        const holder = yield* Effect.match(findEvent(settings, calendar, part.uid), {
          onFailure: () => undefined,
          onSuccess: (stored) => stored,
        });
        if (holder !== undefined && holder.file !== file)
          return yield* Effect.fail(
            new InvalidInput({
              message: `uid ${part.uid} is already used by another event in calendar '${calendar}'`,
            }),
          );
        return { uid: part.uid, file, ics };
      }),
    );
    const created = yield* writeAll(built);
    const title = p.summary.trim();
    return created.length === 1
      ? `Created event '${title}' (uid ${created[0]}) in calendar '${calendar}'.`
      : `Created event '${title}' as ${created.length} series, one per weekday position (uids ${created.join(", ")}), in calendar '${calendar}'.`;
  });
};
