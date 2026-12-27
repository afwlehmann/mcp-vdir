import { Result } from "effect";
import { z } from "zod";
import { InvalidInput } from "./errors.js";
import {
  canonicalNths,
  type Nth,
  type Recurrence,
  type RecurrenceSpec,
  WEEKDAY_BY_UTC_DAY,
} from "./recurrence.js";

/**
 * Compatibility with clients that model a monthly rule as one "nth weekday" (reported for Outlook
 * and Exchange): RFC 5545 allows `BYDAY=2MO,4MO`, but they cannot show it. `single_position_series`
 * writes one standard series per position instead. The default stays the single RFC 5545 rule.
 */
export const Compat = z.enum(["single_position_series"]);
export type Compat = z.infer<typeof Compat>;

const DAY_MS = 86_400_000;

/** The distinct positions of a `monthly_weekdays` rule with more than one position (canonical order), else none. */
export const severalPositions = (r: Recurrence | undefined): readonly Nth[] => {
  const nths = r?.kind === "monthly_weekdays" ? canonicalNths(r.nths) : [];
  return nths.length > 1 ? nths : [];
};

/** UTC midnight (ms) of the `nth` (or, with -1, the last) `weekday` (0 = Sunday) of the month. */
const nthWeekdayOf = (year: number, month0: number, weekday: number, nth: Nth): number => {
  if (nth === -1) {
    const last = new Date(Date.UTC(year, month0 + 1, 0));
    return last.getTime() - ((last.getUTCDay() - weekday + 7) % 7) * DAY_MS;
  }
  const firstDow = new Date(Date.UTC(year, month0, 1)).getUTCDay();
  return Date.UTC(year, month0, 1 + ((weekday - firstDow + 7) % 7) + 7 * (nth - 1));
};

/**
 * The first day on or after `from` (UTC midnight, ms) that is the `nth` weekday of a month in the
 * rule's rhythm: the month of `from`, then every `interval` months. Only the first two months can
 * hold it, because the second one is later than `from` in every case.
 */
const firstOccurrence = (from: number, nth: Nth, weekday: number, interval: number): number => {
  const d = new Date(from);
  const base = d.getUTCFullYear() * 12 + d.getUTCMonth();
  const inMonth = (months: number): number =>
    nthWeekdayOf(Math.floor(months / 12), months % 12, weekday, nth);
  const here = inMonth(base);
  return here >= from ? here : inMonth(base + interval);
};

const DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})/;

/** UTC midnight (ms) of the `YYYY-MM-DD` that starts `s`, or undefined when it is none or not a real date. */
const dayOf = (s: string): number | undefined => {
  const m = DATE_PREFIX.exec(s);
  if (m === null) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  return back.getUTCFullYear() === y && back.getUTCMonth() === mo - 1 && back.getUTCDate() === d
    ? ms
    : undefined;
};

/** Moves the date part of an ISO date or date-time by whole calendar days; the time of day stays. */
const shiftDays = (s: string, days: number): string => {
  const ms = dayOf(s);
  return ms === undefined || days === 0
    ? s
    : new Date(ms + days * DAY_MS).toISOString().slice(0, 10) + s.slice(10);
};

/** One event file to write: the series of one weekday position (or the only series). */
export interface SeriesPart {
  readonly uid: string;
  readonly start: string;
  readonly end: string | undefined;
  readonly recurrence: RecurrenceSpec | undefined;
}

/**
 * The series to write. Without `compat`, or when the rule has no several positions, that is the one
 * series as given. With `single_position_series` and a `monthly_weekdays` rule of several positions it
 * is one `monthly_weekday` series per position, in canonical order (1st..4th, then the last):
 * - each starts on its position's first day on or after `start` (`start` itself must be one of the
 *   positions, as for the single rule), so `start`/`end` move by whole calendar days and the time of
 *   day and the zone stay;
 * - the first series keeps `uid`, the next ones are `<uid>-2`, `<uid>-3`, ...;
 * - an `ending` of `count` is refused (it would count per series), `until` and `never` carry over.
 */
export const seriesParts = (
  input: {
    readonly uid: string;
    readonly start: string;
    readonly end?: string | undefined;
    readonly recurrence?: RecurrenceSpec | undefined;
  },
  compat: Compat | undefined,
): Result.Result<readonly SeriesPart[], InvalidInput> => {
  const { uid, recurrence } = input;
  const start = input.start.trim();
  const end = input.end?.trim() || undefined;
  const single: readonly SeriesPart[] = [{ uid, start, end, recurrence }];
  const pattern = recurrence?.pattern;
  const positions = compat === undefined ? [] : severalPositions(pattern);
  const from = dayOf(start);
  if (pattern?.kind !== "monthly_weekdays" || positions.length === 0 || from === undefined)
    return Result.succeed(single);
  if (recurrence?.ending?.kind === "count")
    return Result.fail(
      new InvalidInput({
        message:
          "compat 'single_position_series' cannot be combined with an ending of kind 'count' (it would count per series): use 'until' or 'never'",
      }),
    );
  const weekday = WEEKDAY_BY_UTC_DAY.indexOf(pattern.weekday);
  const firsts = positions.map((nth) => firstOccurrence(from, nth, weekday, pattern.interval ?? 1));
  if (!firsts.includes(from))
    return Result.fail(
      new InvalidInput({
        message: `date ${start.slice(0, 10)} does not satisfy the recurrence rule (first occurrence must match)`,
      }),
    );
  return Result.succeed(
    positions.map((nth, i) => {
      const days = Math.round((firsts[i]! - from) / DAY_MS);
      return {
        uid: i === 0 ? uid : `${uid}-${i + 1}`,
        start: shiftDays(start, days),
        end: end === undefined ? undefined : shiftDays(end, days),
        recurrence: {
          pattern: { kind: "monthly_weekday", interval: pattern.interval, nth, weekday: pattern.weekday },
          ending: recurrence?.ending,
        },
      };
    }),
  );
};

/** Advice for the calling agent when a `monthly_weekdays` rule with several positions was written as one rule. */
export const positionsWarning = (r: Recurrence | undefined): string | undefined =>
  severalPositions(r).length === 0
    ? undefined
    : "WARNING: the series has several weekday positions in one rule (e.g. BYDAY=2MO,4MO). That is valid iCalendar, but Outlook and Exchange (as reported by Outlook users) support only one position per monthly rule and may show just one of them or reject the event. The event was created; tell the user, and if they or the attendees use Outlook or Exchange, offer to recreate it with compat 'single_position_series' (one series per position, understood by every client) after the first event has been removed. Ask beforehand next time.";
