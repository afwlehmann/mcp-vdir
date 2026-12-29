import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Config, serializeConfig } from "./config.js";
import { InvalidInput } from "./errors.js";
import { buildSettings, checkTimezone, loadSettings } from "./settings.js";
import { failure, removeDir, runFail, runOk, tempDir, unwrap } from "./testlib.js";

describe("buildSettings", () => {
  const config: Config = { calendars: { work: { path: "/cal/work", email: "me@work.com" } } };
  const cache = {
    dir: "/home/me/.cache/mcp-vdir",
    path: "/home/me/.cache/mcp-vdir/cache.sqlite",
    source: "default" as const,
  };
  const build = (c: Config = config) =>
    buildSettings({ config: c, configPath: "/c.json", timezone: "Europe/Berlin", cache });

  it("takes the calendars from the config and remembers where it is", () => {
    expect(build()).toEqual({
      calendars: config.calendars,
      configPath: "/c.json",
      configSource: "default",
      configFound: true,
      timezone: "Europe/Berlin",
      cacheDir: cache.dir,
      cachePath: cache.path,
      cacheSource: "default",
      cacheWorkers: 2,
    });
  });

  it("carries the default calendar and the per-calendar settings into the settings", () => {
    const calendars = {
      work: { path: "/cal/work", email: "me@work.com", alarm: "1d" },
      home: { path: "/cal/home", alarm: "none" },
    };
    const s = build({ defaultCalendar: "work", calendars });
    expect(s.defaultCalendar).toBe("work");
    expect(s.calendars).toEqual(calendars);
  });

  it("has no default calendar when the config names none", () => {
    expect("defaultCalendar" in build()).toBe(false);
  });

  it("records the source and whether the file was found", () => {
    const s = buildSettings({
      config,
      configPath: "/c.json",
      configSource: "MCP_VDIR_CONFIG",
      configFound: false,
      timezone: "UTC",
      cache,
    });
    expect(s).toMatchObject({ configSource: "MCP_VDIR_CONFIG", configFound: false });
  });
});

describe("checkTimezone", () => {
  it.each(["UTC", "Europe/Berlin", "  Asia/Tokyo \n"])("accepts %j", (zone) => {
    expect(unwrap(checkTimezone(zone))).toBe(zone.trim());
  });

  it.each(["", "   ", "Not/AZone", "Mars"])("rejects %j", (zone) => {
    expect(failure(checkTimezone(zone))[0]).toMatch(/host time zone must be a known IANA zone/);
  });
});

describe("loadSettings", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await tempDir();
  });
  afterAll(() => removeDir(dir));

  const input = (env: Record<string, string | undefined>) => ({
    env,
    home: dir,
    timezone: "Europe/Berlin",
  });

  it("reads the config file named by MCP_VDIR_CONFIG exactly once into the settings", async () => {
    const path = join(dir, "cfg.json");
    await writeFile(
      path,
      serializeConfig({ calendars: { work: { path: "/cal/work", email: "me@work.com" } } }),
    );
    const s = await runOk(loadSettings(input({ MCP_VDIR_CONFIG: path })));
    expect(s).toMatchObject({
      calendars: { work: { path: "/cal/work", email: "me@work.com" } },
      configPath: path,
    });
  });

  it("falls back to XDG_CONFIG_HOME and then ~/.config", async () => {
    expect((await runOk(loadSettings(input({ XDG_CONFIG_HOME: "/xdg" })))).configPath).toBe(
      "/xdg/mcp-vdir.json",
    );
    expect((await runOk(loadSettings(input({})))).configPath).toBe(join(dir, ".config", "mcp-vdir.json"));
  });

  it("uses the defaults when there is no config file", async () => {
    const s = await runOk(loadSettings(input({ MCP_VDIR_CONFIG: join(dir, "missing.json") })));
    expect(s).toMatchObject({ calendars: {} });
    expect("defaultCalendar" in s).toBe(false);
  });

  it("reads the default calendar and the per-calendar settings from the file", async () => {
    const path = join(dir, "alarms.json");
    await writeFile(
      path,
      '{"defaultCalendar":"work","calendars":{"work":{"path":"/cal/work","email":"me@work.com","alarm":"1d"},"home":{"path":"/cal/home","alarm":"none"}}}',
    );
    const s = await runOk(loadSettings(input({ MCP_VDIR_CONFIG: path })));
    expect(s.defaultCalendar).toBe("work");
    expect(s.calendars).toEqual({
      work: { path: "/cal/work", email: "me@work.com", alarm: "1d" },
      home: { path: "/cal/home", alarm: "none" },
    });
  });

  it("rejects a 'khal' key in the file like any other unknown key", async () => {
    const path = join(dir, "old.json");
    await writeFile(path, '{"khal":"/opt/khal","calendars":{"work":{"path":"/cal/work"}}}');
    const e = await runFail(loadSettings(input({ MCP_VDIR_CONFIG: path })));
    expect(e.message).toContain("unknown config key 'khal'");
  });

  it("does not read any variable but the location of the config file", async () => {
    const path = join(dir, "bin.json");
    await writeFile(path, "{}");
    const s = await runOk(
      loadSettings(input({ MCP_VDIR_CONFIG: path, MCP_KHAL_BIN: "/opt/khal", MCP_KHAL_CONFIG: "/old.json" })),
    );
    expect(s).toEqual({
      calendars: {},
      configPath: path,
      configSource: "MCP_VDIR_CONFIG",
      configFound: true,
      timezone: "Europe/Berlin",
      cacheDir: join(dir, ".cache", "mcp-vdir"),
      cachePath: join(dir, ".cache", "mcp-vdir", "cache.sqlite"),
      cacheSource: "default",
      cacheWorkers: 2,
    });
  });

  it("carries the cache location and the worker count from the environment and the config", async () => {
    const path = join(dir, "cache.json");
    await writeFile(path, '{"cacheWorkers":5,"calendars":{"work":{"path":"/cal/work"}}}');
    const s = await runOk(
      loadSettings(input({ MCP_VDIR_CONFIG: ` ${path} `, XDG_CACHE_HOME: "/xdg-cache" })),
    );
    expect(s).toMatchObject({
      cacheDir: "/xdg-cache/mcp-vdir",
      cachePath: "/xdg-cache/mcp-vdir/cache.sqlite",
      cacheSource: "XDG_CACHE_HOME",
      cacheWorkers: 5,
    });
  });

  it("takes the cache location and the worker count from the environment over the file", async () => {
    const path = join(dir, "cache-env.json");
    await writeFile(path, '{"cacheWorkers":5,"calendars":{"work":{"path":"/cal/work"}}}');
    const s = await runOk(
      loadSettings(
        input({ MCP_VDIR_CONFIG: path, MCP_VDIR_CACHE_WORKERS: " 1 ", XDG_CACHE_HOME: "/elsewhere" }),
      ),
    );
    expect(s.cacheWorkers).toBe(1);
    expect(s.cacheDir).toBe("/elsewhere/mcp-vdir");
  });

  it("uses ~/.cache and 2 workers when nothing is set", async () => {
    const s = await runOk(loadSettings(input({})));
    expect(s).toMatchObject({
      cacheDir: join(dir, ".cache", "mcp-vdir"),
      cachePath: join(dir, ".cache", "mcp-vdir", "cache.sqlite"),
      cacheSource: "default",
      cacheWorkers: 2,
    });
    // an empty variable counts as unset
    expect(
      await runOk(loadSettings(input({ XDG_CACHE_HOME: "  ", MCP_VDIR_CACHE_WORKERS: "" }))),
    ).toMatchObject({
      cacheSource: "default",
      cacheWorkers: 2,
    });
  });

  it("reads the worker count from the file alone", async () => {
    const path = join(dir, "workers.json");
    await writeFile(path, '{"cacheWorkers":8,"calendars":{"work":{"path":"/cal/work"}}}');
    expect((await runOk(loadSettings(input({ MCP_VDIR_CONFIG: path })))).cacheWorkers).toBe(8);
  });

  it("takes the directory of XDG_CACHE_HOME without looking at the disk", async () => {
    const s = await runOk(loadSettings(input({ XDG_CACHE_HOME: join(dir, "never-created") })));
    expect(s.cacheDir).toBe(join(dir, "never-created", "mcp-vdir"));
  });

  it("refuses to start with a relative XDG_CACHE_HOME, reported with the other problems", async () => {
    const path = join(dir, "rel-cache.json");
    await writeFile(path, '{"cacheWorkers":0,"typo":1}');
    const e = await runFail(
      loadSettings({
        env: { XDG_CACHE_HOME: "relative", MCP_VDIR_CONFIG: path },
        home: dir,
        timezone: "Mars",
      }),
    );
    expect(e).toBeInstanceOf(InvalidInput);
    expect(e.message).toMatch(/^4 problems:/);
    for (const part of [
      'XDG_CACHE_HOME must be an absolute path, got "relative"',
      "host time zone must be a known IANA zone",
      "cacheWorkers must be a whole number from 1 to 8, got 0",
      "unknown config key 'typo'",
    ])
      expect(e.message).toContain(part);
  });

  it("reports a relative XDG_CACHE_HOME next to a relative XDG_CONFIG_HOME, without reading a file", async () => {
    const e = await runFail(loadSettings(input({ XDG_CACHE_HOME: "cache", XDG_CONFIG_HOME: "config" })));
    expect(e.message).toMatch(/^2 problems:/);
    expect(e.message).toContain('XDG_CACHE_HOME must be an absolute path, got "cache"');
    expect(e.message).toContain("XDG_CONFIG_HOME must be an absolute path");
  });

  it("refuses to start with a bad worker count from the environment, naming the variable", async () => {
    const e = await runFail(loadSettings(input({ MCP_VDIR_CACHE_WORKERS: "9" })));
    expect(e).toBeInstanceOf(InvalidInput);
    expect(e.message).toBe('MCP_VDIR_CACHE_WORKERS must be a whole number from 1 to 8, got "9"');
  });

  it.each([
    ['{"defaultCalendar":15}', /defaultCalendar must be a calendar name/],
    ['{"defaultCalendar":"  "}', /defaultCalendar has an empty calendar name/],
    ['{"defaultAlarm":"15m"}', /config key 'defaultAlarm' has been dropped/],
    ['{"typo":1}', /unknown config key 'typo'/],
    ['{"calendars":{"work":{"path":"/c/w","alarm":"soon"}}}', /calendars\.work\.alarm must be/],
    [
      '{"calendars":{"work":{"path":"/c/w","alarm":"1d"},"home":{"path":"/c/h","alarm":"-5m"}},"defaultCalendar":"work"}',
      /calendars\.home\.alarm must be/,
    ],
    ['{"calendars":{"work":{"path":"/c/w","email":"nope"}}}', /calendars\.work\.email is not a valid email/],
    ['{"calendars":{"work":{"email":"me@work.com"}}}', /calendars\.work\.path is required/],
    ['{"calendars":{"work":{"path":"relative/dir"}}}', /calendars\.work\.path must be an absolute path/],
    ['{"calendars":{"work":{"path":"~/cal"}}}', /calendars\.work\.path must be an absolute path/],
    ['{"calendars":{"work":{"path":"/c/w"},"home":{"path":"/c/w"}},"defaultCalendar":"work"}', /same path/],
    ['{"calendars":{"work":{"path":"/c/w"},"home":{"path":"/c/h"}}}', /several calendars are configured/],
    [
      '{"defaultCalendar":"nope","calendars":{"work":{"path":"/c/w"}}}',
      /not one of the configured calendars/,
    ],
    ['{"calendars":"15m"}', /calendars must be a JSON object/],
    ['{"calendars":{"work":"15m"}}', /calendars\.work must be an object/],
  ])("refuses to start with an invalid config: %s", async (content, message) => {
    const path = join(dir, "bad.json");
    await writeFile(path, content);
    const e = await runFail(loadSettings(input({ MCP_VDIR_CONFIG: path })));
    expect(e).toBeInstanceOf(InvalidInput);
    expect(e.message).toMatch(message);
  });

  it("records where the config path came from and whether the file exists", async () => {
    const present = join(dir, "present.json");
    await writeFile(present, "{}");
    const found = await runOk(loadSettings(input({ MCP_VDIR_CONFIG: present })));
    expect(found).toMatchObject({ configSource: "MCP_VDIR_CONFIG", configFound: true });
    const missing = await runOk(loadSettings(input({ MCP_VDIR_CONFIG: join(dir, "nope.json") })));
    expect(missing).toMatchObject({ configSource: "MCP_VDIR_CONFIG", configFound: false });
    expect(await runOk(loadSettings(input({ XDG_CONFIG_HOME: "/xdg" })))).toMatchObject({
      configSource: "XDG_CONFIG_HOME",
    });
    expect(await runOk(loadSettings(input({})))).toMatchObject({ configSource: "default" });
  });

  it("trims the environment variables it reads", async () => {
    const path = join(dir, "trim.json");
    await writeFile(path, "{}");
    const s = await runOk(loadSettings(input({ MCP_VDIR_CONFIG: `  ${path}\n` })));
    expect(s.configPath).toBe(path);
  });

  it.each([
    [{ MCP_VDIR_CONFIG: "relative/cfg.json" }, /MCP_VDIR_CONFIG must be an absolute path/],
    [{ XDG_CONFIG_HOME: "relative" }, /XDG_CONFIG_HOME must be an absolute path/],
  ])("refuses to start with an invalid environment: %j", async (env, message) => {
    const e = await runFail(loadSettings(input(env)));
    expect(e).toBeInstanceOf(InvalidInput);
    expect(e.message).toMatch(message);
  });

  it.each(["UTC", "Europe/Berlin", "America/New_York", "  Asia/Tokyo \n"])(
    "accepts the host time zone %j",
    async (zone) => {
      const s = await runOk(loadSettings({ ...input({}), timezone: zone }));
      expect(s.timezone).toBe(zone.trim());
    },
  );

  it.each(["", "   ", "Not/AZone", "Mars"])("refuses the host time zone %j", async (zone) => {
    const e = await runFail(loadSettings({ ...input({}), timezone: zone }));
    expect(e).toBeInstanceOf(InvalidInput);
    expect(e.message).toMatch(/host time zone must be a known IANA zone/);
  });

  it("reports the problems of the environment and of the config file together", async () => {
    const path = join(dir, "both.json");
    await writeFile(path, '{"typo":1,"defaultAlarm":"soon","calendars":{"work":{"alarm":"soon"}}}');
    const e = await runFail(
      loadSettings({ env: { MCP_VDIR_CONFIG: path }, home: dir, timezone: "Not/AZone" }),
    );
    expect(e.message).toMatch(/^5 problems:/);
    for (const part of [
      "host time zone must be a known IANA zone",
      "unknown config key 'typo'",
      "config key 'defaultAlarm' has been dropped",
      "calendars.work.alarm must be",
      "calendars.work.path is required",
    ])
      expect(e.message).toContain(part);
  });

  it("reports a bad location together with a bad time zone, without reading a file", async () => {
    const e = await runFail(
      loadSettings({ env: { MCP_VDIR_CONFIG: "rel.json" }, home: dir, timezone: "Mars" }),
    );
    expect(e.message).toMatch(/^2 problems:/);
    expect(e.message).toContain("MCP_VDIR_CONFIG must be an absolute path");
    expect(e.message).toContain("host time zone must be a known IANA zone");
  });

  it("fails on a corrupt config instead of starting with guesses", async () => {
    const path = join(dir, "corrupt.json");
    await writeFile(path, "{ not json");
    expect(await runFail(loadSettings(input({ MCP_VDIR_CONFIG: path })))).toBeInstanceOf(InvalidInput);
  });
});
