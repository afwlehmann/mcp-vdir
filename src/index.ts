#!/usr/bin/env node
// The process edge of the server: the only place that reads the environment, the home directory
// and the clock for the server. Everything below receives them as `Settings` / `ServerDeps`.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Effect } from "effect";
import { disabledCache, startCache } from "./cache/index.js";
import type { Cache } from "./cache/schema.js";
import { preflight } from "./preflight.js";
import { createServer } from "./server.js";
import { loadSettings, type Settings } from "./settings.js";
import { startupLine } from "./startup.js";

// stderr: stdout belongs to the MCP protocol
const log = (line: string): void => {
  console.error(line);
};

/**
 * The event cache of the server (derived from the calendar files, never their source): the one
 * the preflight found unusable is not started, and a server whose cache does not start runs
 * without it. Events are then read from the files directly.
 */
const cacheOf = async (settings: Settings): Promise<Cache> => {
  const problem = settings.cacheProblem;
  if (problem !== undefined) {
    log(`mcp-vdir: cache disabled (${problem}); events are read from the calendar files directly`);
    return disabledCache(settings);
  }
  try {
    return await startCache(settings, {
      workerUrl: new URL("./cache/workerMain.js", import.meta.url),
      log,
    });
  } catch (u) {
    log(
      `mcp-vdir: cache not started (${u instanceof Error ? u.message : "error"}); events are read from the calendar files directly`,
    );
    return disabledCache(settings);
  }
};

// load and validate the configuration, log it, then check it against the machine
const startup = Effect.gen(function* () {
  const settings = yield* loadSettings({
    env: process.env,
    home: homedir(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  log(startupLine(settings));
  return yield* preflight(settings);
});

const settings = await Effect.runPromise(
  Effect.match(startup, {
    onFailure: (e) => {
      log(`mcp-vdir cannot start: ${e._tag}: ${e.message}`);
      return undefined;
    },
    onSuccess: (s) => s,
  }),
);

if (settings === undefined) {
  process.exitCode = 1;
} else {
  const cache = await cacheOf(settings);
  const server = createServer(settings, { uid: randomUUID, now: () => new Date(), cache });
  // the cache's workers, timers and watchers end with the connection or a terminating signal
  let closing: Promise<void> | undefined;
  const shutdown = (): Promise<void> =>
    (closing ??= cache.close().then(
      () => undefined,
      () => undefined,
    ));
  server.server.onclose = () => void shutdown().then(() => process.exit());
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.on(signal, () => void shutdown().then(() => process.exit()));
  await server.connect(new StdioServerTransport());
}
