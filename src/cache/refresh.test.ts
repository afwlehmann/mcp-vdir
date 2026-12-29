import { Result } from "effect";
import { describe, expect, it } from "vitest";
import { failure, testSettings, unwrap } from "../testlib.js";
import { MAX_REFRESH_FILES, parseRefresh } from "./refresh.js";

// the directories need not exist: the request only names them
const settings = testSettings({
  calendars: { work: { path: "/cal/work" }, home: { path: "/cal/home" } },
});

describe("parseRefresh", () => {
  it("no parameters means every calendar", () => {
    expect(unwrap(parseRefresh(settings, {}))).toEqual({ kind: "all" });
    expect(unwrap(parseRefresh(settings, { calendar: undefined, files: undefined }))).toEqual({
      kind: "all",
    });
  });

  it("a calendar alone means its whole directory, the configured one", () => {
    expect(unwrap(parseRefresh(settings, { calendar: "work" }))).toEqual({
      kind: "calendar",
      name: "work",
      vdir: "/cal/work",
    });
    expect(unwrap(parseRefresh(settings, { calendar: " home " }))).toEqual({
      kind: "calendar",
      name: "home",
      vdir: "/cal/home",
    });
  });

  it("files need a calendar", () => {
    expect(failure(parseRefresh(settings, { files: ["a.ics"] })).message).toMatch(/files needs calendar/);
  });

  it("files: [] is an error that says omitting it refreshes the whole calendar", () => {
    expect(failure(parseRefresh(settings, { calendar: "work", files: [] })).message).toMatch(
      /omit it to refresh the whole calendar/,
    );
  });

  it("an unknown calendar is an error that uses vdirOf's message", () => {
    expect(failure(parseRefresh(settings, { calendar: "nope" })).message).toMatch(
      /calendar 'nope' is not configured/,
    );
    expect(failure(parseRefresh(settings, { calendar: "nope", files: ["a.ics"] })).message).toMatch(
      /calendar 'nope' is not configured/,
    );
  });

  it("names are plain .ics file names only", () => {
    const bad = [
      "dir/a.ics",
      "../a.ics",
      "a/b.ics",
      ".hidden.ics",
      ".ics",
      "a.ics.tmp",
      "a.tmp",
      "a@b.ics",
      "a b.ics",
      "a\nb.ics",
      "a\\b.ics",
      `${"x".repeat(202)}.ics`,
    ];
    for (const name of bad) {
      const e = failure(parseRefresh(settings, { calendar: "work", files: [name] }));
      expect(e.message, name).toMatch(/must be plain \.ics file names/);
      expect(e.message, name).toContain(JSON.stringify(name));
    }
  });

  it("a name with a control character is quoted so it cannot mislead", () => {
    const e = failure(parseRefresh(settings, { calendar: "work", files: ["ok.ics", "a\nb.ics"] }));
    expect(e.message).toContain('"a\\nb.ics"');
  });

  it("every offending name is listed", () => {
    const e = failure(
      parseRefresh(settings, { calendar: "work", files: ["good.ics", "x.tmp", "y/z.ics", ".secret.ics"] }),
    );
    for (const n of ['"x.tmp"', '"y/z.ics"', '".secret.ics"']) expect(e.message).toContain(n);
    expect(e.message).not.toContain("good.ics");
  });

  it("accepts upper-case suffixes, digits, dashes, underscores and dots inside the name", () => {
    const r = unwrap(parseRefresh(settings, { calendar: "work", files: ["a-b_C.9.ICS", "_x.ics", "9.ics"] }));
    expect(r).toMatchObject({ kind: "files", names: ["9.ics", "_x.ics", "a-b_C.9.ICS"] });
  });

  it("names are deduplicated and sorted", () => {
    const r = unwrap(
      parseRefresh(settings, { calendar: "work", files: ["b.ics", "a.ics", "b.ics", "c.ics"] }),
    );
    expect(r.kind === "files" && r.names).toEqual(["a.ics", "b.ics", "c.ics"]);
  });

  it("more than 1000 names is an error, whatever they are", () => {
    const many = Array.from({ length: MAX_REFRESH_FILES + 1 }, (_, i) => `f${i}.ics`);
    expect(failure(parseRefresh(settings, { calendar: "work", files: many })).message).toMatch(
      /files names 1001 files, more than the 1000 allowed/,
    );
    const ok = unwrap(parseRefresh(settings, { calendar: "work", files: many.slice(1) }));
    expect(ok.kind === "files" && ok.names).toHaveLength(MAX_REFRESH_FILES);
  });

  it("lists independent problems together", () => {
    const e = failure(parseRefresh(settings, { calendar: "nope", files: [] }));
    expect(e.message).toMatch(/^2 problems:\n- calendar 'nope' is not configured.*\n- files names no file/);
    expect(Result.isFailure(parseRefresh(settings, { calendar: "work", files: ["a.ics"] }))).toBe(false);
  });
});
