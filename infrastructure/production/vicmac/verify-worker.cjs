// Installed next to the PM2 launcher. Resolve every dependency from the candidate release.
const { createRequire } = require("node:module");
const { hostname } = require("node:os");
const { resolve } = require("node:path");
const wait = require("node:timers/promises").setTimeout;
const app = createRequire(resolve("package.json"));
const { Client, Connection } = app("@temporalio/client");
const queues = [
  "workflows",
  "sources",
  "web-discovery",
  "source-monitoring",
  "social-discovery",
  "matching",
  "research",
  "delivery",
  "private-mail",
];

/** Check native libraries, workflow exports, required schema and Chromium without starting any pollers. */
async function preflight() {
  const adapters = createRequire(app.resolve("@repo/adapters/database"));
  app("@temporalio/worker");
  const workflows = app("@repo/workflows/scouting");
  if (!workflows.scoutWorkflow || !workflows.maintenanceWorkflow) {
    throw new Error("Incomplete workflows");
  }
  const { Client: Database } = adapters("pg");
  const db = new Database({
    connectionString: process.env.DATABASE_URL,
    application_name: "scoutalert_release_check",
    connectionTimeoutMillis: 8000,
    query_timeout: 8000,
    options: "-c default_transaction_read_only=on",
  });
  try {
    await db.connect();
    await db.query(
      "SELECT follow_up_due_at, follow_up_delivery_id FROM opportunity_delivery_items LIMIT 0",
    );
  } finally {
    await db.end();
  }
  const browser = await adapters("playwright").chromium.launch({
    chromiumSandbox: true,
    headless: true,
    timeout: 15000,
  });
  try {
    const page = await browser.newPage();
    await page.setContent("<script>document.title='ready'</script>");
    if ((await page.title()) !== "ready") {
      throw new Error("Renderer unavailable");
    }
  } finally {
    await browser.close();
  }
}

/** Require a new scheduled maintenance run with both activities completed by the replacement PID. */
async function completedMaintenance(client, identity, since) {
  const schedule = await client.schedule
    .getHandle("scout-maintenance-v1")
    .describe();
  for (const action of schedule.info.recentActions.slice(-3).reverse()) {
    if (action.takenAt.getTime() < since) {
      continue;
    }
    const workflow = action.action.workflow;
    const handle = client.workflow.getHandle(
      workflow.workflowId,
      workflow.firstExecutionRunId,
    );
    if ((await handle.describe()).status.name !== "COMPLETED") {
      continue;
    }
    const { events } = await handle.fetchHistory();
    const activities = new Map();
    const completed = new Set();
    for (const event of events) {
      const scheduled = event.activityTaskScheduledEventAttributes;
      if (scheduled) {
        activities.set(String(event.eventId), scheduled.activityType.name);
      }
      const done = event.activityTaskCompletedEventAttributes;
      if (done?.identity === identity) {
        completed.add(activities.get(String(done.scheduledEventId)));
      }
    }
    if (completed.has("reconcile") && completed.has("deliverDigests")) {
      return true;
    }
  }
  return false;
}

/** Ignore stale pollers from the previous release, even if the machine reused its PID. */
async function verifyPolling(connection, namespace, pid, since) {
  const client = new Client({ connection, namespace });
  const identity = String(pid) + "@" + hostname();
  const deadline = Date.now() + 155000;
  const pending = new Set(queues);
  while (Date.now() < deadline) {
    const ready = await connection.withDeadline(
      Date.now() + 12000,
      async () => {
        await Promise.all(
          Array.from(pending, async (name) => {
            const result = await connection.workflowService.describeTaskQueue({
              namespace,
              taskQueue: { name: "scout-" + name + "-v1" },
              taskQueueType: name === "workflows" ? 1 : 2,
            });
            if (
              result.pollers.some(
                (p) =>
                  p.identity === identity &&
                  Number(p.lastAccessTime.seconds) >= Math.floor(since / 1000),
              )
            ) {
              pending.delete(name);
            }
          }),
        );
        return (
          pending.size === 0 &&
          (await completedMaintenance(client, identity, since))
        );
      },
    );
    if (ready) {
      console.log(
        "All nine queues, reconciliation and scheduled delivery verified for PID",
        pid,
      );
      return;
    }
    await wait(5000);
  }
  throw new Error("No fresh maintenance proof");
}

/** Exit 75 defers the release while a scout search is running. Connection errors fail closed. */
async function main() {
  const [mode, pid, since] = process.argv.slice(2);
  if (mode === "preflight") {
    return preflight();
  }
  const namespace = process.env.TEMPORAL_NAMESPACE;
  const connection = await Connection.connect({
    address: process.env.TEMPORAL_ADDRESS,
    connectTimeout: 8000,
  });
  try {
    if (mode === "idle") {
      const running = await connection.withDeadline(Date.now() + 10000, () =>
        connection.workflowService.listWorkflowExecutions({
          namespace,
          pageSize: 1,
          query:
            "WorkflowType = 'scoutWorkflow' AND ExecutionStatus = 'Running'",
        }),
      );
      process.exitCode = running.executions.length ? 75 : 0;
      return;
    }
    if (
      mode !== "ready" ||
      !Number.isSafeInteger(Number(pid)) ||
      !Number.isFinite(Number(since))
    ) {
      throw new Error("Invalid verification mode");
    }
    await verifyPolling(connection, namespace, pid, Number(since));
  } finally {
    await connection.close();
  }
}

main().catch(() => {
  console.error("ScoutAlert worker verification failed:", process.argv[2]);
  process.exitCode = 1;
});
