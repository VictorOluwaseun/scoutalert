// Standalone operational check. Use the installed worker's versions of its clients.
const { execFileSync } = require("node:child_process");
const { readFileSync, renameSync, writeFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { homedir, uptime } = require("node:os");
const { join } = require("node:path");
const { parseEnv } = require("node:util");

const timeout = 8_000;
const endpoints = [
  { name: "PostgreSQL", port: 15432, key: "DATABASE_URL", probe: postgres },
  { name: "Redis", port: 16379, key: "REDIS_URL", probe: redis },
  { name: "Temporal", port: 17233, key: "TEMPORAL_ADDRESS", probe: temporal },
];

/** Check an authenticated round trip through the database relay, even when TCP accepts a dead connection. */
async function postgres(url, { adapters }) {
  const { Client } = adapters("pg");
  const client = new Client({
    connectionString: url,
    application_name: "scoutalert-connection-check",
    connectionTimeoutMillis: timeout,
    query_timeout: timeout,
  });
  try {
    await client.connect();
    await client.query("SELECT 1");
  } finally {
    await client.end();
  }
}

/** Use one bounded Redis connection without retrying inside the driver. */
async function redis(url, { adapters }) {
  const { Redis } = adapters("ioredis");
  const client = new Redis(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    enableReadyCheck: false,
    retryStrategy: () => null,
    connectTimeout: timeout,
    commandTimeout: timeout,
  });
  // Failures are reported through the awaited operations without logging addresses or credentials.
  client.on("error", () => {});
  try {
    await client.connect();
    await client.ping();
  } finally {
    client.disconnect();
  }
}

/** Require Temporal's GetSystemInfo response at the configured endpoint. */
async function temporal(address, { worker }) {
  const { Connection } = worker("@temporalio/client");
  const connection = Connection.lazy({ address, connectTimeout: timeout });
  try {
    await connection.ensureConnected();
  } finally {
    await connection.close();
  }
}

/** Only the three existing local forwarding units are eligible for a reconnect. */
function forwarded(endpoint, value) {
  if (!value) {
    return false;
  }
  const address =
    endpoint.key === "TEMPORAL_ADDRESS" ? "http://" + value : value;
  const url = new URL(address);
  return (
    ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
    url.port === String(endpoint.port)
  );
}

/** Gate worker startup on native Temporal. Only the relay timer can repair forwarded routes. */
function shouldProbe(endpoint, value, recover) {
  const native =
    endpoint.key === "TEMPORAL_ADDRESS" && value === "127.0.0.1:7233";
  return (!recover && native) || forwarded(endpoint, value);
}

/** A server rejection proves the relay is responding. Cycling it cannot fix authorization or SQL errors. */
function connectionFailure(error) {
  if (error.name === "ReplyError" || error.severity) {
    return false;
  }
  return (
    [4, 14, "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE"].includes(
      error.code,
    ) ||
    /timeout|timed out|deadline|connection (?:is )?(?:closed|terminated)/i.test(
      error.message,
    )
  );
}

/** Identify the particular active Session Manager process so a newer connection never inherits stale failures. */
function invocation(unit) {
  const properties = execFileSync(
    "systemctl",
    [
      "--user",
      "show",
      unit,
      "-p",
      "ActiveState",
      "-p",
      "InvocationID",
      "-p",
      "UnitFileState",
    ],
    { encoding: "utf8", timeout: 4_000 },
  );
  const state = Object.fromEntries(
    properties
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
  return state.ActiveState === "active" && state.UnitFileState === "enabled"
    ? state.InvocationID
    : undefined;
}

/** Require three consecutive failures of the same session. Preserve the cooldown across unsuccessful reconnects. */
function nextFailure(previous, id, now) {
  const failures = previous?.id === id ? previous.failures + 1 : 1;
  const retryAt = previous?.retryAt ?? 0;
  const restart = failures >= 3 && now >= retryAt;
  return {
    restart,
    state: {
      id,
      failures: restart ? 0 : failures,
      retryAt: restart ? now + 600 : retryAt,
    },
  };
}

/** Check one route independently. A stopped service or manually replaced session is left alone. */
async function check(endpoint, value, clients, state, controls) {
  const { name, port } = endpoint;
  const unit = `scoutalert-forward@${port}.service`;
  const id = controls?.invocation(unit);
  try {
    await endpoint.probe(value, clients);
  } catch (error) {
    if (!controls) {
      console.error(`${name} unavailable during worker startup.`);
      return false;
    }
    if (!id || !connectionFailure(error)) {
      // The replacement can still be activating. Never shorten an outstanding cooldown.
      state[port] = { failures: 0, retryAt: state[port]?.retryAt ?? 0 };
      console.error(`${name} unavailable. No active relay fault confirmed.`);
      return false;
    }
    const result = nextFailure(state[port], id, controls.now());
    state[port] = result.state;
    if (result.restart && controls.invocation(unit) === id) {
      console.error(`${name} failed consecutive checks. Reconnecting ${unit}.`);
      controls.restart(unit);
      return false;
    }
    console.error(`${name} unavailable. Waiting for recovery.`);
    return false;
  }
  if (state[port]) {
    console.log(`${name} connection recovered.`);
    delete state[port];
  }
  return true;
}

/** Retire counters when a service moves off its relay, preserving other routes' cooldowns. */
function relayState(routes, previous) {
  const activePorts = new Set(routes.map((route) => String(route.port)));
  return Object.fromEntries(
    Object.entries(previous).filter(([port]) => activePorts.has(port)),
  );
}

/** Store only session IDs and retry counters. The private runtime directory is cleared at reboot. */
function readState(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
    return {};
  }
}

/** Run the boot readiness probe or one serialized systemd timer check. */
async function main() {
  const recover = process.argv[2] === "--recover";
  const settings = parseEnv(
    readFileSync(join(homedir(), ".config/scoutalert/worker.env"), "utf8"),
  );
  const worker = createRequire(join(process.cwd(), "package.json"));
  const clients = {
    worker,
    adapters: createRequire(worker.resolve("@repo/adapters/database")),
  };
  const routes = endpoints.filter((route) =>
    shouldProbe(route, settings[route.key], recover),
  );
  const file = recover
    ? join(process.env.RUNTIME_DIRECTORY, "checks.json")
    : undefined;
  const state = file ? relayState(routes, readState(file)) : {};
  const controls = recover
    ? {
        invocation,
        now: uptime,
        restart: (unit) =>
          execFileSync(
            "systemctl",
            ["--user", "--no-block", "try-restart", unit],
            { timeout: 4_000 },
          ),
      }
    : undefined;
  const results = await Promise.allSettled(
    routes.map((route) =>
      check(route, settings[route.key], clients, state, controls),
    ),
  );
  if (file) {
    writeFileSync(file + ".new", JSON.stringify(state), { mode: 0o600 });
    renameSync(file + ".new", file);
  }
  if (results.some((result) => result.status === "rejected")) {
    throw new Error("Probe failed");
  }
  // Match the worker bootstrap. Redis can reconnect in the background.
  if (
    !recover &&
    results.some(
      (result, index) => !result.value && routes[index].key !== "REDIS_URL",
    )
  ) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch(() => {
    console.error(
      "ScoutAlert connection check could not complete. Check installation and unit status.",
    );
    process.exitCode = 2;
  });
}

module.exports = { check, endpoints, forwarded, relayState, shouldProbe };
