import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readCalendar } from "../reader.js";
import { removeDir, runOk, tempDir } from "../testlib.js";
import { type FileRead, MAX_FILE_BYTES, readIcsFile } from "../vdir.js";
import { type FileStamp, rowOf, toRead, unreadableRow } from "./rows.js";

const lines = (
  extra: readonly string[] = [],
  header: readonly string[] = ["VERSION:2.0", "PRODID:-//t//EN"],
) => [
  "BEGIN:VCALENDAR",
  ...header,
  "BEGIN:VEVENT",
  "UID:u-1",
  "DTSTAMP:20261101T000000Z",
  "DTSTART;TZID=Europe/Berlin:20261103T100000",
  "DTEND;TZID=Europe/Berlin:20261103T110000",
  "SUMMARY:Team",
  ...extra,
  "END:VEVENT",
  "END:VCALENDAR",
];

const ok = (l: readonly string[], stamp = "s-read", bytes = Buffer.from(l.join("\r\n"))): FileRead => ({
  kind: "ok",
  bytes,
  etag: "e",
  stamp,
});

const event = (name: string, uid: string) => ({ kind: "event", name, uid });

describe("rowOf", () => {
  it("gives no row for a file that is not a regular file", () => {
    expect(rowOf("x.ics", "s", { kind: "ignored" })).toBeUndefined();
  });

  it("reports a file that is too big with the stamp the caller saw", () => {
    expect(rowOf("big.ics", "s-listed", { kind: "toobig", size: MAX_FILE_BYTES + 1 })).toEqual({
      name: "big.ics",
      stamp: "s-listed",
      row: { kind: "problem", name: "big.ics", message: `skipped, larger than ${MAX_FILE_BYTES} bytes` },
    });
  });

  it("reports a file that cannot be decoded", () => {
    const row = rowOf("bad.ics", "s", ok([], "s-read", Buffer.from([0xff, 0xfe, 0x41])));
    expect(row).toEqual({
      name: "bad.ics",
      stamp: "s-read",
      row: { kind: "problem", name: "bad.ics", message: "the file is not valid UTF-8, skipped" },
    });
  });

  it("reports an unusable file with the reason of classifyFile", () => {
    const noEvent = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//t//EN",
      "BEGIN:VTODO",
      "UID:u-1",
      "END:VTODO",
      "END:VCALENDAR",
    ];
    expect(rowOf("todo.ics", "s", ok(noEvent))?.row).toEqual({
      kind: "problem",
      name: "todo.ics",
      message: "holds no VEVENT (only VTODO), skipped",
    });
    const several = [
      ...lines().slice(0, -2),
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:u-2",
      "END:VEVENT",
      "END:VCALENDAR",
    ];
    expect(rowOf("two.ics", "s", ok(several))?.row).toEqual({
      kind: "problem",
      name: "two.ics",
      message: "several UIDs in one file (u-1, u-2), skipped",
    });
  });

  it("gives an event row with the lines, the warnings and the stamp of the bytes read", () => {
    const withProblems = lines(["SUMMARY:Again"], ["VERSION:2.0"]);
    const row = rowOf("a.ics", "s-listed", ok(withProblems));
    expect(row).toEqual({
      name: "a.ics",
      stamp: "s-read",
      row: event("a.ics", "u-1"),
      lines: withProblems,
      warnings: ["PRODID is missing (RFC 5545 3.6)"],
    });
    expect(rowOf("b.ics", "s", ok(lines()))).toEqual({
      name: "b.ics",
      stamp: "s-read",
      row: event("b.ics", "u-1"),
      lines: lines(),
      warnings: [],
    });
  });

  it("gives an event row for a file of exceptions only", () => {
    const exceptions = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//t//EN",
      "BEGIN:VEVENT",
      "UID:u-1",
      "RECURRENCE-ID;TZID=Europe/Berlin:20261103T100000",
      "DTSTART;TZID=Europe/Berlin:20261104T100000",
      "END:VEVENT",
      "END:VCALENDAR",
    ];
    expect(rowOf("ex.ics", "s", ok(exceptions))?.row).toEqual(event("ex.ics", "u-1"));
  });

  it("hides a file in which any VEVENT has a CLASS that is not PUBLIC", () => {
    const exception = (cls: string) => [
      ...lines().slice(0, -1),
      "BEGIN:VEVENT",
      "UID:u-1",
      `CLASS:${cls}`,
      "RECURRENCE-ID;TZID=Europe/Berlin:20261103T100000",
      "END:VEVENT",
      "END:VCALENDAR",
    ];
    for (const cls of ["PRIVATE", "CONFIDENTIAL", "secret"]) {
      expect(rowOf("h.ics", "s-read", ok(lines([`CLASS:${cls}`])))).toEqual({
        name: "h.ics",
        stamp: "s-read",
        row: { kind: "hidden", name: "h.ics", uid: "u-1" },
      });
      expect(rowOf("h.ics", "s", ok(exception(cls), "s-read"))).toEqual({
        name: "h.ics",
        stamp: "s-read",
        row: { kind: "hidden", name: "h.ics", uid: "u-1" },
      });
    }
    expect(rowOf("p.ics", "s", ok(lines(["CLASS:PUBLIC"])))?.row).toEqual(event("p.ics", "u-1"));
  });
});

describe("unreadableRow", () => {
  it("words a file that could not be read like the direct reader", () => {
    expect(unreadableRow("x.ics", "s", new Error("EACCES: permission denied"))).toEqual({
      name: "x.ics",
      stamp: "s",
      row: { kind: "problem", name: "x.ics", message: "unreadable (EACCES: permission denied)" },
    });
    expect(unreadableRow("x.ics", "s", "strange").row).toEqual({
      kind: "problem",
      name: "x.ics",
      message: "unreadable (strange)",
    });
  });
});

describe("toRead", () => {
  const listed: readonly FileStamp[] = [
    { name: "a.ics", stamp: "1" },
    { name: "b.ics", stamp: "2" },
    { name: "c.ics", stamp: "3" },
  ];

  it("names the files the cache does not know or knows in another state", () => {
    expect(toRead(listed, [])).toEqual(["a.ics", "b.ics", "c.ics"]);
    expect(
      toRead(listed, [
        { name: "a.ics", stamp: "1" },
        { name: "b.ics", stamp: "old" },
      ]),
    ).toEqual(["b.ics", "c.ics"]);
    expect(
      toRead(listed, [
        { name: "a.ics", stamp: "1" },
        { name: "b.ics", stamp: "2" },
        { name: "c.ics", stamp: "3" },
        { name: "gone.ics", stamp: "9" },
      ]),
    ).toEqual([]);
    expect(toRead([], [{ name: "a.ics", stamp: "1" }])).toEqual([]);
  });
});

describe("messages of rows", () => {
  it("are the direct reader's messages without the file name", async () => {
    const dir = await tempDir();
    const todo = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//t//EN",
      "BEGIN:VTODO",
      "UID:u",
      "END:VTODO",
      "END:VCALENDAR",
    ];
    const files: Record<string, Buffer> = {
      "good.ics": Buffer.from(lines().join("\r\n")),
      "warn.ics": Buffer.from(
        lines([], ["VERSION:2.0"])
          .map((l) => (l === "UID:u-1" ? "UID:u-9" : l))
          .join("\r\n"),
      ),
      "todo.ics": Buffer.from(todo.join("\r\n")),
      "utf8.ics": Buffer.from([0xff, 0xfe]),
      "big.ics": Buffer.alloc(MAX_FILE_BYTES + 1, 0x41),
    };
    await Promise.all(Object.entries(files).map(([n, b]) => writeFile(join(dir, n), b)));
    try {
      const read = await runOk(readCalendar(dir));
      const rows = await Promise.all(
        Object.keys(files).map(async (name) => rowOf(name, "listed", await readIcsFile(join(dir, name)))),
      );
      expect(rows.flatMap((r) => (r?.row.kind === "problem" ? [] : [r?.name]))).toEqual([
        "good.ics",
        "warn.ics",
      ]);
      const problems = read.problems.map((p) => p.slice(`${dir}/`.length));
      const own = rows.flatMap((r) => (r?.row.kind === "problem" ? [`${r.name}: ${r.row.message}`] : []));
      expect(problems.sort()).toEqual(own.sort());
      expect(problems).toHaveLength(3);
      const warnings = rows.flatMap((r) => (r?.warnings ?? []).map((w) => `${dir}/${r?.name}: ${w}`));
      expect(warnings.sort()).toEqual([...read.warnings].sort());
      expect(read.warnings).toHaveLength(1);
    } finally {
      await removeDir(dir);
    }
  });
});
