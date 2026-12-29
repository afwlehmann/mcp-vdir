import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InvalidInput } from "./errors.js";
import { checkCache, checkVdirs, preflight } from "./preflight.js";
import type { Settings } from "./settings.js";
import { failure, runFail, runOk, type Sandbox, sandbox, testSettings, unwrap } from "./testlib.js";

// root can write to a directory whatever its mode
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

describe("preflight", () => {
  let box: Sandbox;

  beforeEach(async () => {
    box = await sandbox();
  });
  afterEach(() => box.cleanup());

  /** the config file in a directory of its own: next to the cache directory it would be a location problem */
  const settings = (names: readonly string[] = ["work"], overrides: Partial<Settings> = {}) =>
    box.settings(names, { configPath: join(box.dir, "cfg", "mcp-vdir.json"), ...overrides });

  it("passes when every calendar path is a readable directory", async () => {
    const given = await settings(["work", "home"], { defaultCalendar: "work" });
    expect(await runOk(preflight(given))).toEqual(given);
  });

  it("does not need a default calendar for a single calendar", async () => {
    await runOk(preflight(await settings(["work"])));
  });

  it("does not require the default config file to exist", async () => {
    await runOk(preflight(await settings(["work"], { configSource: "default", configFound: false })));
    await runOk(preflight(await settings(["work"], { configSource: "XDG_CONFIG_HOME", configFound: false })));
  });

  it("requires a config file that MCP_VDIR_CONFIG names explicitly", async () => {
    const e = await runFail(
      preflight(
        await settings(["work"], {
          configSource: "MCP_VDIR_CONFIG",
          configFound: false,
          configPath: "/x/cfg.json",
        }),
      ),
    );
    expect(e).toBeInstanceOf(InvalidInput);
    expect(e.message).toBe("MCP_VDIR_CONFIG points to /x/cfg.json, which does not exist");
  });

  it("accepts an MCP_VDIR_CONFIG file that exists", async () => {
    await runOk(preflight(await settings(["work"], { configSource: "MCP_VDIR_CONFIG", configFound: true })));
  });

  it("refuses to start without any calendar and points to setup", async () => {
    const e = await runFail(preflight(testSettings({ configPath: join(box.dir, "cfg.json") })));
    expect(e).toBeInstanceOf(InvalidInput);
    expect(e.message).toContain("no calendars are configured");
    expect(e.message).toContain(join(box.dir, "cfg.json"));
    expect(e.message).toContain("mcp-vdir setup");
  });

  it("names a calendar whose path does not exist", async () => {
    const missing = join(box.dir, "missing");
    const e = await runFail(preflight(testSettings({ calendars: { work: { path: missing } } })));
    expect(e.message).toBe(`calendars.work.path ${missing} is not a directory that can be read`);
  });

  it("names a calendar whose path is a file, not a directory", async () => {
    const file = join(box.dir, "file");
    await writeFile(file, "x");
    const e = await runFail(preflight(testSettings({ calendars: { work: { path: file } } })));
    expect(e.message).toContain(`calendars.work.path ${file} is not a directory`);
  });

  it.skipIf(isRoot)("starts with a calendar whose path cannot be written", async () => {
    const path = await box.vdir("ro");
    await chmod(path, 0o555);
    try {
      await runOk(preflight(testSettings({ calendars: { ro: { path } } })));
    } finally {
      await chmod(path, 0o755);
    }
  });

  it.skipIf(isRoot)("names every calendar whose path cannot be read", async () => {
    const a = await box.vdir("a");
    const b = await box.vdir("b");
    await chmod(a, 0o000);
    await chmod(b, 0o000);
    try {
      const e = await runFail(preflight(testSettings({ calendars: { b: { path: b }, a: { path: a } } })));
      expect(e.message).toContain(`calendars.a.path ${a} is not a directory that can be read`);
      expect(e.message).toContain(`calendars.b.path ${b} is not a directory that can be read`);
    } finally {
      await chmod(a, 0o755);
      await chmod(b, 0o755);
    }
  });

  it("reports every problem at once when several things are wrong, paths sorted by name", async () => {
    const file = join(box.dir, "file");
    await writeFile(file, "x");
    const e = await runFail(
      preflight(
        testSettings({
          configSource: "MCP_VDIR_CONFIG",
          configFound: false,
          configPath: "/x/cfg.json",
          calendars: {
            work: { path: join(box.dir, "missing") },
            home: { path: file },
          },
        }),
      ),
    );
    expect(e.message).toMatch(/^3 problems:/);
    expect(e.message).toContain("MCP_VDIR_CONFIG points to /x/cfg.json");
    expect(e.message).toContain("calendars.home.path");
    expect(e.message).toContain("calendars.work.path");
    expect(e.message.indexOf("calendars.home")).toBeLessThan(e.message.indexOf("calendars.work"));
  });

  it("reports a missing config file and the lack of calendars together", async () => {
    const e = await runFail(
      preflight(
        testSettings({ configSource: "MCP_VDIR_CONFIG", configFound: false, configPath: "/x/c.json" }),
      ),
    );
    expect(e.message).toMatch(/^2 problems:/);
    expect(e.message).toContain("does not exist");
    expect(e.message).toContain("no calendars are configured");
  });

  describe("with the event cache", () => {
    const OFF = "the cache is switched off, so events are read from the calendar files directly";
    const cacheOf = (s: Awaited<ReturnType<Sandbox["settings"]>>) => s.cacheProblem;

    it("starts with the cache when its directory exists and is writable", async () => {
      const given = await settings(["work", "home"], { defaultCalendar: "work" });
      await mkdir(given.cacheDir, { recursive: true });
      const s = await runOk(preflight(given));
      expect(s).toEqual(given);
      expect("cacheProblem" in s).toBe(false);
    });

    it("starts with the cache when its directory does not exist yet, and does not create it", async () => {
      const given = await settings();
      const s = await runOk(preflight(given));
      expect(s).toEqual(given);
      await expect(mkdir(given.cacheDir)).resolves.toBeUndefined();
    });

    it("starts without the cache when its directory is a symbolic link", async () => {
      const given = await settings();
      const real = join(box.dir, "real-cache");
      await mkdir(real);
      await symlink(real, given.cacheDir);
      const s = await runOk(preflight(given));
      expect(s.calendars).toEqual(given.calendars);
      expect(cacheOf(s)).toBe(
        `the cache directory ${given.cacheDir} is a symbolic link: the cache needs a real directory of its own; set XDG_CACHE_HOME to another absolute directory; ${OFF}`,
      );
    });

    it("starts without the cache when the cache location is a file", async () => {
      const given = await settings();
      await writeFile(given.cacheDir, "x");
      const s = await runOk(preflight(given));
      expect(cacheOf(s)).toMatch(/^the cache directory .* is not a directory: /);
      expect(cacheOf(s)?.endsWith(OFF)).toBe(true);
    });

    it.skipIf(isRoot)("starts without the cache when its directory cannot be written", async () => {
      const given = await settings();
      await mkdir(given.cacheDir);
      await chmod(given.cacheDir, 0o500);
      try {
        const s = await runOk(preflight(given));
        expect(cacheOf(s)).toBe(
          `the cache directory ${given.cacheDir} cannot be written to: the server must be able to create and search files there; make it writable or set XDG_CACHE_HOME to another absolute directory; ${OFF}`,
        );
      } finally {
        await chmod(given.cacheDir, 0o755);
      }
    });

    it("starts without the cache when the cache is inside a calendar's vdir", async () => {
      const given = await settings();
      const vdir = await box.vdir("work");
      const inside = {
        ...given,
        cacheDir: join(vdir, "cache"),
        cachePath: join(vdir, "cache", "cache.sqlite"),
      };
      const s = await runOk(preflight(inside));
      expect(cacheOf(s)).toBe(
        `the cache directory ${join(vdir, "cache")} is inside the vdir of calendar 'work' (${vdir}); move XDG_CACHE_HOME (to another absolute directory); ${OFF}`,
      );
      // the calendar itself is fine
      expect(s.calendars).toEqual(given.calendars);
    });

    it("starts without the cache when a calendar's vdir is inside the cache directory", async () => {
      const cache = join(box.dir, "big-cache");
      const vdir = join(cache, "work");
      await mkdir(vdir, { recursive: true });
      const s = await runOk(
        preflight(
          await settings(["work"], {
            cacheDir: cache,
            cachePath: join(cache, "cache.sqlite"),
            calendars: { work: { path: vdir } },
          }),
        ),
      );
      expect(cacheOf(s)).toBe(
        `the vdir of calendar 'work' (${vdir}) is inside the cache directory ${cache}; move XDG_CACHE_HOME (to another absolute directory); ${OFF}`,
      );
    });

    it("still checks the calendars when the cache is switched off", async () => {
      const missing = join(box.dir, "missing");
      const given = await settings();
      await writeFile(given.cacheDir, "x");
      const e = await runFail(preflight({ ...given, calendars: { work: { path: missing } } }));
      // the cache problem is not among the fatal ones
      expect(e).toBeInstanceOf(InvalidInput);
      expect(e.message).toBe(`calendars.work.path ${missing} is not a directory that can be read`);
    });

    it("never fails because of the cache", async () => {
      const given = await settings(["work", "home"], { defaultCalendar: "work" });
      await writeFile(given.cacheDir, "x");
      const s = await runOk(preflight(given));
      expect(cacheOf(s)).toBeDefined();
      expect(Object.keys(s.calendars).sort()).toEqual(["home", "work"]);
      expect(s.configPath).toBe(given.configPath);
      expect(s.cacheWorkers).toBe(given.cacheWorkers);
    });
  });
});

describe("checkCache", () => {
  let box: Sandbox;

  beforeEach(async () => {
    box = await sandbox();
  });
  afterEach(() => box.cleanup());

  /** a fine location: the cache directory in the sandbox, the config file in a directory of its own */
  const settings = (overrides: Partial<Settings> = {}) =>
    testSettings({
      configPath: join(box.dir, "cfg", "mcp-vdir.json"),
      cacheDir: join(box.dir, "cache"),
      cachePath: join(box.dir, "cache", "cache.sqlite"),
      ...overrides,
    });

  it("is valid for a writable directory, a missing one and no calendars at all", async () => {
    const given = settings({
      calendars: { a: { path: await box.vdir("a") }, b: { path: await box.vdir("b") } },
    });
    await mkdir(given.cacheDir, { recursive: true });
    unwrap(await runOk(checkCache(given)));
    unwrap(await runOk(checkCache(settings())));
  });

  it("gives one problem that says what to do and that the calendar files are read directly", async () => {
    const given = settings();
    const real = join(box.dir, "real-cache");
    await mkdir(real);
    await symlink(real, given.cacheDir);
    const problems = failure(await runOk(checkCache(given)));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("XDG_CACHE_HOME");
    expect(problems[0]).toContain(given.cacheDir);
    expect(problems[0]?.endsWith("events are read from the calendar files directly")).toBe(true);
  });

  it("does not look at the disk when the location itself is wrong", async () => {
    const vdir = await box.vdir("work");
    // the cache directory does not exist: a location problem must be reported all the same
    const problems = failure(
      await runOk(
        checkCache(settings({ cacheDir: join(vdir, "cache"), calendars: { work: { path: vdir } } })),
      ),
    );
    expect(problems[0]).toContain("is inside the vdir of calendar 'work'");
  });

  it("is a problem when the cache directory holds the directory of the config file, or is that directory", async () => {
    const inside = failure(
      await runOk(checkCache(settings({ cacheDir: box.dir, cachePath: join(box.dir, "cache.sqlite") }))),
    );
    expect(inside[0]?.startsWith(`the directory of the config file (`)).toBe(true);
    expect(inside[0]).toContain(
      `) is inside the cache directory ${box.dir}; move XDG_CACHE_HOME or MCP_VDIR_CONFIG (to another absolute directory); `,
    );
    const same = failure(
      await runOk(checkCache(settings({ configPath: join(box.dir, "cache", "mcp-vdir.json") }))),
    );
    expect(same[0]).toMatch(
      /^the directory of the config file \(.*\) is inside the cache directory .*; move XDG_CACHE_HOME or MCP_VDIR_CONFIG \(to another absolute directory\); /,
    );
  });

  it("names a directory that cannot be examined", async () => {
    const file = join(box.dir, "file");
    await writeFile(file, "x");
    const problems = failure(
      await runOk(
        checkCache(
          settings({ cacheDir: join(file, "cache"), cachePath: join(file, "cache", "cache.sqlite") }),
        ),
      ),
    );
    expect(problems[0]).toMatch(/^the cache directory .* cannot be checked \(/);
    expect(problems[0]).toContain("XDG_CACHE_HOME");
  });
});

describe("checkVdirs", () => {
  let box: Sandbox;

  beforeEach(async () => {
    box = await sandbox();
  });
  afterEach(() => box.cleanup());

  it("is valid for writable directories and for no calendars at all", async () => {
    unwrap(await runOk(checkVdirs(await box.settings(["a", "b"]))));
    unwrap(await runOk(checkVdirs(testSettings())));
  });

  it("lists one problem per bad calendar", async () => {
    const bad = testSettings({
      calendars: { b: { path: join(box.dir, "nope-b") }, a: { path: join(box.dir, "nope-a") } },
    });
    const problems = failure(await runOk(checkVdirs(bad)));
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("calendars.a.path");
    expect(problems[1]).toContain("calendars.b.path");
  });
});
