import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect } from "vitest";
import { type NewEventInput, newEvent } from "../newEvent.js";
import { itReq, removeDir, runFail, runOk, tempDir, testSettings, unfold } from "../testlib.js";

const NOW = new Date("2026-11-02T10:00:00Z");
// 2026-12-14 is the 2nd Monday of December 2026, 2026-12-28 the 4th
const input: NewEventInput = {
  calendar: "work",
  start: "2026-12-14T10:00",
  end: "2026-12-14T11:00",
  zone: "Europe/Berlin",
  summary: "Planning",
  recurrence: { pattern: { kind: "monthly_weekdays", nths: [2, 4], weekday: "monday" } },
};

let dir: string;
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(() => removeDir(dir));

const settings = () => testSettings({ calendars: { work: { path: dir } } });
const veventLines = async (name: string): Promise<string[]> => {
  const lines = unfold(await readFile(join(dir, name), "utf8")).split("\r\n");
  return lines.slice(lines.indexOf("BEGIN:VEVENT"));
};

itReq(
  "POLICY:several-weekday-positions-one-rule",
  "writes one RRULE with all positions and warns, but only for several positions",
  async () => {
    const out = await runOk(newEvent(settings(), input, "u1", NOW));
    expect(await readdir(dir)).toEqual(["u1.ics"]);
    expect(await veventLines("u1.ics")).toContain("RRULE:FREQ=MONTHLY;BYDAY=2MO,4MO");
    expect(out).toMatch(/WARNING: .*Outlook and Exchange/);
    const one = await runOk(
      newEvent(
        settings(),
        { ...input, recurrence: { pattern: { kind: "monthly_weekday", nth: 2, weekday: "monday" } } },
        "u2",
        NOW,
      ),
    );
    expect(one).not.toMatch(/WARNING/);
  },
);

itReq(
  "POLICY:single-position-series-compat",
  "writes one single-position series per position with its own uid and first day, and refuses count",
  async () => {
    await runOk(newEvent(settings(), { ...input, compat: "single_position_series" }, "u1", NOW));
    expect((await readdir(dir)).sort()).toEqual(["u1-2.ics", "u1.ics"]);
    const [first, second] = [await veventLines("u1.ics"), await veventLines("u1-2.ics")];
    expect(first).toContain("UID:u1");
    expect(first).toContain("DTSTART;TZID=Europe/Berlin:20261214T100000");
    expect(first).toContain("RRULE:FREQ=MONTHLY;BYDAY=2MO");
    expect(second).toContain("UID:u1-2");
    expect(second).toContain("DTSTART;TZID=Europe/Berlin:20261228T100000");
    expect(second).toContain("DTEND;TZID=Europe/Berlin:20261228T110000");
    expect(second).toContain("RRULE:FREQ=MONTHLY;BYDAY=4MO");
    const refused = await runFail(
      newEvent(
        settings(),
        {
          ...input,
          compat: "single_position_series",
          recurrence: { pattern: input.recurrence!.pattern, ending: { kind: "count", count: 4 } },
        },
        "u3",
        NOW,
      ),
    );
    expect(refused.message).toMatch(/'count'/);
    expect((await readdir(dir)).sort()).toEqual(["u1-2.ics", "u1.ics"]);
  },
);
