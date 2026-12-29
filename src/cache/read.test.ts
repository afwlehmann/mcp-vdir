import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { classification } from "../events.js";
import { calendarWarnings, classifyFile, decodeIcs, events, isMaster } from "../ics.js";
import { readCalendar } from "../reader.js";
import { removeDir, runOk, tempDir } from "../testlib.js";
import { readIcsFile } from "../vdir.js";
import {
  type CacheReader,
  createCacheReader,
  decide,
  type Listed,
  listStamps,
  type RowsSource,
  rowsToRead,
} from "./read.js";
import { type StoredRow, vdirKey } from "./schema.js";

// Reading one calendar through rows: the rows are built here the way an index would build them
// (an event with its lines, or why a file cannot be used), and the result is compared field by
// field with the direct reader.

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

/** The rows an index would make of the directory's files right now. */
const rowsOf = async (dir: string): Promise<StoredRow[]> => {
  const listed = await listStamps(dir);
  if (!listed.ok) throw new Error("cannot list");
  return Promise.all(
    listed.listing.names.map(async (name): Promise<StoredRow> => {
      const read = await readIcsFile(join(dir, name));
      if (read.kind !== "ok")
        return {
          name,
          stamp: "",
          row: { kind: "problem", name, message: "skipped, larger than 2097152 bytes" },
        };
      const lines = decodeIcs(read.bytes);
      if (Result.isFailure(lines))
        return {
          name,
          stamp: read.stamp,
          row: { kind: "problem", name, message: `${lines.failure.message}, skipped` },
        };
      const cls = classifyFile(lines.success);
      if (cls.kind === "unusable")
        return { name, stamp: read.stamp, row: { kind: "problem", name, message: cls.reason } };
      const master = events(lines.success).find(isMaster);
      const hidden = master !== undefined && classification(master) !== "PUBLIC";
      return {
        name,
        stamp: read.stamp,
        row: hidden ? { kind: "hidden", name, uid: cls.uid } : { kind: "event", name, uid: cls.uid },
        lines: lines.success,
        warnings: calendarWarnings(lines.success),
      };
    }),
  );
};

describe("decide", () => {
  const row = (name: string, stamp: string, kind: StoredRow["row"]["kind"] = "event"): StoredRow => ({
    name,
    stamp,
    row: kind === "problem" ? { kind, name, message: "broken" } : { kind, name, uid: `u-${name}` },
  });
  const stamps = new Map([
    ["a.ics", "1"],
    ["b.ics", "2"],
  ]);
  const listed: Listed = {
    ok: true,
    listing: { names: ["a.ics", "b.ics"], stamps, irregular: new Set<string>() },
  };
  const rows = (...r: StoredRow[]) => ({ complete: true, rows: r });

  it("trusts rows that name exactly the listed files with the same stamps", () => {
    expect(decide(rows(row("a.ics", "1"), row("b.ics", "2")), listed)).toBe("cache");
  });

  it("falls back when the rows are unavailable or incomplete", () => {
    expect(decide({ unavailable: true, reason: "notready" }, listed)).toBe("fallback");
    expect(decide({ unavailable: true, reason: "newer" }, listed)).toBe("fallback");
    expect(decide({ complete: false, rows: [] }, listed)).toBe("fallback");
  });

  it("falls back when the directory cannot be listed", () => {
    expect(decide(rows(), { ok: false })).toBe("fallback");
  });

  it("falls back on a changed, added or removed file", () => {
    expect(decide(rows(row("a.ics", "changed"), row("b.ics", "2")), listed)).toBe("fallback");
    expect(decide(rows(row("a.ics", "1")), listed)).toBe("fallback");
    expect(decide(rows(row("a.ics", "1"), row("b.ics", "2"), row("c.ics", "3")), listed)).toBe("fallback");
  });

  it("reads directly when a file is hidden", () => {
    expect(decide(rows(row("a.ics", "1", "hidden"), row("b.ics", "2")), listed)).toBe("direct");
  });

  it("tolerates a directory entry that is not a plain file", () => {
    const withDir: Listed = {
      ok: true,
      listing: { names: ["a.ics", "b.ics", "sub.ics"], stamps, irregular: new Set(["sub.ics"]) },
    };
    expect(decide(rows(row("a.ics", "1"), row("b.ics", "2")), withDir)).toBe("cache");
    // a row the index kept for that entry does not make the rows useless either
    expect(decide(rows(row("a.ics", "1"), row("b.ics", "2"), row("sub.ics", "x", "problem")), withDir)).toBe(
      "cache",
    );
    // but a row for a file that is gone does
    expect(decide(rows(row("a.ics", "1"), row("b.ics", "2"), row("c.ics", "3")), withDir)).toBe("fallback");
  });
});

describe("rowsToRead", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await tempDir();
  });
  afterEach(() => removeDir(dir));

  const setup = async (files: Record<string, string>): Promise<void> => {
    for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  };

  it("is what the direct reader returns, field by field, for public files", async () => {
    await setup({
      "b.ics": ics("u2", "Second", ["LOCATION:Room 5"]),
      "a.ics": ics("u1", "First", [], false),
      "dup.ics": ics("u1", "Clone"),
      "broken.ics": "this is not a calendar",
      "dup2.ics": ics("u2", "Clone 2"),
    });
    const direct = await runOk(readCalendar(dir));
    const rows = await rowsOf(dir);
    expect(rows.map((r) => r.name).sort()).toEqual(["a.ics", "b.ics", "broken.ics", "dup.ics", "dup2.ics"]);
    expect(rowsToRead(dir, rows)).toEqual(direct);
  });

  it("keeps the path order of the events, problems and warnings", async () => {
    await setup({ "z.ics": ics("uz", "Z"), "a.ics": ics("ua", "A", [], false), "x.ics": ics("ux", "X") });
    const rows = await rowsOf(dir);
    const read = rowsToRead(dir, rows);
    expect(read.events.map((e) => e.file)).toEqual([
      join(dir, "a.ics"),
      join(dir, "x.ics"),
      join(dir, "z.ics"),
    ]);
    expect(read.problems).toEqual([]);
    expect(read.warnings).toEqual([`${join(dir, "a.ics")}: PRODID is missing (RFC 5545 3.6)`]);
  });

  it("a hidden row counts for duplicates but yields no event", async () => {
    const rows: StoredRow[] = [
      { name: "b.ics", stamp: "1", row: { kind: "hidden", name: "b.ics", uid: "secret" }, lines: ["A:1"] },
      { name: "a.ics", stamp: "1", row: { kind: "event", name: "a.ics", uid: "ua" }, lines: ["A:2"] },
      { name: "c.ics", stamp: "1", row: { kind: "event", name: "c.ics", uid: "secret" }, lines: ["A:3"] },
    ];
    expect(rowsToRead(dir, rows)).toEqual({
      events: [{ file: join(dir, "a.ics"), lines: ["A:2"], uid: "ua" }],
      problems: [`${join(dir, "c.ics")}: duplicate UID 'secret' (also in ${join(dir, "b.ics")}), skipped`],
      warnings: [],
    });
  });
});

describe("createCacheReader", () => {
  let dir: string;
  let changed: Mock<(dir: string) => void>;
  let closed: Mock<() => void>;

  beforeEach(async () => {
    dir = await tempDir();
    changed = vi.fn<(dir: string) => void>();
    closed = vi.fn<() => void>();
  });
  afterEach(() => removeDir(dir));

  /** A store that answers the given rows per cache key and nothing (not ready) elsewhere. */
  const storeOf = (rows: Readonly<Record<string, readonly StoredRow[]>>): RowsSource => ({
    read: (key) =>
      key in rows ? { complete: true, rows: rows[key] ?? [] } : { unavailable: true, reason: "notready" },
    close: closed,
  });

  const reader = (rows: readonly StoredRow[]): CacheReader => {
    const store = storeOf({ [vdirKey(dir)]: rows });
    vi.spyOn(store, "read");
    return createCacheReader({ source: store, changed });
  };

  it("reads a directory from the rows when they match the files", async () => {
    await writeFile(join(dir, "a.ics"), ics("u1", "Lunch"));
    await writeFile(join(dir, "b.ics"), ics("u2", "Talk", ["LOCATION:Room 5"]));
    const r = reader(await rowsOf(dir));
    const direct = await runOk(readCalendar(dir));
    expect(await runOk(r.readCalendar(dir))).toEqual(direct);
    expect(changed).not.toHaveBeenCalled();
  });

  it("a hidden file: the files are read directly and nothing is indexed", async () => {
    await writeFile(join(dir, "secret.ics"), ics("s", "Secret", ["CLASS:PRIVATE"]));
    await writeFile(join(dir, "public.ics"), ics("p", "Public"));
    const rows = await rowsOf(dir);
    expect(rows.some((r) => r.row.kind === "hidden")).toBe(true);
    const r = reader(rows);
    expect(await runOk(r.readCalendar(dir))).toEqual(await runOk(readCalendar(dir)));
    expect(changed).not.toHaveBeenCalled();
  });

  it("a changed file: the files are read directly and the directory is indexed", async () => {
    await writeFile(join(dir, "a.ics"), ics("u1", "Lunch"));
    const rows = await rowsOf(dir);
    await writeFile(join(dir, "a.ics"), ics("u1", "Brunch with more text"));
    const r = reader(rows);
    expect(await runOk(r.readCalendar(dir))).toEqual(await runOk(readCalendar(dir)));
    expect(changed).toHaveBeenCalledExactlyOnceWith(dir);
  });

  it("an added file: direct and indexed", async () => {
    await writeFile(join(dir, "a.ics"), ics("u1", "Lunch"));
    const rows = await rowsOf(dir);
    await writeFile(join(dir, "new.ics"), ics("u2", "New"));
    const r = reader(rows);
    const direct = await runOk(readCalendar(dir));
    expect(await runOk(r.readCalendar(dir))).toEqual(direct);
    expect(direct.events).toHaveLength(2);
    expect(changed).toHaveBeenCalledExactlyOnceWith(dir);
  });

  it("a removed file: direct and indexed", async () => {
    await writeFile(join(dir, "a.ics"), ics("u1", "Lunch"));
    await writeFile(join(dir, "b.ics"), ics("u2", "Talk"));
    const rows = await rowsOf(dir);
    await rm(join(dir, "b.ics"));
    const r = reader(rows);
    expect(await runOk(r.readCalendar(dir))).toEqual(await runOk(readCalendar(dir)));
    expect(changed).toHaveBeenCalledExactlyOnceWith(dir);
  });

  it("an unavailable database: direct and indexed", async () => {
    await writeFile(join(dir, "a.ics"), ics("u1", "Lunch"));
    const uncached = createCacheReader({ source: storeOf({}), changed });
    expect(await runOk(uncached.readCalendar(dir))).toEqual(await runOk(readCalendar(dir)));
    expect(changed).toHaveBeenCalledExactlyOnceWith(dir);
  });

  it("a directory that cannot be listed is read directly and indexed", async () => {
    const missing = join(dir, "nope");
    const r = reader([]);
    const read = await runOk(r.readCalendar(missing));
    expect(read.problems[0]).toMatch(/cannot list directory/);
    expect(changed).toHaveBeenCalledExactlyOnceWith(missing);
  });

  it("a directory entry that is not a plain file does not keep the cache from being used", async () => {
    await writeFile(join(dir, "a.ics"), ics("u1", "Lunch"));
    const rows = await rowsOf(dir);
    await mkdir(join(dir, "sub.ics"));
    const r = reader(rows);
    expect(await runOk(r.readCalendar(dir))).toEqual(await runOk(readCalendar(dir)));
    expect(changed).not.toHaveBeenCalled();
  });

  it("reads the rows under the directory's cache key", async () => {
    await writeFile(join(dir, "a.ics"), ics("u1", "Lunch"));
    const store = storeOf({ [vdirKey(dir)]: await rowsOf(dir) });
    const spy = vi.spyOn(store, "read");
    await Effect.runPromise(createCacheReader({ source: store, changed }).readCalendar(dir));
    expect(spy).toHaveBeenCalledExactlyOnceWith(vdirKey(dir));
  });

  it("never trusts rows that are not complete", async () => {
    await writeFile(join(dir, "a.ics"), ics("u1", "Lunch"));
    const rows = await rowsOf(dir);
    const r = createCacheReader({
      source: { read: () => ({ complete: false, rows }), close: () => undefined },
      changed,
    });
    expect(await runOk(r.readCalendar(dir))).toEqual(await runOk(readCalendar(dir)));
    expect(changed).toHaveBeenCalledExactlyOnceWith(dir);
  });

  it("close closes the store", () => {
    reader([]).close();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("listStamps names the plain files with their stamps and fails on what it cannot look at", async () => {
    await writeFile(join(dir, "a.ics"), ics("u1", "Lunch"));
    await mkdir(join(dir, "sub.ics"));
    await writeFile(join(dir, "note.txt"), "not an event file");
    const listed = await listStamps(dir);
    expect(listed.ok && listed.listing.names).toEqual(["a.ics", "sub.ics"]);
    expect(listed.ok && listed.listing.stamps.has("a.ics")).toBe(true);
    expect(listed.ok && [...listed.listing.irregular]).toEqual(["sub.ics"]);
    expect(await listStamps(join(dir, "gone"))).toEqual({ ok: false });
  });
});
