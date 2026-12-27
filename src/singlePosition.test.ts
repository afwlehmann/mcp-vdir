import { describe, expect, it } from "vitest";
import type { Recurrence, RecurrenceSpec } from "./recurrence.js";
import { positionsWarning, seriesParts, severalPositions } from "./singlePosition.js";
import { failure, unwrap } from "./testlib.js";

const weekdays = (nths: readonly (1 | 2 | 3 | 4 | -1)[], interval?: number): Recurrence => ({
  kind: "monthly_weekdays",
  nths: [...nths],
  weekday: "monday",
  ...(interval === undefined ? {} : { interval }),
});
const spec = (pattern: Recurrence, ending?: RecurrenceSpec["ending"]): RecurrenceSpec => ({
  pattern,
  ...(ending === undefined ? {} : { ending }),
});
const parts = (start: string, recurrence: RecurrenceSpec | undefined, end?: string) =>
  unwrap(seriesParts({ uid: "u", start, end, recurrence }, "single_position_series"));

// 2026-12-14 is the 2nd Monday of December 2026, 2026-12-28 the 4th (and last)
describe("severalPositions", () => {
  it("lists the distinct positions of a monthly_weekdays rule in canonical order", () => {
    expect(severalPositions(weekdays([4, 2, 2]))).toEqual([2, 4]);
    expect(severalPositions(weekdays([-1, 1]))).toEqual([1, -1]);
  });
  it("is empty for one position and for other patterns", () => {
    expect(severalPositions(weekdays([2, 2]))).toEqual([]);
    expect(severalPositions({ kind: "monthly_weekday", nth: 2, weekday: "monday" })).toEqual([]);
    expect(severalPositions({ kind: "daily" })).toEqual([]);
    expect(severalPositions(undefined)).toEqual([]);
  });
});

describe("seriesParts", () => {
  it("is the one series as given without compat", () => {
    const r = spec(weekdays([2, 4]));
    expect(
      unwrap(
        seriesParts(
          { uid: "u", start: "2026-12-14T10:00", end: "2026-12-14T11:00", recurrence: r },
          undefined,
        ),
      ),
    ).toEqual([{ uid: "u", start: "2026-12-14T10:00", end: "2026-12-14T11:00", recurrence: r }]);
  });

  it("leaves other patterns, a single position and an invalid start alone", () => {
    for (const r of [
      undefined,
      spec({ kind: "daily" }),
      spec({ kind: "monthly_weekday", nth: 2, weekday: "monday" }),
      spec(weekdays([2])),
    ])
      expect(parts("2026-12-14T10:00", r)).toEqual([
        { uid: "u", start: "2026-12-14T10:00", end: undefined, recurrence: r },
      ]);
    const r = spec(weekdays([2, 4]));
    expect(parts("2026-13-40T10:00", r)).toHaveLength(1);
    expect(parts("tomorrow", r)).toHaveLength(1);
  });

  it("writes one monthly_weekday series per position, each starting on its first day", () => {
    const r = spec(weekdays([4, 2]), { kind: "until", date: "2027-06-30" });
    expect(parts("2026-12-14T10:00", r, "2026-12-14T11:00")).toEqual([
      {
        uid: "u",
        start: "2026-12-14T10:00",
        end: "2026-12-14T11:00",
        recurrence: {
          pattern: { kind: "monthly_weekday", interval: undefined, nth: 2, weekday: "monday" },
          ending: { kind: "until", date: "2027-06-30" },
        },
      },
      {
        uid: "u-2",
        start: "2026-12-28T10:00",
        end: "2026-12-28T11:00",
        recurrence: {
          pattern: { kind: "monthly_weekday", interval: undefined, nth: 4, weekday: "monday" },
          ending: { kind: "until", date: "2027-06-30" },
        },
      },
    ]);
  });

  it("starts the earlier position in the next month when start is the later one", () => {
    // 2027-01-11 is the 2nd Monday of January 2027
    expect(parts("2026-12-28T10:00:00", spec(weekdays([2, 4]))).map((p) => [p.uid, p.start])).toEqual([
      ["u", "2027-01-11T10:00:00"],
      ["u-2", "2026-12-28T10:00:00"],
    ]);
  });

  it("follows the interval and the last position", () => {
    // every 2nd month: from the 4th Monday of December the 2nd Monday is 2027-02-08
    expect(parts("2026-12-28T09:00", spec(weekdays([2, 4], 2))).map((p) => p.start)).toEqual([
      "2027-02-08T09:00",
      "2026-12-28T09:00",
    ]);
    expect(
      parts("2026-12-28T09:00", spec(weekdays([1, -1]))).map((p) => [p.start, p.recurrence?.pattern]),
    ).toEqual([
      ["2027-01-04T09:00", { kind: "monthly_weekday", interval: undefined, nth: 1, weekday: "monday" }],
      ["2026-12-28T09:00", { kind: "monthly_weekday", interval: undefined, nth: -1, weekday: "monday" }],
    ]);
    // the last Monday of a month with five Mondays: the 4th Monday comes a month later
    expect(parts("2026-11-30", spec(weekdays([4, -1]))).map((p) => p.start)).toEqual([
      "2026-12-28",
      "2026-11-30",
    ]);
  });

  it("moves an all-day event's last day by the same whole days, across months and years", () => {
    expect(parts("2026-12-14", spec(weekdays([2, 4])), "2026-12-15").map((p) => [p.start, p.end])).toEqual([
      ["2026-12-14", "2026-12-15"],
      ["2026-12-28", "2026-12-29"],
    ]);
    expect(parts("2026-12-28", spec(weekdays([2, 4])), "2026-12-31").map((p) => [p.start, p.end])).toEqual([
      ["2027-01-11", "2027-01-14"],
      ["2026-12-28", "2026-12-31"],
    ]);
  });

  it("keeps a missing end missing (a duration follows later)", () => {
    expect(parts("2026-12-14T10:00", spec(weekdays([2, 4]))).map((p) => p.end)).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("refuses a start that is none of the positions", () => {
    // 2026-12-21 is the 3rd Monday; 2026-12-15 a Tuesday
    for (const start of ["2026-12-21T10:00", "2026-12-15T10:00"])
      expect(
        failure(
          seriesParts({ uid: "u", start, recurrence: spec(weekdays([2, 4])) }, "single_position_series"),
        ).message,
      ).toMatch(/does not satisfy the recurrence rule/);
  });

  it("refuses an ending of kind count, accepts never and an explicit until", () => {
    expect(
      failure(
        seriesParts(
          { uid: "u", start: "2026-12-14", recurrence: spec(weekdays([2, 4]), { kind: "count", count: 6 }) },
          "single_position_series",
        ),
      ).message,
    ).toMatch(/'count'/);
    expect(parts("2026-12-14", spec(weekdays([2, 4]), { kind: "never" }))).toHaveLength(2);
    // count with one position is not split, so it stays allowed
    expect(parts("2026-12-14", spec(weekdays([2]), { kind: "count", count: 6 }))).toHaveLength(1);
  });
});

describe("positionsWarning", () => {
  it("warns about several positions in one rule only", () => {
    expect(positionsWarning(weekdays([2, 4]))).toMatch(/Outlook and Exchange.*single_position_series/);
    expect(positionsWarning(weekdays([2]))).toBeUndefined();
    expect(positionsWarning({ kind: "weekly", weekdays: ["monday", "friday"] })).toBeUndefined();
    expect(positionsWarning(undefined)).toBeUndefined();
  });
});
