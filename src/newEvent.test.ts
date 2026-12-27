import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CalendarConfig } from "./config.js";
import { InvalidInput } from "./errors.js";
import { type NewEventInput, newEvent, timestamp, titleWarning } from "./newEvent.js";
import type { Recurrence } from "./recurrence.js";
import type { Settings } from "./settings.js";
import { removeDir, runFail, runOk, tempDir, testSettings, unfold } from "./testlib.js";

const NOW = new Date("2026-11-02T10:00:00.123Z");
const UID = "fixed-uid";
const FILE = `${UID}.ics`;

describe("timestamp", () => {
  it("formats an ICS DTSTAMP", () => {
    expect(timestamp(NOW)).toBe("20261102T100000Z");
  });
});

describe("titleWarning", () => {
  it("warns about a slash in the title only", () => {
    expect(titleWarning("Plan A/B")).toMatch(/CalDAV.*synchronization/);
    expect(titleWarning("Lunch")).toBeUndefined();
  });
});

describe("newEvent", () => {
  let dir: string;
  let other: string;

  beforeEach(async () => {
    dir = await tempDir();
    other = await tempDir();
  });
  afterEach(async () => {
    await removeDir(dir);
    await removeDir(other);
  });

  /** calendars `work` (in `dir`) and `home` (in `other`), each with the given extra settings */
  const settings = (
    work: Partial<CalendarConfig> = {},
    over: Partial<Settings> = {},
    home: Partial<CalendarConfig> = {},
  ): Settings =>
    testSettings({
      calendars: { work: { path: dir, ...work }, home: { path: other, ...home } },
      ...over,
    });

  const files = (d: string = dir): Promise<string[]> => readdir(d);
  const written = async (d: string = dir): Promise<string> => unfold(await readFile(join(d, FILE), "utf8"));
  const triggers = async (d: string = dir): Promise<string[]> =>
    (await written(d)).split("\r\n").filter((l) => l.startsWith("TRIGGER"));

  const plain: NewEventInput = {
    calendar: "work",
    start: "2030-01-15T12:00",
    end: "2030-01-15T13:00",
    summary: "Lunch",
  };
  const series: NewEventInput = {
    calendar: "work",
    start: "2030-01-16T09:00",
    end: "2030-01-16T09:30",
    summary: "Standup",
    recurrence: { pattern: { kind: "daily" } },
  };

  describe("the file", () => {
    it("writes <uid>.ics into the vdir of the calendar and names the uid", async () => {
      const out = await runOk(newEvent(settings(), plain, UID, NOW));
      expect(out).toBe("Created event 'Lunch' (uid fixed-uid) in calendar 'work'.");
      expect(await files()).toEqual([FILE]);
      expect(await files(other)).toEqual([]);
    });

    it("writes a timed event in the host zone with its VTIMEZONE, as a complete calendar", async () => {
      await runOk(newEvent(settings(), plain, UID, NOW));
      const ics = await written();
      expect(ics).toMatch(
        /^BEGIN:VCALENDAR\r\nVERSION:2\.0\r\nPRODID:-\/\/mcp-khal\/\/EN\r\nBEGIN:VTIMEZONE\r\nTZID:Europe\/Berlin\r\n/,
      );
      expect(ics).toMatch(/\r\nUID:fixed-uid\r\n/);
      expect(ics).toMatch(/\r\nDTSTAMP:20261102T100000Z\r\n/);
      expect(ics).toMatch(/\r\nDTSTART;TZID=Europe\/Berlin:20300115T120000\r\n/);
      expect(ics).toMatch(/\r\nDTEND;TZID=Europe\/Berlin:20300115T130000\r\n/);
      expect(ics).toMatch(/\r\nSUMMARY:Lunch\r\n/);
      expect(ics.endsWith("END:VEVENT\r\nEND:VCALENDAR\r\n")).toBe(true);
      expect(ics.slice(ics.indexOf("BEGIN:VEVENT"))).not.toMatch(/RRULE:|ORGANIZER|ATTENDEE|VALARM/);
    });

    it("uses the zone of the call, else the host zone of the settings", async () => {
      await runOk(newEvent(settings(), { ...plain, zone: "America/New_York" }, UID, NOW));
      expect(await written()).toMatch(/DTSTART;TZID=America\/New_York:20300115T120000/);
    });

    it("writes UTC events with Z and without a VTIMEZONE", async () => {
      await runOk(newEvent(settings({}, { timezone: "UTC" }), plain, UID, NOW));
      const ics = await written();
      expect(ics).toMatch(/DTSTART:20300115T120000Z/);
      expect(ics).toMatch(/DTEND:20300115T130000Z/);
      expect(ics).not.toMatch(/VTIMEZONE/);
    });

    it("takes a duration, and defaults to one hour", async () => {
      await runOk(newEvent(settings(), { ...plain, end: undefined, duration: "90m" }, UID, NOW));
      expect(await written()).toMatch(/DTEND;TZID=Europe\/Berlin:20300115T133000/);
      const file2 = await tempDir();
      try {
        await runOk(
          newEvent(
            settings({}, {}, { path: file2 }),
            { ...plain, calendar: "home", end: undefined },
            UID,
            NOW,
          ),
        );
        expect(await written(file2)).toMatch(/DTEND;TZID=Europe\/Berlin:20300115T130000/);
      } finally {
        await removeDir(file2);
      }
    });

    it("writes all-day events as dates, the end day inclusive in the input", async () => {
      await runOk(newEvent(settings(), { ...plain, start: "2030-01-15", end: "2030-01-16" }, UID, NOW));
      const ics = await written();
      expect(ics).toMatch(/DTSTART;VALUE=DATE:20300115/);
      expect(ics).toMatch(/DTEND;VALUE=DATE:20300117/);
      expect(ics).not.toMatch(/VTIMEZONE/);
    });

    it("writes location and description escaped", async () => {
      await runOk(newEvent(settings(), { ...plain, location: "Room 1, A", description: "a;b" }, UID, NOW));
      const ics = await written();
      expect(ics).toMatch(/LOCATION:Room 1\\, A/);
      expect(ics).toMatch(/DESCRIPTION:a\\;b/);
    });

    it("writes a recurring series with RRULE", async () => {
      await runOk(
        newEvent(
          settings(),
          {
            ...series,
            start: "2026-11-04T10:00",
            end: "2026-11-04T11:00",
            recurrence: { pattern: { kind: "weekly", weekdays: ["wednesday"] } },
          },
          UID,
          NOW,
        ),
      );
      const ics = await written();
      expect(ics).toMatch(/\r\nRRULE:FREQ=WEEKLY;BYDAY=WE\r\n/);
      expect(ics).not.toMatch(/ORGANIZER|ATTENDEE/);
    });

    it("does not overwrite an existing file", async () => {
      await runOk(newEvent(settings(), plain, UID, NOW));
      const e = await runFail(newEvent(settings(), { ...plain, summary: "Other" }, UID, NOW));
      expect(e._tag).toBe("IoError");
      expect(await written()).toMatch(/SUMMARY:Lunch/);
      expect(await files()).toEqual([FILE]);
    });

    it("refuses a uid that another file of the calendar already holds, and writes nothing", async () => {
      const held = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//x//EN",
        "BEGIN:VEVENT",
        `UID:${UID}`,
        "DTSTAMP:20260101T000000Z",
        "DTSTART;VALUE=DATE:20260101",
        "SUMMARY:Imported",
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ].join("\r\n");
      await writeFile(join(dir, "imported.ics"), held);
      const e = await runFail(newEvent(settings(), plain, UID, NOW));
      expect(e).toBeInstanceOf(InvalidInput);
      expect(e.message).toMatch(/already used by another event/);
      expect(await files()).toEqual(["imported.ics"]);
      expect(await readFile(join(dir, "imported.ics"), "utf8")).toBe(held);
    });

    it("ignores unrelated and unreadable files when it checks the uid", async () => {
      await writeFile(join(dir, "notes.txt"), "UID:fixed-uid");
      await mkdir(join(dir, "folder.ics"));
      await runOk(newEvent(settings(), plain, UID, NOW));
      expect((await files()).sort()).toEqual(["folder.ics", FILE, "notes.txt"].sort());
    });

    it("fails when the vdir does not exist", async () => {
      const e = await runFail(
        newEvent(testSettings({ calendars: { work: { path: join(dir, "nope") } } }), plain, UID, NOW),
      );
      expect(e._tag).toBe("IoError");
    });

    it("refuses a uid that is not a safe file name", async () => {
      const e = await runFail(newEvent(settings(), plain, "../evil", NOW));
      expect(e).toBeInstanceOf(InvalidInput);
      expect(e.message).toMatch(/not a safe file name/);
      expect(await files()).toEqual([]);
    });
  });

  describe("invalid input writes nothing", () => {
    const fails = async (input: NewEventInput, s: Settings = settings()): Promise<string> => {
      const e = await runFail(newEvent(s, input, UID, NOW));
      expect(e).toBeInstanceOf(InvalidInput);
      expect(await files()).toEqual([]);
      return e.message;
    };

    it("rejects an organizer without attendees", async () => {
      expect(await fails({ ...plain, organizer: "me@x.com" })).toMatch(/only valid together with attendees/);
    });

    it("rejects bad times, zones and durations", async () => {
      await fails({ ...plain, start: "tomorrow 10:00" });
      await fails({ ...plain, end: "2030-01-15T11:00" });
      await fails({ ...plain, zone: "Mars/Olympus" });
      await fails({ ...plain, end: undefined, duration: "soon" });
      await fails({ ...plain, duration: "1h" });
    });

    it("rejects an empty title and an unknown alarm", async () => {
      await fails({ ...plain, summary: "  " });
      await fails({ ...plain, alarm: "soon" });
    });

    it("gives no warning when the event could not be created", async () => {
      expect(await fails({ ...plain, summary: "a/b", start: "x" })).not.toMatch(/WARNING/);
    });

    it("rejects a calendar without a path or with a bad name", async () => {
      expect(await fails({ ...plain, calendar: "unknown" })).toMatch(/is not configured/);
      await fails({ ...plain, calendar: "a\u0001b" });
    });
  });

  describe("title warning", () => {
    it("appends the warning to the success text of a plain event and an invite", async () => {
      const s = settings({ email: "me@work.com" });
      const out = await runOk(newEvent(s, { ...plain, summary: "A/B" }, UID, NOW));
      expect(out).toMatch(/^Created event 'A\/B'.*\n\s*WARNING: .*CalDAV/);
      await removeDir(dir);
      dir = await tempDir();
      const invite = await runOk(
        newEvent(
          settings({ email: "me@work.com" }),
          { ...plain, summary: "A/B", attendees: ["you@x.org"] },
          UID,
          NOW,
        ),
      );
      expect(invite).toMatch(/WARNING: .*CalDAV/);
    });

    it("adds nothing for a title without a slash, and the slash in other fields is fine", async () => {
      const out = await runOk(
        newEvent(settings(), { ...plain, location: "a/b", description: "c/d" }, UID, NOW),
      );
      expect(out).not.toMatch(/WARNING/);
    });
  });

  describe("reminders", () => {
    /** `alarms` is calendar name -> that calendar's own reminder */
    const withAlarm = (alarm?: string, over: Partial<Settings> = {}) =>
      settings(alarm === undefined ? {} : { alarm }, over);

    it("adds no reminder when the calendar has none configured", async () => {
      await runOk(newEvent(withAlarm(), plain, UID, NOW));
      expect(await triggers()).toEqual([]);
    });

    it("writes the calendar's reminder as a VALARM with action, description and trigger", async () => {
      await runOk(newEvent(withAlarm("45m"), plain, UID, NOW));
      const ics = await written();
      expect(ics).toMatch(
        /BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Reminder\r\nTRIGGER:-PT45M\r\nEND:VALARM/,
      );
    });

    it("writes days as -P<n>D and hours as -PT<n>H, for series and invites too", async () => {
      await runOk(newEvent(withAlarm("2d"), series, UID, NOW));
      expect(await triggers()).toEqual(["TRIGGER:-P2D"]);
      await removeDir(dir);
      dir = await tempDir();
      await runOk(
        newEvent(
          withAlarm("3h", { calendars: { work: { path: dir, alarm: "3h", email: "me@work.com" } } }),
          { ...plain, attendees: ["you@x.com"] },
          UID,
          NOW,
        ),
      );
      expect(await triggers()).toEqual(["TRIGGER:-PT3H"]);
    });

    it("writes no VALARM for 'none', configured or explicit", async () => {
      await runOk(newEvent(withAlarm("none"), plain, UID, NOW));
      expect(await triggers()).toEqual([]);
      await removeDir(dir);
      dir = await tempDir();
      await runOk(newEvent(withAlarm("15m"), { ...plain, alarm: "none" }, UID, NOW));
      expect(await triggers()).toEqual([]);
    });

    it("lets an explicit alarm override the configuration", async () => {
      await runOk(newEvent(withAlarm("1d"), { ...plain, alarm: "5m" }, UID, NOW));
      expect(await triggers()).toEqual(["TRIGGER:-PT5M"]);
    });

    it("applies the reminder of the calendar the event goes to, and of the default calendar", async () => {
      const s = settings({ alarm: "1d" }, { defaultCalendar: "home" }, { alarm: "90m" });
      await runOk(newEvent(s, { ...plain, calendar: undefined }, UID, NOW));
      expect(await triggers(other)).toEqual(["TRIGGER:-PT90M"]);
      await runOk(newEvent(s, plain, UID, NOW));
      expect(await triggers()).toEqual(["TRIGGER:-P1D"]);
    });
  });

  describe("calendar choice", () => {
    it("files the event in the default calendar when the call names none", async () => {
      await runOk(
        newEvent(settings({}, { defaultCalendar: "home" }), { ...plain, calendar: undefined }, UID, NOW),
      );
      expect(await files(other)).toEqual([FILE]);
      expect(await files()).toEqual([]);
    });

    it("lets the calendar of the call win over the default calendar", async () => {
      await runOk(
        newEvent(settings({}, { defaultCalendar: "work" }), { ...plain, calendar: " home " }, UID, NOW),
      );
      expect(await files(other)).toEqual([FILE]);
    });

    it("refuses to create an event when there is no calendar at all", async () => {
      for (const input of [
        { ...plain, calendar: undefined },
        { ...series, calendar: undefined },
      ]) {
        const e = await runFail(newEvent(settings(), input, UID, NOW));
        expect(e).toBeInstanceOf(InvalidInput);
        expect(e.message).toMatch(/no calendar given and no default calendar is configured/);
      }
      expect(await files()).toEqual([]);
    });

    it("does not replace a blank calendar of the call by the default calendar", async () => {
      const e = await runFail(
        newEvent(settings({}, { defaultCalendar: "work" }), { ...plain, calendar: "   " }, UID, NOW),
      );
      expect(e).toBeInstanceOf(InvalidInput);
      expect(await files()).toEqual([]);
    });
  });

  describe("invites", () => {
    const invite: NewEventInput = {
      ...plain,
      start: "2026-11-04T10:00",
      end: "2026-11-04T11:00",
      summary: "Review",
      attendees: ["you@x.com"],
    };

    it("takes the organizer from the calendar's address", async () => {
      await runOk(newEvent(settings({ email: "me@work.com" }), invite, UID, NOW));
      const ics = await written();
      expect(ics).toMatch(/ORGANIZER:mailto:me@work\.com\r\n/);
      expect(ics).toMatch(/ATTENDEE;[^\r]*:mailto:you@x\.com\r\n/);
      expect(ics.slice(ics.indexOf("BEGIN:VEVENT"))).not.toMatch(/RRULE/);
    });

    it("an explicit organizer wins over the mapping", async () => {
      await runOk(
        newEvent(settings({ email: "me@work.com" }), { ...invite, organizer: "alias@work.com" }, UID, NOW),
      );
      expect(await written()).toMatch(/ORGANIZER:mailto:alias@work\.com/);
    });

    it("uses the address of the default calendar", async () => {
      await runOk(
        newEvent(
          settings({}, { defaultCalendar: "home" }, { email: "me@home.org" }),
          { ...invite, calendar: undefined },
          UID,
          NOW,
        ),
      );
      expect(await written(other)).toMatch(/ORGANIZER:mailto:me@home\.org/);
    });

    it("fails when no organizer can be determined", async () => {
      const e = await runFail(newEvent(settings(), invite, UID, NOW));
      expect(e).toBeInstanceOf(InvalidInput);
      expect(e.message).toMatch(/no address known for calendar 'work'/);
      expect(await files()).toEqual([]);
    });
  });
  describe("several weekday positions in one rule", () => {
    // 2030-01-14 is the 2nd Monday of January 2030, 2030-01-28 the 4th
    const positions: NewEventInput = {
      calendar: "work",
      start: "2030-01-14T10:00",
      end: "2030-01-14T11:30",
      zone: "Europe/Berlin",
      summary: "Planning",
      recurrence: { pattern: { kind: "monthly_weekdays", nths: [2, 4], weekday: "monday" } },
    };
    /** UID, DTSTART and RRULE of the VEVENT (the VTIMEZONE has a DTSTART of its own) */
    const rrule = async (name: string): Promise<string[]> => {
      const lines = unfold(await readFile(join(dir, name), "utf8")).split("\r\n");
      return lines
        .slice(lines.indexOf("BEGIN:VEVENT"))
        .filter((l) => l.startsWith("RRULE") || l.startsWith("DTSTART") || l.startsWith("UID"));
    };

    it("writes one RRULE and warns that Outlook and Exchange may not support it", async () => {
      const out = await runOk(newEvent(settings(), positions, UID, NOW));
      expect(await rrule(FILE)).toEqual([
        "UID:fixed-uid",
        "DTSTART;TZID=Europe/Berlin:20300114T100000",
        "RRULE:FREQ=MONTHLY;BYDAY=2MO,4MO",
      ]);
      expect(out).toMatch(/uid fixed-uid\) in calendar 'work'/);
      expect(out).toMatch(/WARNING: .*Outlook and Exchange.*single_position_series/);
      expect(await files()).toEqual([FILE]);
    });

    it("has no warning for a single position or other patterns", async () => {
      for (const pattern of [
        { kind: "monthly_weekdays", nths: [2], weekday: "monday" },
        { kind: "monthly_weekday", nth: 2, weekday: "monday" },
      ] satisfies Recurrence[])
        expect(
          await runOk(
            newEvent(settings(), { ...positions, recurrence: { pattern } }, `${UID}-${pattern.kind}`, NOW),
          ),
        ).not.toMatch(/WARNING/);
    });

    it("with compat writes one standard series per position and names every uid", async () => {
      const out = await runOk(
        newEvent(settings(), { ...positions, compat: "single_position_series" }, UID, NOW),
      );
      expect(out).toBe(
        "Created event 'Planning' as 2 series, one per weekday position (uids fixed-uid, fixed-uid-2), in calendar 'work'.",
      );
      expect((await files()).sort()).toEqual(["fixed-uid-2.ics", FILE]);
      expect(await rrule(FILE)).toEqual([
        "UID:fixed-uid",
        "DTSTART;TZID=Europe/Berlin:20300114T100000",
        "RRULE:FREQ=MONTHLY;BYDAY=2MO",
      ]);
      expect(await rrule("fixed-uid-2.ics")).toEqual([
        "UID:fixed-uid-2",
        "DTSTART;TZID=Europe/Berlin:20300128T100000",
        "RRULE:FREQ=MONTHLY;BYDAY=4MO",
      ]);
      expect(await readFile(join(dir, "fixed-uid-2.ics"), "utf8")).toMatch(
        /DTEND;TZID=Europe\/Berlin:20300128T113000/,
      );
    });

    it("with compat gives every series the reminder and the invitation", async () => {
      await runOk(
        newEvent(
          settings({ email: "me@work.com", alarm: "15m" }),
          { ...positions, compat: "single_position_series", attendees: ["you@x.com"] },
          UID,
          NOW,
        ),
      );
      for (const name of [FILE, "fixed-uid-2.ics"]) {
        const ics = unfold(await readFile(join(dir, name), "utf8"));
        expect(ics).toMatch(/TRIGGER:-PT15M/);
        expect(ics).toMatch(/ATTENDEE;[^\r]*:mailto:you@x\.com/);
      }
    });

    it("with compat is a no-op for one position and for other patterns", async () => {
      const out = await runOk(
        newEvent(
          settings(),
          {
            ...positions,
            recurrence: { pattern: { kind: "daily" } },
            start: "2030-01-14T10:00",
            compat: "single_position_series",
          },
          UID,
          NOW,
        ),
      );
      expect(out).toBe("Created event 'Planning' (uid fixed-uid) in calendar 'work'.");
      expect(await files()).toEqual([FILE]);
    });

    it("with compat refuses count, and a start that is none of the positions, and writes nothing", async () => {
      const count = await runFail(
        newEvent(
          settings(),
          {
            ...positions,
            compat: "single_position_series",
            recurrence: { ...positions.recurrence!, ending: { kind: "count", count: 4 } },
          },
          UID,
          NOW,
        ),
      );
      expect(count.message).toMatch(/'count'/);
      const off = await runFail(
        newEvent(
          settings(),
          { ...positions, start: "2030-01-21T10:00", end: undefined, compat: "single_position_series" },
          UID,
          NOW,
        ),
      );
      expect(off.message).toMatch(/does not satisfy the recurrence rule/);
      expect(await files()).toEqual([]);
    });

    it("writes nothing when the uid of a later series is taken by another event", async () => {
      await writeFile(
        join(dir, "other.ics"),
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:fixed-uid-2\r\nDTSTAMP:20300101T000000Z\r\nDTSTART:20300101T100000Z\r\nSUMMARY:x\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
      );
      const e = await runFail(
        newEvent(settings(), { ...positions, compat: "single_position_series" }, UID, NOW),
      );
      expect(e.message).toMatch(/uid fixed-uid-2 is already used/);
      expect(await files()).toEqual(["other.ics"]);
    });

    it("names the uids already written when a later file cannot be created", async () => {
      // an unparsable file of the very name of the second series: not a uid holder, but it blocks the create
      await writeFile(join(dir, "fixed-uid-2.ics"), "not an event");
      const e = await runFail(
        newEvent(settings(), { ...positions, compat: "single_position_series" }, UID, NOW),
      );
      expect(e.message).toMatch(/already created before the failure: uid fixed-uid;/);
      expect(await files()).toContain(FILE);
    });

    it("writes nothing when the file name of a later series would not be safe", async () => {
      // 197 characters make a valid file name for the first series, `-2` makes it too long for the second
      const long = "a".repeat(197);
      const e = await runFail(
        newEvent(settings(), { ...positions, compat: "single_position_series" }, long, NOW),
      );
      expect(e.message).toMatch(/is not a safe file name/);
      expect(await files()).toEqual([]);
    });
  });
});
