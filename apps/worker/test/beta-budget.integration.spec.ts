import { randomUUID } from "node:crypto";
import { loadEnvFile } from "node:process";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { createPostgresClient, migrateDatabase } from "@repo/adapters/database";
import {
  ActivateScout,
  ReviewSearchDraft,
  type ScoutAlerts,
} from "@repo/core/onboarding";
import { ManageScout } from "@repo/core/scouts";
import {
  PostgresScoutActivationUnitOfWork,
  NodeScoutActivationIdentity,
} from "@repo/adapters/onboarding";
import { PostgresScoutManagementRepository } from "@repo/adapters/scouts";
import { PostgresWebDiscoveryRepository } from "@repo/adapters/discovery";
import {
  DiscoverWeb,
  type DiscoveryLimits,
  type SearchCapability,
} from "@repo/core/discovery";
import {
  PostgresModelTokenBudgetRepository,
  PostgresScoutingRepository,
  PostgresDiscoveryIntentRepository,
  PostgresSourceRepository,
  modelTokenBudgetPolicies,
} from "@repo/adapters/scouting";
import { ScoutOpportunities } from "@repo/core/scouting";
import { DeliverOpportunityDigests } from "@repo/core/notifications";
import {
  createSmtpClient,
  PostgresOpportunityDeliveryRepository,
  ScoutEmailTemplates,
  SmtpEmailProvider,
} from "@repo/adapters/notifications";
import { posting, search } from "./fixtures/intelligence.js";

const alerts: ScoutAlerts = {
  frequency: "dashboard",
  timezone: "UTC",
  deliveryTime: "00:00",
  weekday: "Monday",
  promptAlerts: false,
  consent: false,
  consentVersion: "opportunity-alerts-v1",
};

describe.skipIf(process.env.SCOUTING_INTEGRATION !== "1")(
  "beta account admission, cadence and paid budgets",
  () => {
    let admin: ReturnType<typeof createPostgresClient>;
    let db: ReturnType<typeof createPostgresClient>;
    let anchor: string;
    const schema = `beta_budget_${randomUUID().replaceAll("-", "")}`;

    beforeAll(async () => {
      loadEnvFile(new URL("../../api/.env", import.meta.url));
      const url = new URL(process.env.DATABASE_URL!);
      url.pathname = "/scoutalert_test";
      admin = createPostgresClient(url.toString());
      await sql`CREATE SCHEMA ${sql.id(schema)}`.execute(admin);
      url.searchParams.set("options", `-c search_path=${schema}`);
      db = createPostgresClient(url.toString());
      await migrateDatabase(db, schema);
      anchor = (
        await sql<{
          day: string;
        }>`SELECT (now() AT TIME ZONE 'UTC')::date::text AS day`.execute(db)
      ).rows[0]!.day;
    });

    beforeEach(async () => {
      await sql`TRUNCATE users CASCADE`.execute(db);
      await sql`TRUNCATE beta_discovery_dispatch,intelligence_paid_reservations,intelligence_paid_budgets,intelligence_token_reservations,intelligence_token_days,intelligence_token_pacing,intelligence_token_demand`.execute(
        db,
      );
    });

    afterAll(async () => {
      await db?.destroy();
      await sql`DROP SCHEMA IF EXISTS ${sql.id(schema)} CASCADE`.execute(admin);
      await admin?.destroy();
    });

    /** Creates only synthetic owners in this suite's disposable schema. */
    async function owner() {
      const id = randomUUID();
      await db
        .insertInto("users")
        .values({ id, email: `${id}@scoutalert.test`, verified_at: new Date() })
        .execute();
      return id;
    }

    /** Opt in to additional saved scouts only when testing the separate beta active-scout limit. */
    function activation({ allowMultipleScouts = false } = {}) {
      return new ActivateScout(
        new ReviewSearchDraft(),
        new PostgresScoutActivationUnitOfWork(db),
        new NodeScoutActivationIdentity(),
        () => new Date(),
        {
          allowMultipleScouts,
          beta: { maximumAccounts: 50, activeScoutsPerAccount: 1 },
        },
      );
    }

    /** Creates a confirmed request with a reusable retry identity. */
    function input() {
      return { key: randomUUID(), search, alerts, confirmed: true as const };
    }

    /** A tiny base allowance forces synthetic calls through the real additional-money guard. No provider is constructed. */
    function paid(accountLimit?: number) {
      return new PostgresModelTokenBudgetRepository(
        db,
        1,
        modelTokenBudgetPolicies(0, 1, 0, undefined, undefined, {
          miniAccountTokens: accountLimit,
          paid: { anchor, miniMicrousd: 30_000_000, fullMicrousd: 0 },
        }),
      );
    }

    it("admits exactly 50 concurrent accounts and rejects the 51st without creating a scout or intent", async () => {
      const owners = await Promise.all(
        Array.from({ length: 51 }, () => owner()),
      );
      const attempts = await Promise.allSettled(
        owners.map((id) => activation().execute(id, "beta-test", input())),
      );
      expect(
        attempts.filter((item) => item.status === "fulfilled"),
      ).toHaveLength(50);
      expect(attempts.find((item) => item.status === "rejected")).toMatchObject(
        { reason: { code: "beta_full" } },
      );
      expect(
        (
          await sql<{
            count: number;
          }>`SELECT count(*)::integer AS count FROM scouts`.execute(db)
        ).rows[0]!.count,
      ).toBe(50);
    });

    it("keeps paused scouts in the saved limit and respects beta admission after opt-in", async () => {
      const id = await owner();
      const request = input();
      const scout = await activation().execute(id, "beta-test", request);
      expect((await activation().execute(id, "beta-test", request)).id).toBe(
        scout.id,
      );
      await expect(
        activation().execute(id, "beta-test", input()),
      ).rejects.toMatchObject({ code: "scout_limit" });
      const multiple = activation({ allowMultipleScouts: true });
      await expect(
        multiple.execute(id, "beta-test", input()),
      ).rejects.toMatchObject({ code: "active_scout_limit" });
      const manage = new ManageScout(
        new PostgresScoutManagementRepository(db),
        new ReviewSearchDraft(),
        () => new Date(),
        { maximumAccounts: 50, activeScoutsPerAccount: 1 },
      );
      await manage.execute(id, scout.id, {
        key: randomUUID(),
        version: 1,
        action: "pause",
      });
      await expect(
        activation().execute(id, "beta-test", input()),
      ).rejects.toMatchObject({ code: "scout_limit" });
      await multiple.execute(id, "beta-test", input());
      await expect(
        manage.execute(id, scout.id, {
          key: randomUUID(),
          version: 2,
          action: "resume",
        }),
      ).rejects.toMatchObject({ code: "active_scout_limit" });
      expect(
        (
          await sql<{
            count: number;
          }>`SELECT count(*)::integer AS count FROM beta_accounts`.execute(db)
        ).rows[0]!.count,
      ).toBe(1);
    });

    it("charges one deep search per owner window, preserving retries and blocking replacement/version bypasses", async () => {
      const ownerId = await owner();
      const scout = await activation().execute(ownerId, "beta-test", input());
      const web = new PostgresWebDiscoveryRepository(db, 1440);
      const request = {
        ownerId,
        scoutId: scout.id,
        version: 1,
        runId: randomUUID(),
      };
      expect(await web.admitSearch(request)).toBe(true);
      expect(await web.admitSearch(request)).toBe(true);
      expect(await web.admitSearch({ ...request, runId: randomUUID() })).toBe(
        false,
      );
      await sql`UPDATE scouts SET version=2 WHERE id=${scout.id}::uuid`.execute(
        db,
      );
      expect(
        await web.admitSearch({ ...request, version: 2, runId: randomUUID() }),
      ).toBe(false);
      await sql`UPDATE beta_discovery_windows SET started_at=now()-interval '24 hours 1 second'`.execute(
        db,
      );
      expect(
        await web.admitSearch({ ...request, version: 2, runId: randomUUID() }),
      ).toBe(true);
    });

    it("stagger-dispatches only two overdue scouts in a scheduler batch", async () => {
      for (let index = 0; index < 5; index++) {
        await activation().execute(await owner(), "beta-test", input());
      }
      await sql`UPDATE scouts SET discovery_requested_at=now()-interval '25 hours'`.execute(
        db,
      );
      // These initial searches were already served on the previous day.
      await sql`UPDATE outbox_events SET published_at=now()-interval '25 hours'`.execute(
        db,
      );
      expect(
        await new PostgresScoutingRepository(db, 1440, 2).reconcile(
          "beta-test",
          new Date(),
        ),
      ).toBe(2);
    });

    it.each([1, 3])(
      "queues one current search after the worker misses %i daily refreshes before dispatch",
      async (days) => {
        const scout = await activation().execute(await owner(), "home-worker", {
          ...input(),
          alerts: {
            ...alerts,
            timezone: "Africa/Lagos",
            deliveryTime: "08:00",
          },
        });
        const records = new PostgresScoutingRepository(db, 1440, 2);
        const intents = new PostgresDiscoveryIntentRepository(db);
        const [original] = await intents.claim();
        await intents.acknowledge(original!.id, original!.lease);
        const context = await records.begin(original!.request);
        await records.complete(context!, []);

        const firstDue = Date.parse("2026-11-25T07:00:00Z"); // 08:00 in Lagos.
        const previous = new Date(firstDue - 86_400_000);
        const returned = new Date(
          firstDue + (days - 1) * 86_400_000 + 2 * 3_600_000,
        );
        await sql`UPDATE outbox_events SET created_at=${previous},published_at=${previous} WHERE id=${original!.id}::uuid`.execute(
          db,
        );
        await sql`UPDATE scouts SET discovery_requested_at=${previous} WHERE id=${scout.id}::uuid`.execute(
          db,
        );
        expect(
          await records.reconcile("before-due", new Date(firstDue - 1)),
        ).toBe(0);

        const sweeps = await Promise.all([
          records.reconcile("resume-a", returned),
          records.reconcile("resume-b", returned),
        ]);
        expect(sweeps.reduce((sum, count) => sum + count, 0)).toBe(1);
        expect(await records.reconcile("check-again", returned)).toBe(0);
        const pending = await intents.claim();
        expect(pending).toHaveLength(1);
        expect(pending[0]!.id).not.toBe(original!.id);
        expect(pending[0]!.request.dispatchGeneration).toBeUndefined();
      },
    );

    it("closes interrupted searches after a multi-day outage and paces one fresh search per active scout", async () => {
      const records = new PostgresScoutingRepository(db, 1440, 2);
      const initial = new PostgresDiscoveryIntentRepository(db);
      for (let index = 0; index < 7; index++) {
        await activation().execute(await owner(), "home-worker", input());
      }

      // Two initial searches reached matching when the scheduler stopped.
      const originals = await initial.claim();
      expect(originals).toHaveLength(7);
      for (const event of originals) {
        await initial.acknowledge(event.id, event.lease);
      }
      for (const event of originals.slice(0, 2)) {
        expect(await records.begin(event.request)).not.toBeNull();
      }
      const outage = new Date(Date.now() - 13 * 86_400_000);
      await sql`UPDATE scouts SET discovery_requested_at=${outage}`.execute(db);
      await sql`UPDATE outbox_events SET created_at=${outage},published_at=${outage}`.execute(
        db,
      );
      await sql`UPDATE discovery_runs SET started_at=${outage}`.execute(db);

      const returned = new Date();
      for (const [tick, expected] of [2, 2, 2, 1, 0].entries()) {
        expect(await records.reconcile(`return-${tick}`, returned)).toBe(
          expected,
        );
      }
      expect(
        await db
          .selectFrom("discovery_runs")
          .select("status")
          .where("status", "=", "failed")
          .execute(),
      ).toHaveLength(2);

      const paced = new PostgresDiscoveryIntentRepository(db, {
        refreshMinutes: 1440,
        dispatchIntervalMinutes: 25,
      });
      const dispatched = new Set<string>();
      for (let slot = 0; slot < 7; slot++) {
        const fresh = await paced.claim();
        expect(fresh).toHaveLength(1);
        const event = fresh[0]!;
        expect(event.request.dispatchGeneration).toBeUndefined();
        dispatched.add(event.request.scoutId);
        await paced.acknowledge(event.id, event.lease);
        expect(await paced.claim()).toEqual([]);
        // Advance only the dispatch gate in this test's disposable schema.
        await sql`UPDATE beta_discovery_dispatch SET next_at=now()`.execute(db);
      }
      expect(dispatched.size).toBe(7);
      expect(await paced.claim()).toEqual([]);
    });

    it("recovers an 08:00 Lagos search at 10:00 and delivers one digest across repeat checks", async () => {
      const ownerId = await owner();
      const scout = await activation().execute(ownerId, "home-worker", {
        ...input(),
        alerts: {
          ...alerts,
          timezone: "Africa/Lagos",
          deliveryTime: "08:00",
          frequency: "daily",
          consent: true,
        },
      });
      const due = new Date("2026-11-25T07:00:00Z");
      const returned = new Date("2026-11-25T09:00:00Z");
      const records = new PostgresScoutingRepository(db, 1440, 2);
      const intents = new PostgresDiscoveryIntentRepository(db, {
        refreshMinutes: 1440,
        dispatchIntervalMinutes: 25,
      });
      const [first] = await intents.claim();
      await intents.acknowledge(first!.id, first!.lease);
      await sql`UPDATE outbox_events SET created_at=${due},published_at=${due} WHERE id=${first!.id}::uuid`.execute(
        db,
      );
      await sql`UPDATE scouts SET discovery_requested_at=${due} WHERE id=${scout.id}::uuid`.execute(
        db,
      );

      const web = new PostgresWebDiscoveryRepository(db, 1440);
      expect(await web.admitSearch(first!.request)).toBe(true);
      const interrupted = await records.begin(first!.request);
      expect(interrupted).not.toBeNull();
      await sql`UPDATE discovery_runs SET started_at=${due} WHERE id=${first!.id}::uuid`.execute(
        db,
      );
      const sweeps = await Promise.all([
        records.reconcile("return-1", returned),
        records.reconcile("return-2", returned),
      ]);
      expect(sweeps.reduce((sum, count) => sum + count, 0)).toBe(1);
      const [resumed] = await intents.claim();
      expect(resumed?.request).toEqual({
        ...first!.request,
        dispatchGeneration: 1,
      });
      await intents.acknowledge(resumed!.id, resumed!.lease);
      const matching = new ScoutOpportunities(records);
      expect(await records.begin(first!.request)).toBeNull();
      expect(await web.admitSearch(resumed!.request)).toBe(true);
      expect(
        await db.selectFrom("discovery_runs").select("id").execute(),
      ).toHaveLength(1);

      const sources = new PostgresSourceRepository(db);
      const now = new Date();
      const lease = await sources.claim(posting.source, now);
      await sources.publish(
        {
          source: posting.source,
          scope: "complete",
          checkedAt: now.toISOString(),
          postings: [posting],
        },
        lease!,
      );
      expect(await records.begin(resumed!.request)).not.toBeNull();
      await records.complete(interrupted!, []);
      await records.fail(first!.request);
      expect(await matching.execute(resumed!.request)).toBe("done");
      expect(
        await db
          .selectFrom("discovery_runs")
          .select(["status", "match_count", "dispatch_generation"])
          .executeTakeFirst(),
      ).toEqual({
        status: "completed",
        match_count: 1,
        dispatch_generation: 1,
      });

      const smtp = createSmtpClient({
        host: "127.0.0.1",
        port: Number(process.env.MAILPIT_SMTP_PORT ?? 1025),
        secure: false,
      });
      try {
        const delivery = new DeliverOpportunityDigests(
          new PostgresOpportunityDeliveryRepository(db, () => returned),
          new SmtpEmailProvider(smtp, {
            address: "no-reply@scoutalert.test",
            name: "ScoutAlert",
          }),
          new ScoutEmailTemplates("http://localhost:3030"),
          () => returned,
        );
        expect(await delivery.execute(returned)).toBe(1);
        expect(await records.reconcile("another-return", returned)).toBe(0);
        expect(await delivery.execute(returned)).toBe(0);
        const sent = await db
          .selectFrom("opportunity_deliveries")
          .select(["id", "status", "window_key"])
          .execute();
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({
          status: "accepted",
          window_key: "digest:Africa/Lagos:2026-11-25:08:00",
        });
        const inbox = new URL("http://127.0.0.1:8025/api/v1/search");
        inbox.searchParams.set(
          "query",
          `message-id:${sent[0]!.id}@scoutalert.test`,
        );
        const mail = (await fetch(inbox).then((response) =>
          response.json(),
        )) as { messages: unknown[] };
        expect(mail.messages).toHaveLength(1);
      } finally {
        smtp.close();
      }
    });

    it("keeps an unpublished search through downtime and skips past-day admissions, completed searches and paused scouts", async () => {
      const scout = await activation().execute(await owner(), "home-worker", {
        ...input(),
        alerts: { ...alerts, timezone: "Africa/Lagos" },
      });
      const records = new PostgresScoutingRepository(db, 1440, 2);
      const returned = new Date("2026-11-25T23:05:00Z"); // 00:05 the next day in Lagos.
      const earlier = new Date("2026-11-25T20:00:00Z");
      await sql`UPDATE scouts SET discovery_requested_at=${earlier}::timestamptz-interval '2 days'`.execute(
        db,
      );
      expect(await records.reconcile("still-queued", returned)).toBe(0);
      const intents = new PostgresDiscoveryIntentRepository(db);
      const [event] = await intents.claim();
      expect(event!.request.dispatchGeneration).toBeUndefined();
      await intents.acknowledge(event!.id, event!.lease);
      await sql`UPDATE outbox_events SET published_at=${earlier}`.execute(db);
      expect(await records.reconcile("past-day", returned)).toBe(0);
      const sameDay = new Date("2026-11-25T22:45:00Z"); // 23:45 in Lagos.
      await sql`UPDATE scouts SET status='paused' WHERE id=${scout.id}::uuid`.execute(
        db,
      );
      expect(await records.reconcile("paused", sameDay)).toBe(0);
      await sql`UPDATE scouts SET status='active' WHERE id=${scout.id}::uuid`.execute(
        db,
      );
      const context = await records.begin(event!.request);
      await records.complete(context!, []);
      expect(await records.reconcile("completed-empty", sameDay)).toBe(0);
      expect(await intents.claim()).toEqual([]);
    });

    it.each([
      ["+0130", "2026-11-25T20:00:00Z", "2026-11-25T22:45:00Z", 0],
      ["-02:00", "2026-11-25T23:30:00Z", "2026-11-26T00:30:00Z", 1],
      ["legacy-unknown", "2026-11-25T20:00:00Z", "2026-11-25T22:00:00Z", 1],
    ] as const)(
      "resolves the catch-up day for %s without stopping other scouts",
      async (timezone, startedAt, returnedAt, expected) => {
        const scout = await activation().execute(await owner(), "home-worker", {
          ...input(),
          alerts: { ...alerts, timezone },
        });
        const started = new Date(startedAt);
        await sql`UPDATE outbox_events SET published_at=${started} WHERE aggregate_id=${scout.id}::uuid`.execute(
          db,
        );
        await sql`UPDATE scouts SET discovery_requested_at=${started} WHERE id=${scout.id}::uuid`.execute(
          db,
        );
        const records = new PostgresScoutingRepository(db, 1440, 2);
        expect(await records.reconcile("reconnect", new Date(returnedAt))).toBe(
          expected,
        );
      },
    );

    it("recovers a search that never reached matching, even after a second same-day disconnection", async () => {
      await activation().execute(await owner(), "home-worker", input());
      const records = new PostgresScoutingRepository(db, 1440, 2);
      const intents = new PostgresDiscoveryIntentRepository(db);
      const [original] = await intents.claim();
      await intents.acknowledge(original!.id, original!.lease);
      const day = "2026-11-25";
      await sql`UPDATE outbox_events SET published_at=${new Date(day + "T08:00:00Z")}`.execute(
        db,
      );
      expect(
        await records.reconcile("at-09", new Date(day + "T09:00:00Z")),
      ).toBe(1);
      const [firstReturn] = await intents.claim();
      expect(firstReturn!.request).toEqual({
        ...original!.request,
        dispatchGeneration: 1,
      });
      await intents.acknowledge(firstReturn!.id, firstReturn!.lease);
      await sql`UPDATE outbox_events SET published_at=${new Date(day + "T09:00:00Z")}`.execute(
        db,
      );
      expect(
        await records.reconcile("at-23", new Date(day + "T23:00:00Z")),
      ).toBe(1);
      const [secondReturn] = await intents.claim();
      expect(secondReturn!.request).toEqual({
        ...original!.request,
        dispatchGeneration: 2,
      });
      expect(await records.begin(firstReturn!.request)).toBeNull();
      expect(await records.begin(secondReturn!.request)).not.toBeNull();
    });

    it.each([0, 4100])(
      "spaces concurrent dispatch after %i previous attempts and preserves the current slot on a lost acknowledgement",
      async (attempts) => {
        for (let index = 0; index < 3; index++) {
          await activation().execute(await owner(), "beta-test", input());
        }
        await sql`UPDATE outbox_events SET attempts=${attempts}`.execute(db);
        const relay = () =>
          new PostgresDiscoveryIntentRepository(db, {
            refreshMinutes: 1440,
            dispatchIntervalMinutes: 25,
          });
        const batches = await Promise.all([
          relay().claim(),
          relay().claim(),
          relay().claim(),
        ]);
        const claimed = batches.flat();
        expect(claimed).toHaveLength(1);
        expect(await relay().claim()).toHaveLength(0);
        await sql`UPDATE outbox_events SET lease_until=now()-interval '1 second' WHERE id=${claimed[0]!.id}::uuid`.execute(
          db,
        );
        const retried = await relay().claim();
        expect(retried.map((intent) => intent.id)).toEqual([claimed[0]!.id]);
        await relay().acknowledge(retried[0]!.id, retried[0]!.lease);
        await sql`UPDATE beta_discovery_dispatch SET next_at=now()-interval '1 second'`.execute(
          db,
        );
        const next = await relay().claim();
        expect(next).toHaveLength(1);
        expect(next[0]!.id).not.toBe(claimed[0]!.id);
      },
    );

    it("records a deferred deep search before any provider call and does not charge a disabled provider's window", async () => {
      const ownerId = await owner();
      const scout = await activation().execute(ownerId, "beta-test", input());
      const records = new PostgresWebDiscoveryRepository(db, 1440);
      const request = {
        ownerId,
        scoutId: scout.id,
        version: 1,
        runId: randomUUID(),
      };
      const limits: DiscoveryLimits = {
        dailySearchRequests: 100,
        dailySearchMicros: 1000000,
        dailyDocumentRequests: 100,
        maximumConcurrentSearches: 2,
        maximumDocuments: 4,
      };
      const capability: SearchCapability = {
        id: "synthetic-search",
        configuration: "beta-test",
        access: "public_index",
        language: "en",
        country: "us",
        requestCostMicros: 1000,
      };
      const documents = {
        read: async () => {
          throw new Error("unexpected document call");
        },
      };
      await new DiscoverWeb(records, documents, null, limits).execute(request);
      expect(
        (
          await sql<{
            count: number;
          }>`SELECT count(*)::integer AS count FROM beta_discovery_windows`.execute(
            db,
          )
        ).rows[0]!.count,
      ).toBe(0);
      expect(
        await records.admitSearch({ ...request, runId: randomUUID() }),
      ).toBe(true);
      const second = { ...request, runId: randomUUID() };
      const provider = {
        capability,
        search: async () => {
          throw new Error("unexpected search call");
        },
      };
      expect(
        await new DiscoverWeb(records, documents, provider, limits).execute(
          second,
        ),
      ).toBe("done");
      expect(
        (
          await sql`SELECT status,reason FROM web_discovery_cases WHERE id=${second.runId}::uuid`.execute(
            db,
          )
        ).rows[0],
      ).toMatchObject({
        status: "deferred",
        reason: "account_refresh_scheduled",
      });
    });

    it("shares fair turns by owner and excludes demand that cannot fit its account quota", async () => {
      const firstOwner = await owner();
      const secondOwner = await owner();
      const first = await activation().execute(
        firstOwner,
        "beta-test",
        input(),
      );
      const second = await activation().execute(
        secondOwner,
        "beta-test",
        input(),
      );
      const policies = modelTokenBudgetPolicies(
        250000,
        2400000,
        40000,
        { windowMinutes: 60, maintenancePercent: 30 },
        undefined,
        { miniAccountTokens: 10000 },
      );
      const repo = new PostgresModelTokenBudgetRepository(
        db,
        2650000,
        policies,
      );
      await repo.prepare("gpt-5.4-mini", 12000, "standard", "discovery", {
        scoutId: first.id,
        version: 1,
      });
      expect(
        await repo.reserve(
          "gpt-5.4-mini",
          1000,
          4000,
          "standard",
          "discovery",
          { scoutId: second.id, version: 1 },
        ),
      ).not.toBeNull();
      const demand = (
        await sql<{
          participant: string;
        }>`SELECT participant FROM intelligence_token_demand`.execute(db)
      ).rows;
      expect(demand.map((row) => row.participant)).toContain(firstOwner);
      expect(demand.map((row) => row.participant)).not.toContain(first.id);
    });

    it("does not refill paid credit just because the daily ledger rolls over", async () => {
      for (let index = 0; index < 3; index++) {
        expect(
          await paid().reserve("gpt-5.4-mini", 10000, 4000),
        ).not.toBeNull();
      }
      await sql`UPDATE intelligence_paid_reservations SET day=day-1`.execute(
        db,
      );
      expect(await paid().reserve("gpt-5.4-mini", 10000, 4000)).toBeNull();
      await sql`UPDATE intelligence_paid_budgets SET updated_at=now()-interval '1 hour'`.execute(
        db,
      );
      expect(await paid().reserve("gpt-5.4-mini", 10000, 4000)).not.toBeNull();
    });

    it("serializes paid bursts across aliases and restarts without raising the base token limit", async () => {
      const attempts = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          paid().reserve(
            index % 2 ? "gpt-5.4-mini" : "gpt-5.4-mini-2026-03-17",
            10000,
            4000,
          ),
        ),
      );
      expect(attempts.filter(Boolean)).toHaveLength(3);
      const report = await paid().snapshot("gpt-5.4-mini");
      expect(report).toMatchObject({
        dailyLimit: 1,
        reservedTokens: 0,
        remainingTokens: 1,
        paid: { dailyCommittedMicrousd: 76500, periodCommittedMicrousd: 76500 },
      });
      expect(await paid().reserve("gpt-5.4-mini", 10000, 4000)).toBeNull();
    });

    it("reconciles cached usage once and retains unknown charges", async () => {
      const repo = paid();
      const first = await repo.reserve("gpt-5.4-mini", 10000, 4000);
      const second = await repo.reserve("gpt-5.4-mini", 10000, 4000);
      const usage = {
        inputTokens: 10000,
        outputTokens: 100,
        cachedInputTokens: 5000,
      };
      await Promise.all([
        repo.settle(first!, usage),
        repo.settle(first!, usage),
      ]);
      await repo.settle(second!, null);
      await repo.settle(second!, usage);
      expect(
        (await repo.snapshot("gpt-5.4-mini")).paid?.dailyCommittedMicrousd,
      ).toBe(30075);
    });

    it("retains owner quotas across scout replacements, revisions and paid calls", async () => {
      const ownerId = await owner();
      const scout = await activation().execute(ownerId, "beta-test", input());
      const scope = { scoutId: scout.id, version: 1 };
      const repo = paid(20000);
      expect(
        await repo.reserve(
          "gpt-5.4-mini",
          10000,
          4000,
          "standard",
          "discovery",
          scope,
        ),
      ).not.toBeNull();
      const manage = new ManageScout(
        new PostgresScoutManagementRepository(db),
        new ReviewSearchDraft(),
        () => new Date(),
      );
      await manage.execute(ownerId, scout.id, {
        key: randomUUID(),
        version: 1,
        action: "pause",
      });
      const replacement = await activation({
        allowMultipleScouts: true,
      }).execute(ownerId, "beta-test", input());
      expect(
        await repo.reserve(
          "gpt-5.4-mini",
          10000,
          4000,
          "standard",
          "discovery",
          { scoutId: replacement.id, version: 1 },
        ),
      ).toBeNull();
      expect(
        (
          await repo.snapshot("gpt-5.4-mini", "standard", "discovery", {
            scoutId: replacement.id,
            version: 1,
          })
        ).account,
      ).toMatchObject({ remainingTokens: 6000 });
    });

    it("enforces both daily and 30-day money ceilings even after pacing credit refills", async () => {
      const id = await paid().reserve("gpt-5.4-mini", 10000, 4000);
      await sql`UPDATE intelligence_paid_reservations SET reserved_microusd=1000000 WHERE id=${id}::uuid`.execute(
        db,
      );
      await sql`UPDATE intelligence_paid_budgets SET updated_at=now()-interval '1 day'`.execute(
        db,
      );
      expect(await paid().reserve("gpt-5.4-mini", 100, 100)).toBeNull();
      await sql`UPDATE intelligence_paid_reservations SET reserved_microusd=30000000,day=day-1 WHERE id=${id}::uuid`.execute(
        db,
      );
      expect(await paid().reserve("gpt-5.4-mini", 100, 100)).toBeNull();
    });

    it("fails closed if the billing anchor changes and never lends paid money to audits", async () => {
      await paid().reserve("gpt-5.4-mini", 10000, 4000);
      expect(
        await paid().reserve("gpt-5.4-mini", 100, 100, "audit"),
      ).toBeNull();
      await sql`UPDATE intelligence_paid_budgets SET period_anchor=period_anchor-1`.execute(
        db,
      );
      await expect(paid().reserve("gpt-5.4-mini", 100, 100)).rejects.toThrow(
        "paid_budget_anchor_changed",
      );
    });
  },
);
