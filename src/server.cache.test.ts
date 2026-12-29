import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it, type Mock, vi } from "vitest";
import { disabledCache } from "./cache/index.js";
import type { Cache, RefreshAnswer, RefreshRequest } from "./cache/schema.js";
import { eventsInRange, listEvents, searchEvents } from "./events.js";
import { type CalendarRead, readCalendar } from "./reader.js";
import { createServer } from "./server.js";
import { removeDir, runOk, tempDir, testSettings } from "./testlib.js";

// The server with a cache that only records what it is asked for (the reading itself goes to
// the files through the injected reader).

const textOf = (r: unknown): string =>
  ((r as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("");
const isError = (r: unknown): boolean => (r as { isError?: boolean }).isError === true;

const EVENT = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//test//EN",
  "BEGIN:VEVENT",
  "UID:u1",
  "SUMMARY:Standup",
  "DTSTART;TZID=Europe/Berlin:20261103T090000",
  "DTEND;TZID=Europe/Berlin:20261103T093000",
  "ORGANIZER:mailto:boss@example.com",
  "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.com",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");

interface FakeCache extends Cache {
  readonly reads: Mock<(dir: string) => Effect.Effect<CalendarRead>>;
  readonly changes: Mock<(dir: string) => void>;
  readonly refreshes: Mock<(request: RefreshRequest) => RefreshAnswer>;
  readonly closes: Mock<() => Promise<void>>;
}

const fakeCache = (): FakeCache => {
  const reads = vi.fn((dir: string): Effect.Effect<CalendarRead> => readCalendar(dir));
  const changes = vi.fn<(dir: string) => void>();
  const refreshes = vi.fn<(request: RefreshRequest) => RefreshAnswer>(() => ({
    queued: true,
    text: "Queued: test",
  }));
  const closes = vi.fn(async (): Promise<void> => undefined);
  return {
    reads,
    changes,
    refreshes,
    closes,
    readCalendar: (dir) => reads(dir),
    directoryChanged: (dir) => changes(dir),
    refresh: (request) => refreshes(request),
    close: () => closes(),
  };
};

const NOW = () => new Date("2026-11-02T10:00:00Z");

describe("the server and the cache", () => {
  let dir: string;
  let work: string;
  let home: string;
  let settings: ReturnType<typeof testSettings>;

  beforeAll(async () => {
    dir = await tempDir();
    work = join(dir, "work");
    home = join(dir, "home");
    await mkdir(work);
    await mkdir(home);
    await writeFile(join(work, "u1.ics"), EVENT);
    settings = testSettings({
      defaultCalendar: "work",
      calendars: { work: { path: work, email: "me@example.com" }, home: { path: home } },
    });
  });
  afterAll(() => removeDir(dir));

  const connect = async (
    cache: Cache | undefined,
    s: ReturnType<typeof testSettings> = settings,
  ): Promise<{
    client: Client;
    call: (name: string, args?: Record<string, unknown>) => Promise<{ text: string; error: boolean }>;
  }> => {
    const server = createServer(s, {
      uid: () => "fixed-uid",
      now: NOW,
      ...(cache === undefined ? {} : { cache }),
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "mcp-vdir-test", version: "0.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return {
      client,
      call: async (name, args = {}) => {
        const r = await client.callTool({ name, arguments: args });
        return { text: textOf(r), error: isError(r) };
      },
    };
  };

  it("list_events, events_in_range and search_events read each calendar through the cache", async () => {
    const cache = fakeCache();
    const c = await connect(cache);
    try {
      const listed = await c.call("list_events", { range: "2026-11-03 2026-11-04" });
      expect(listed.error, listed.text).toBe(false);
      expect(listed.text).toMatch(/Standup/);
      expect(cache.reads.mock.calls.map(([d]) => d).sort()).toEqual([home, work]);
      const range = await c.call("events_in_range", {
        start: "2026-11-03",
        end: "2026-11-04",
        calendar: "work",
      });
      expect(range.text).toMatch(/Standup/);
      expect(cache.reads).toHaveBeenLastCalledWith(work);
      const found = await c.call("search_events", {
        query: "standup",
        calendar: "work",
        range: "2026-11-01 2026-11-08",
      });
      expect(found.text).toMatch(/Standup/);
      expect(cache.reads).toHaveBeenLastCalledWith(work);
      expect(cache.changes).not.toHaveBeenCalled();
    } finally {
      await c.client.close();
    }
  });

  it("listEvents, eventsInRange and searchEvents take the calendar reader as a parameter", async () => {
    const reader = vi.fn(
      (d: string): Effect.Effect<CalendarRead> =>
        Effect.succeed({ events: [], problems: [`${d}: from the reader`], warnings: [] }),
    );
    const listed = await runOk(listEvents(settings, { range: "2026-11-03" }, NOW(), reader));
    expect(listed.problems).toEqual([`${home}: from the reader`, `${work}: from the reader`]);
    expect(reader.mock.calls.map(([d]) => d)).toEqual([home, work]);
    const inRange = await runOk(
      eventsInRange(settings, { start: "2026-11-03", end: "2026-11-04" }, NOW(), reader),
    );
    expect(inRange.problems).toHaveLength(2);
    const searched = await runOk(searchEvents(settings, { query: "x" }, NOW(), reader));
    expect(searched.events).toEqual([]);
    expect(reader).toHaveBeenCalledTimes(6);
  });

  it("new_event tells the cache about the calendar the event went to, and only after a success", async () => {
    const cache = fakeCache();
    const c = await connect(cache);
    try {
      const ok = await c.call("new_event", {
        calendar: "home",
        start: "2026-11-04T10:00",
        duration: "1h",
        timezone: "Europe/Berlin",
        summary: "Dentist",
      });
      expect(ok.error, ok.text).toBe(false);
      expect(cache.changes.mock.calls).toEqual([[home]]);
      const again = await c.call("new_event", {
        calendar: "home",
        start: "2026-11-05T10:00",
        duration: "1h",
        summary: "Again",
      });
      expect(again.error).toBe(true); // the injected uid is fixed: the file exists already
      expect(cache.changes).toHaveBeenCalledTimes(1);
      const bad = await c.call("new_event", { calendar: "nope", start: "2026-11-05", summary: "x" });
      expect(bad.error).toBe(true);
      expect(cache.changes).toHaveBeenCalledTimes(1);
    } finally {
      await c.client.close();
    }
  });

  it("new_event without a calendar tells the cache about the default calendar", async () => {
    const cache = fakeCache();
    const c = await connect(cache);
    try {
      const ok = await c.call("new_event", { start: "2026-11-06T10:00", duration: "1h", summary: "Default" });
      expect(ok.error, ok.text).toBe(false);
      expect(cache.changes.mock.calls).toEqual([[work]]);
    } finally {
      await c.client.close();
    }
  });

  it("update_event and respond_to_event tell the cache only after a success, with the calendar's directory", async () => {
    const cache = fakeCache();
    const c = await connect(cache);
    try {
      const updated = await c.call("update_event", { calendar: "work", uid: "u1", summary: "Sync" });
      expect(updated.error, updated.text).toBe(false);
      expect(cache.changes.mock.calls).toEqual([[work]]);
      for (const args of [
        { calendar: "work", uid: "nope", summary: "x" },
        { calendar: "nope", uid: "u1", summary: "x" },
      ])
        expect((await c.call("update_event", args)).error).toBe(true);
      expect(cache.changes).toHaveBeenCalledTimes(1);
      const declined = await c.call("respond_to_event", {
        calendar: "work",
        uid: "u1",
        response: "declined",
      });
      expect(declined.error, declined.text).toBe(false);
      expect(cache.changes.mock.calls).toEqual([[work], [work]]);
      const missing = await c.call("respond_to_event", {
        calendar: "work",
        uid: "nope",
        response: "accepted",
      });
      expect(missing.error).toBe(true);
      expect(cache.changes).toHaveBeenCalledTimes(2);
    } finally {
      await c.client.close();
    }
  });

  it("end_event_series tells the cache only after a success", async () => {
    const cache = fakeCache();
    const series = join(work, "series.ics");
    await writeFile(
      series,
      EVENT.replace("UID:u1", "UID:series")
        .replace("ORGANIZER:mailto:boss@example.com\r\n", "")
        .replace("ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.com\r\n", "")
        .replace("END:VEVENT", "RRULE:FREQ=DAILY\r\nEND:VEVENT"),
    );
    const c = await connect(cache);
    try {
      const refused = await c.call("end_event_series", {
        calendar: "work",
        uid: "u1",
        last_date: "2026-11-19",
      });
      expect(refused.error).toBe(true); // u1 does not repeat
      expect(cache.changes).not.toHaveBeenCalled();
      const ended = await c.call("end_event_series", {
        calendar: "work",
        uid: "series",
        last_date: "2026-11-19",
      });
      expect(ended.error, ended.text).toBe(false);
      expect(cache.changes.mock.calls).toEqual([[work]]);
    } finally {
      await c.client.close();
    }
  });

  it("refresh_cache answers with the cache's answer and hands it the validated request", async () => {
    const cache = fakeCache();
    cache.refreshes.mockReturnValue({ queued: true, text: "Queued: from the cache" });
    const c = await connect(cache);
    try {
      expect(await c.call("refresh_cache", {})).toEqual({ text: "Queued: from the cache", error: false });
      expect(cache.refreshes).toHaveBeenCalledExactlyOnceWith({ kind: "all" });
      const one = await c.call("refresh_cache", { calendar: " work " });
      expect(one.error).toBe(false);
      expect(cache.refreshes).toHaveBeenLastCalledWith({ kind: "calendar", name: "work", vdir: work });
      const files = await c.call("refresh_cache", { calendar: "work", files: ["b.ics", "a.ics", "b.ics"] });
      expect(files.error).toBe(false);
      expect(cache.refreshes).toHaveBeenLastCalledWith({
        kind: "files",
        name: "work",
        vdir: work,
        names: ["a.ics", "b.ics"],
      });
    } finally {
      await c.client.close();
    }
  });

  it("refresh_cache says when the cache belongs to a newer version", async () => {
    const cache = fakeCache();
    cache.refreshes.mockReturnValue({ queued: false, reason: "newer" });
    const c = await connect(cache);
    try {
      const r = await c.call("refresh_cache", {});
      expect(r.error).toBe(true);
      expect(r.text).toMatch(/newer version of mcp-vdir/);
      expect(r.text).toMatch(/nothing was queued/);
      expect(r.text).toMatch(/Events are read from the calendar files directly/);
    } finally {
      await c.client.close();
    }
  });

  it("refresh_cache says when the cache cannot be used right now", async () => {
    const cache = fakeCache();
    cache.refreshes.mockReturnValue({ queued: false, reason: "unavailable" });
    const c = await connect(cache);
    try {
      const r = await c.call("refresh_cache", {});
      expect(r.error).toBe(true);
      expect(r.text).toMatch(/cannot be used right now/);
      expect(r.text).toMatch(/nothing was queued/);
      expect(r.text).toMatch(/Events are read from the calendar files directly/);
    } finally {
      await c.client.close();
    }
  });

  it("refresh_cache says when the cache is disabled, and the tools still read the files", async () => {
    const c = await connect(disabledCache(settings));
    try {
      const r = await c.call("refresh_cache", {});
      expect(r.error).toBe(true);
      expect(r.text).toMatch(/not used on this machine/);
      expect(r.text).toMatch(/nothing was queued/);
      const listed = await c.call("list_events", { range: "2026-11-03 2026-11-04", calendar: "work" });
      expect(listed.text).toMatch(/Standup/);
    } finally {
      await c.client.close();
    }
  });

  it("refresh_cache reports invalid parameters as error results, before the cache sees anything", async () => {
    const cache = fakeCache();
    const c = await connect(cache);
    try {
      const cases: Record<string, unknown>[] = [
        { files: ["a.ics"] },
        { calendar: "nope" },
        { calendar: "work", files: [] },
        { calendar: "work", files: ["a/b.ics"] },
        { calendar: "work", files: [".hidden.ics"] },
        { calendar: "work", files: ["a@b.ics"] },
      ];
      for (const args of cases) {
        const r = await c.call("refresh_cache", args);
        expect(r.error, JSON.stringify(args)).toBe(true);
        expect(r.text).toMatch(/^InvalidInput:/);
      }
      // what the schema of the tool refuses never reaches the handler
      for (const args of [
        { calendar: "work", files: Array.from({ length: 1001 }, (_, i) => `f${i}.ics`) },
        { calendar: "w".repeat(300) },
        { calendar: "work", files: [`${"x".repeat(202)}.ics`] },
      ])
        await c.client.callTool({ name: "refresh_cache", arguments: args }).then((r: unknown) => {
          expect(isError(r)).toBe(true);
          expect(textOf(r)).toMatch(/validation/);
        });
      expect(cache.refreshes).not.toHaveBeenCalled();
    } finally {
      await c.client.close();
    }
  });

  it("refresh_cache is described as changing no calendar file and working in the background", async () => {
    const c = await connect(fakeCache());
    try {
      const { tools } = await c.client.listTools();
      const tool = tools.find((t) => t.name === "refresh_cache");
      expect(tool?.description).toMatch(/never a calendar file is changed, so nothing needs confirmation/);
      expect(tool?.description).toMatch(/runs in the background/);
      expect(tool?.description).not.toMatch(/WRITE OPERATION/);
      expect(tool?.description).not.toMatch(/cannot be undone/);
    } finally {
      await c.client.close();
    }
  });

  it("the write tools keep their warnings", async () => {
    const c = await connect(fakeCache());
    try {
      const { tools } = await c.client.listTools();
      for (const name of ["new_event", "update_event", "end_event_series", "respond_to_event"]) {
        const d = tools.find((t) => t.name === name)?.description ?? "";
        expect(d).toMatch(/WRITE OPERATION/);
        expect(d).toMatch(/Ask the user for confirmation/);
      }
    } finally {
      await c.client.close();
    }
  });

  it("a server without a cache reads the files directly", async () => {
    const c = await connect(undefined, testSettings({ calendars: { work: { path: work } } }));
    try {
      const listed = await c.call("list_events", { range: "2026-11-03 2026-11-04" });
      expect(listed.text).toMatch(/Standup/);
      const r = await c.call("refresh_cache", {});
      expect(r.error).toBe(true);
    } finally {
      await c.client.close();
    }
  });
});
