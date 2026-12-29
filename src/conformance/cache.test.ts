import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { refreshWith } from "../cache/index.js";
import { createCacheReader, decide, listStamps, type RowsAnswer, rowsToRead } from "../cache/read.js";
import { MAX_REFRESH_FILES, parseRefresh } from "../cache/refresh.js";
import { rowOf } from "../cache/rows.js";
import type { Scheduler, SchedulerStatus, TaskInput } from "../cache/scheduler.js";
import {
  type Cache,
  type CalendarRead,
  type RefreshAnswer,
  type StoredRow,
  vdirKey,
} from "../cache/schema.js";
import { preflight } from "../preflight.js";
import { readCalendar } from "../reader.js";
import { createServer } from "../server.js";
import { failure, itReq, runOk, type Sandbox, sandbox, unwrap } from "../testlib.js";
import { readIcsFile } from "../vdir.js";

// The rules of the event cache. Every test uses the real functions of src/cache, the real reader
// and the real server on temporary directories; only what would need a database or a worker
// thread (the store of the rows, the queue) is replaced by a fake.

const ics = (uid: string, summary: string, extra: readonly string[] = [], prodid = true): string =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    ...(prodid ? ["PRODID:-//test//EN"] : []),
    "BEGIN:VEVENT",
    `UID:${uid}`,
    "DTSTAMP:20261101T000000Z",
    "DTSTART;TZID=Europe/Berlin:20261103T100000",
    "DTEND;TZID=Europe/Berlin:20261103T110000",
    `SUMMARY:${summary}`,
    ...extra,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

/**
 * The rows the cache's own builders (`rowOf`) make of the files of `dir` right now.
 */
const rowsOf = async (dir: string): Promise<StoredRow[]> => {
  const listed = await listStamps(dir);
  if (!listed.ok) throw new Error("the calendar cannot be listed");
  const rows = await Promise.all(
    listed.listing.names.map(async (name): Promise<StoredRow | undefined> => {
      const read = await readIcsFile(`${dir}/${name}`);
      return read.kind === "ignored" ? undefined : rowOf(name, listed.listing.stamps.get(name) ?? "", read);
    }),
  );
  return rows.filter((row): row is StoredRow => row !== undefined);
};

const direct = (dir: string): Promise<CalendarRead> => Effect.runPromise(readCalendar(dir));

/** Reads `dir` through rows that a fake store always answers; returns the result and the queue. */
const through = async (rows: RowsAnswer, dir: string): Promise<{ read: CalendarRead; indexed: string[] }> => {
  const changed = vi.fn<(dir: string) => void>();
  const reader = createCacheReader({ source: { read: () => rows, close: () => undefined }, changed });
  const read = await Effect.runPromise(reader.readCalendar(dir));
  return { read, indexed: changed.mock.calls.map(([d]) => d) };
};

const textOf = (r: unknown): string =>
  ((r as { content: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("");

/** The server with the given cache, connected to an in-memory client; `call` returns text and error flag. */
const connect = async (settings: Awaited<ReturnType<Sandbox["settings"]>>, cache: Cache | undefined) => {
  const server = createServer(settings, {
    uid: () => "u2",
    now: () => new Date("2026-11-02T10:00:00Z"),
    ...(cache === undefined ? {} : { cache }),
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-vdir-test", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; error: boolean }> => {
    const r = await client.callTool({ name, arguments: args });
    return { text: textOf(r), error: (r as { isError?: boolean }).isError === true };
  };
  return { call, close: () => client.close() };
};

describe("the calendar files are the source of truth", () => {
  let box: Sandbox;
  let dir: string;

  beforeEach(async () => {
    box = await sandbox();
    dir = await box.vdir("work");
  });
  afterEach(() => box.cleanup());

  itReq(
    "POLICY:cache-derived-fallback",
    "a calendar is served from the cache only when it was indexed as a whole and every file is unchanged; otherwise the files are read directly with the same result",
    async () => {
      const put = (name: string, content: string): Promise<void> => writeFile(`${dir}/${name}`, content);
      await put("b.ics", ics("u2", "Second", ["LOCATION:Room 5"]));
      await put("a.ics", ics("u1", "First", [], false));
      await put("dup.ics", ics("u1", "Clone"));
      await put("broken.ics", "this is not a calendar");
      const expected = await direct(dir);
      expect(expected.events.map((e) => e.uid).sort()).toEqual(["u1", "u2"]);
      expect(expected.problems.length).toBeGreaterThan(0);
      expect(expected.warnings.length).toBeGreaterThan(0);
      const rows = await rowsOf(dir);
      const now = await listStamps(dir);

      // indexed as a whole, every file in the state its row was made from: the rows stand in for
      // the files, and the result is the direct reader's, field by field
      const complete: RowsAnswer = { complete: true, rows };
      expect(decide(complete, now)).toBe("cache");
      expect(rowsToRead(dir, rows)).toEqual(expected);
      expect(await through(complete, dir)).toEqual({ read: expected, indexed: [] });

      // the files changed in any way since: read the files, index the directory
      expect(
        decide(
          { complete: true, rows: rows.map((r) => (r.name === "a.ics" ? { ...r, stamp: "old" } : r)) },
          now,
        ),
      ).toBe("fallback");
      expect(decide({ complete: false, rows }, now)).toBe("fallback");
      expect(decide({ unavailable: true, reason: "newer" }, now)).toBe("fallback");
      expect(decide({ unavailable: true, reason: "busy" }, now)).toBe("fallback");
      expect(await through({ complete: false, rows }, dir)).toEqual({ read: expected, indexed: [dir] });
      expect(await through({ unavailable: true, reason: "newer" }, dir)).toEqual({
        read: expected,
        indexed: [dir],
      });
      expect(await through({ unavailable: true, reason: "busy" }, dir)).toEqual({
        read: expected,
        indexed: [dir],
      });

      // a file changed by another program: the new content is what is shown, not the row
      await put("a.ics", ics("u1", "First, changed", [], false));
      const changed = await direct(dir);
      expect(changed.events.find((e) => e.uid === "u1")?.lines.join("\n")).toContain(
        "SUMMARY:First, changed",
      );
      expect(decide(complete, await listStamps(dir))).toBe("fallback");
      expect(await through(complete, dir)).toEqual({ read: changed, indexed: [dir] });

      // a file added, then removed, by another program
      await put("new.ics", ics("u3", "New"));
      const added = await direct(dir);
      expect(added.events.map((e) => e.uid).sort()).toEqual(["u1", "u2", "u3"]);
      expect(decide(complete, await listStamps(dir))).toBe("fallback");
      expect(await through(complete, dir)).toEqual({ read: added, indexed: [dir] });
      await rm(`${dir}/b.ics`);
      await rm(`${dir}/new.ics`);
      const removed = await direct(dir);
      expect(removed.events.map((e) => e.uid)).toEqual(["u1"]);
      expect(decide(complete, await listStamps(dir))).toBe("fallback");
      expect(await through(complete, dir)).toEqual({ read: removed, indexed: [dir] });
    },
  );

  itReq(
    "POLICY:cache-hidden-events-not-stored",
    "a file whose event is not PUBLIC is kept as uid and file state only and never stands in for the file",
    async () => {
      await writeFile(
        `${dir}/secret.ics`,
        ics("s1", "Secret title", ["CLASS:PRIVATE", "LOCATION:Secret room"]),
      );
      await writeFile(`${dir}/open.ics`, ics("o1", "Open"));
      const rows = await rowsOf(dir);

      // the row of the hidden file: its name, its uid and the state of the file, nothing else
      const secret: StoredRow = rows.find((r) => r.name === "secret.ics") ?? {
        name: "",
        stamp: "",
        row: { kind: "hidden", name: "", uid: "" },
      };
      expect(secret?.row).toEqual({ kind: "hidden", name: "secret.ics", uid: "s1" });
      expect(Object.keys(secret ?? {}).sort()).toEqual(["name", "row", "stamp"]);
      const state = await readIcsFile(`${dir}/secret.ics`);
      expect(secret?.stamp).toBe(state.kind === "ok" ? state.stamp : "unreadable");
      expect(JSON.stringify(rows)).not.toMatch(/Secret|PRIVATE|room/);

      // a hidden row yields no event, no problem and no warning, whatever lines are attached to it
      expect(
        rowsToRead(dir, [{ ...secret, lines: ["SUMMARY:Secret title", "LOCATION:Secret room"] }]),
      ).toEqual({
        events: [],
        problems: [],
        warnings: [],
      });

      // a calendar with a hidden file is never served from the rows: it is read from its files,
      // with the direct reader's result
      expect(decide({ complete: true, rows }, await listStamps(dir))).toBe("direct");
      const expected = await direct(dir);
      expect(expected.events.map((e) => e.uid).sort()).toEqual(["o1", "s1"]);
      expect(await through({ complete: true, rows }, dir)).toEqual({ read: expected, indexed: [] });
    },
  );
});

/** A queue that only records what it is given, or one that stopped with a reason. */
const fakeQueue = (
  state: SchedulerStatus = { running: true, queued: 0, active: 0 },
): Scheduler & { tasks: TaskInput[] } => {
  const tasks: TaskInput[] = [];
  return {
    tasks,
    enqueue: (t) => {
      if (!state.running) return "ignored";
      tasks.push(t);
      return "new";
    },
    status: () => state,
    onResult: undefined,
    ready: Promise.resolve(true),
    close: async () => undefined,
  };
};

describe("refresh_cache", () => {
  let box: Sandbox;
  let work: string;
  let settings: Awaited<ReturnType<Sandbox["settings"]>>;

  beforeEach(async () => {
    box = await sandbox();
    work = await box.vdir("work");
    settings = await box.settings(["work"]);
  });
  afterEach(() => box.cleanup());

  itReq(
    "POLICY:cache-refresh-background-only",
    "the parameters are checked, the work is queued and answered at once, and no calendar file is changed",
    async () => {
      await writeFile(`${work}/a.ics`, ics("u1", "Lunch"));
      const snapshot = async (): Promise<[string[], string]> => [
        (await readdir(work)).sort(),
        await readFile(`${work}/a.ics`, "utf8"),
      ];
      const untouched = await snapshot();

      // an invalid call is refused with everything that is wrong with it
      const refused: [Record<string, unknown>, RegExp][] = [
        [{ calendar: "nope" }, /calendar 'nope' is not configured/],
        [{ calendar: "work/../home" }, /not configured/],
        [{ files: ["a.ics"] }, /files needs calendar/],
        [{ calendar: "work", files: [] }, /names no file/],
        [{ calendar: "work", files: ["dir/a.ics", "../a.ics"] }, /must be plain \.ics file names/],
        [{ calendar: "work", files: [".hidden.ics"] }, /must be plain \.ics file names/],
        [{ calendar: "work", files: ["a.ics.tmp"] }, /must be plain \.ics file names/],
        [{ calendar: "work", files: ["a@b.ics"] }, /must be plain \.ics file names/],
        [
          { calendar: "work", files: Array.from({ length: MAX_REFRESH_FILES + 1 }, (_, i) => `f${i}.ics`) },
          new RegExp(`more than the ${MAX_REFRESH_FILES} allowed`),
        ],
      ];
      for (const [params, problem] of refused)
        expect(failure(parseRefresh(settings, params)).message, JSON.stringify(params)).toMatch(problem);

      // a valid call becomes a request whose directory comes from the configuration
      const one = unwrap(parseRefresh(settings, { calendar: "work", files: ["b.ics", "a.ics", "b.ics"] }));
      expect(unwrap(parseRefresh(settings, {}))).toEqual({ kind: "all" });
      expect(unwrap(parseRefresh(settings, { calendar: "work" }))).toEqual({
        kind: "calendar",
        name: "work",
        vdir: work,
      });
      expect(one).toEqual({ kind: "files", name: "work", vdir: work, names: ["a.ics", "b.ics"] });

      // the answer comes at once (a value, not a promise), says what was queued and never that
      // the work is finished
      const queue = fakeQueue();
      const every = refreshWith(queue, [vdirKey(work)], { kind: "all" });
      expect(every.queued).toBe(true);
      expect(every.queued && every.text).toMatch(
        /^Queued: index every configured calendar \(1\) in the background\. /,
      );
      expect(every.queued && every.text).toContain(
        "only says that the work is queued, not that it has finished",
      );
      expect(every.queued && every.text).toContain("no calendar file is changed");
      expect(queue.tasks).toEqual([{ kind: "scan", vdir: vdirKey(work) }, { kind: "purge" }]);
      const files = refreshWith(queue, [vdirKey(work)], one);
      expect(files.queued && files.text).toMatch(
        /^Queued: read 2 files of calendar 'work' again in the background\. /,
      );
      expect(queue.tasks).toEqual([
        { kind: "scan", vdir: vdirKey(work) },
        { kind: "purge" },
        { kind: "files", vdir: vdirKey(work), names: ["a.ics", "b.ics"] },
      ]);

      // a cache that cannot take work says so and queues nothing
      const newer = fakeQueue({ running: false, reason: "newer" });
      expect(refreshWith(newer, [vdirKey(work)], { kind: "all" })).toEqual({
        queued: false,
        reason: "newer",
      });
      const stopped = fakeQueue({ running: false, reason: "unsafe" });
      expect(refreshWith(stopped, [vdirKey(work)], { kind: "all" })).toEqual({
        queued: false,
        reason: "unavailable",
      });
      expect(newer.tasks).toEqual([]);
      expect(stopped.tasks).toEqual([]);

      // through the tool: the checked request goes to the cache and its answer to the agent; a
      // refused call reaches neither the cache nor the calendar directory
      const seen: unknown[] = [];
      const cache: Cache = {
        readCalendar: (d) => readCalendar(d),
        directoryChanged: (d) => void seen.push(["changed", d]),
        refresh: (request) => {
          seen.push(request);
          return { queued: true, text: "Queued: by the test cache" } satisfies RefreshAnswer;
        },
        close: async () => undefined,
      };
      const c = await connect(settings, cache);
      try {
        expect(await c.call("refresh_cache", { calendar: "work", files: ["b.ics", "a.ics"] })).toEqual({
          text: "Queued: by the test cache",
          error: false,
        });
        expect(seen).toEqual([one]);
        const bad = await c.call("refresh_cache", { files: ["a.ics"] });
        expect(bad.error).toBe(true);
        expect(bad.text).toMatch(/^InvalidInput:/);
        expect(seen).toEqual([one]);
      } finally {
        await c.close();
      }
      expect(await snapshot()).toEqual(untouched);
    },
  );
});

/** A cache that knows nothing of any event and only records the directories it is told about. */
const recordingCache = (): Cache & { changes: string[] } => {
  const changes: string[] = [];
  return {
    changes,
    readCalendar: () => Effect.succeed({ events: [], problems: [], warnings: [] }),
    directoryChanged: (d) => {
      changes.push(d);
    },
    refresh: () => ({ queued: false, reason: "disabled" }),
    close: async () => undefined,
  };
};

describe("the tools that write", () => {
  let box: Sandbox;
  let dir: string;

  beforeEach(async () => {
    box = await sandbox();
    dir = await box.vdir("work");
  });
  afterEach(() => box.cleanup());

  itReq(
    "POLICY:cache-writes-bypass-cache",
    "find and edit events in the files directly, even when the cache knows nothing, and report the change only after a success",
    async () => {
      await writeFile(
        `${dir}/u1.ics`,
        ics("u1", "Standup", [
          "ORGANIZER:mailto:boss@example.com",
          "ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@example.com",
        ]),
      );
      const cache = recordingCache();
      const settings = await box.settings(["work"], {
        calendars: { work: { path: dir, email: "me@example.com" } },
      });
      const c = await connect(settings, cache);
      try {
        // the read tools go through the cache: it knows nothing, so they show nothing
        const listed = await c.call("list_events", { range: "2026-11-03 2026-11-04" });
        expect(listed.error, listed.text).toBe(false);
        expect(listed.text.trim()).toMatch(/^\[\]/);
        expect(cache.changes).toEqual([]);

        // update_event finds the event in its file, changes it and reports the directory once
        const updated = await c.call("update_event", { calendar: "work", uid: "u1", summary: "Sync" });
        expect(updated.error, updated.text).toBe(false);
        expect(await readFile(`${dir}/u1.ics`, "utf8")).toContain("SUMMARY:Sync");
        expect(cache.changes).toEqual([dir]);

        // a refused call changes no file and reports nothing
        expect((await c.call("update_event", { calendar: "work", uid: "nope", summary: "x" })).error).toBe(
          true,
        );
        expect((await c.call("update_event", { calendar: "nope", uid: "u1", summary: "x" })).error).toBe(
          true,
        );
        expect(cache.changes).toEqual([dir]);

        // new_event writes its file without the cache
        const created = await c.call("new_event", {
          start: "2026-11-04T10:00",
          duration: "1h",
          summary: "Dentist",
        });
        expect(created.error, created.text).toBe(false);
        expect((await readdir(dir)).sort()).toEqual(["u1.ics", "u2.ics"]);
        expect(cache.changes).toEqual([dir, dir]);

        // respond_to_event edits the invitation in its file
        const declined = await c.call("respond_to_event", {
          calendar: "work",
          uid: "u1",
          response: "declined",
        });
        expect(declined.error, declined.text).toBe(false);
        expect(await readFile(`${dir}/u1.ics`, "utf8")).toContain("PARTSTAT=DECLINED");
        expect(cache.changes).toEqual([dir, dir, dir]);

        // end_event_series: refused for an event that does not repeat, so nothing is reported
        const once = await c.call("end_event_series", {
          calendar: "work",
          uid: "u1",
          last_date: "2026-11-19",
        });
        expect(once.error).toBe(true);
        expect(cache.changes).toEqual([dir, dir, dir]);
        await writeFile(`${dir}/series.ics`, ics("series", "Weekly", ["RRULE:FREQ=DAILY;COUNT=4"]));
        const ended = await c.call("end_event_series", {
          calendar: "work",
          uid: "series",
          last_date: "2026-11-05",
        });
        expect(ended.error, ended.text).toBe(false);
        expect(await readFile(`${dir}/series.ics`, "utf8")).toContain("UNTIL=");
        expect(cache.changes).toEqual([dir, dir, dir, dir]);
      } finally {
        await c.close();
      }
    },
  );
});

describe("the cache location", () => {
  let box: Sandbox;

  beforeEach(async () => {
    box = await sandbox();
  });
  afterEach(() => box.cleanup());

  itReq(
    "POLICY:cache-off-when-unusable",
    "a cache inside a calendar directory does not stop the start: the cache is switched off and the files are read directly",
    async () => {
      const work = await box.vdir("work");
      await writeFile(`${work}/a.ics`, ics("u1", "Lunch"));
      const given = await box.settings(["work"]);
      const inside = { ...given, cacheDir: `${work}/cache`, cachePath: `${work}/cache/cache.sqlite` };

      // the start checks succeed: the cache problem is reported, nothing else changes
      const started = await runOk(preflight(inside));
      expect(started).toEqual({
        ...inside,
        cacheProblem: `the cache directory ${work}/cache is inside the vdir of calendar 'work' (${work}); move XDG_CACHE_HOME (to another absolute directory); the cache is switched off, so events are read from the calendar files directly`,
      });

      // nothing of the cache was created in the calendar
      expect((await readdir(work)).sort()).toEqual(["a.ics"]);

      // a server with the cache switched off reads the calendar files directly
      const c = await connect(started, undefined);
      try {
        const listed = await c.call("list_events", { range: "2026-11-03 2026-11-04" });
        expect(listed.error, listed.text).toBe(false);
        expect(listed.text).toContain("Lunch");
      } finally {
        await c.close();
      }
    },
  );
});
