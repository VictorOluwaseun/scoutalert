const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { createServer } = require("node:net");
const { test } = require("node:test");
const {
  check,
  endpoints,
  forwarded,
  relayState,
  shouldProbe,
} = require("./check-connections.cjs");

/** Supply an isolated session identity and clock. These controls never invoke systemd. */
function fixture() {
  const state = {};
  const restarts = [];
  const controls = {
    invocation: () => "session-A",
    now: () => 100,
    restart: (unit) => restarts.push(unit),
  };
  return { state, restarts, controls };
}

/** Simulate the observed failure with an active unit and no response. */
async function stalled() {
  throw new Error("Failed to connect before the deadline");
}

test("reconnects only a persistently stalled link and backs off until recovery", async () => {
  const { state, controls, restarts } = fixture();
  const [database, cache, scheduler] = endpoints;
  const sweep = async (probe) => {
    for (const endpoint of [database, cache, scheduler]) {
      const activity = endpoint === scheduler ? probe : async () => {};
      await check({ ...endpoint, probe: activity }, "", {}, state, controls);
    }
  };
  await sweep(stalled);
  await sweep(stalled);
  assert.deepEqual(restarts, []);
  await sweep(stalled);
  assert.deepEqual(restarts, ["scoutalert-forward@17233.service"]);
  controls.invocation = () => undefined;
  await sweep(stalled);
  controls.invocation = () => "session-B";
  await sweep(stalled);
  await sweep(stalled);
  await sweep(stalled);
  assert.equal(restarts.length, 1);
  controls.now = () => 701;
  await sweep(stalled);
  assert.equal(restarts.length, 2);
  await sweep(async () => {});
  assert.deepEqual(state, {});
});

test("resets failures on success, changed session, intentional stop and server rejection", async () => {
  const { state, controls, restarts } = fixture();
  const probe = (action = stalled) =>
    check({ ...endpoints[0], probe: action }, "", {}, state, controls);
  await probe();
  await probe();
  await probe(async () => {});
  await probe();
  await probe();
  controls.invocation = () => "session-B";
  await probe();
  await probe();
  await probe(async () => {
    throw Object.assign(new Error("statement timeout"), { severity: "ERROR" });
  });
  await probe();
  await probe();
  controls.invocation = () => undefined;
  await probe();
  assert.deepEqual(restarts, []);
  assert.equal(state[15432].failures, 0);
});

test("a repair racing another reconnect cannot restart the replacement session", async () => {
  const { state, controls, restarts } = fixture();
  const endpoint = { ...endpoints[1], probe: stalled };
  await check(endpoint, "", {}, state, controls);
  await check(endpoint, "", {}, state, controls);
  endpoint.probe = async () => {
    controls.invocation = () => "session-C";
    await stalled();
  };
  await check(endpoint, "", {}, state, controls);
  assert.deepEqual(restarts, []);
});

test("startup waits for native Temporal while relay recovery leaves it alone", () => {
  assert.equal(shouldProbe(endpoints[2], "127.0.0.1:7233", false), true);
  assert.equal(shouldProbe(endpoints[2], "127.0.0.1:7233", true), false);
  assert.equal(shouldProbe(endpoints[2], "127.0.0.1:17233", true), true);
});

test("moving Temporal home retires its failures and preserves AWS cooldowns", () => {
  const previous = {
    15432: { failures: 1, retryAt: 900 },
    16379: { failures: 0, retryAt: 400 },
    17233: { failures: 2, retryAt: 0 },
  };
  assert.deepEqual(relayState(endpoints.slice(0, 2), previous), {
    15432: previous[15432],
    16379: previous[16379],
  });
});

test("only configured loopback relay ports can be managed", () => {
  assert.equal(forwarded(endpoints[0], "postgres://127.0.0.1:15432/db"), true);
  assert.equal(forwarded(endpoints[1], "redis://localhost:16379"), true);
  assert.equal(forwarded(endpoints[1], undefined), false);
  assert.equal(forwarded(endpoints[2], "127.0.0.1:17233"), true);
  assert.equal(forwarded(endpoints[2], "127.0.0.1:7233"), false);
  assert.equal(forwarded(endpoints[2], "example.org:17233"), false);
});

test(
  "real clients detect listeners that accept TCP but never answer",
  { timeout: 22_000 },
  async (t) => {
    const sockets = new Set();
    const listener = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
    });
    await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      for (const socket of sockets) {
        socket.destroy();
      }
      listener.close();
    });
    const { state, controls, restarts } = fixture();
    const clients = {
      worker: createRequire(
        require.resolve("../../../apps/worker/package.json"),
      ),
      adapters: createRequire(
        require.resolve("../../../packages/adapters/package.json"),
      ),
    };
    const address = "127.0.0.1:" + listener.address().port;
    const values = [
      "postgres://test:test@" + address + "/test",
      "redis://" + address,
      address,
    ];
    const results = await Promise.all(
      endpoints.map((endpoint, index) =>
        check(endpoint, values[index], clients, state, controls),
      ),
    );
    assert.deepEqual(results, [false, false, false]);
    assert.ok(sockets.size >= 3);
    assert.deepEqual(Object.keys(state), ["15432", "16379", "17233"]);
    assert.deepEqual(restarts, []);
  },
);
