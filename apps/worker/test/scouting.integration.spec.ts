import { randomUUID } from "node:crypto";
import { loadEnvFile } from "node:process";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { createPostgresClient, migrateDatabase } from "@repo/adapters/database";
import { PostgresOpportunityFeedbackRepository } from "@repo/adapters/scouts";
import {
  PostgresScoutActivationUnitOfWork,
  NodeScoutActivationIdentity,
} from "@repo/adapters/onboarding";
import {
  PostgresSourceRepository,
  PostgresScoutingRepository,
  PostgresDiscoveryIntentRepository,
  PostgresOpportunityCatalogRepository,
} from "@repo/adapters/scouting";
import {
  PostgresOpportunityDeliveryRepository,
  createSmtpClient,
  SmtpEmailProvider,
  ScoutEmailTemplates,
} from "@repo/adapters/notifications";
import {
  ActivateScout,
  ReviewSearchDraft,
  type SearchDraft,
  type ScoutAlerts,
} from "@repo/core/onboarding";
import {
  ScoutOpportunities,
  type Posting,
  type ScoutRunRequest,
} from "@repo/core/scouting";
import {
  DeliverOpportunityDigests,
  digestWindow,
  EmailProvider,
  EmailSubmissionError,
} from "@repo/core/notifications";
import { sql } from "kysely";

const enabled = process.env.SCOUTING_INTEGRATION === "1";
const search: SearchDraft = {
  goal: "Find remote product design jobs",
  category: "employment",
  target: "Product designer",
  name: "Design scout",
  arrangement: "remote",
  arrangementRequired: true,
  residence: "Lagos",
  workLocations: "Remote worldwide",
  background: "Product design experience",
  minimumPay: "",
  currency: "USD",
  payPeriod: "year",
  unknownEligibility: "review",
  undisclosedPay: "include",
};
const alerts: ScoutAlerts = {
  frequency: "daily",
  timezone: "UTC",
  deliveryTime: "00:00",
  weekday: "Monday",
  promptAlerts: false,
  consent: true,
  consentVersion: "opportunity-alerts-v1",
};
const posting: Posting = {
  id: "example:1",
  source: "example",
  externalId: "1",
  familyId: "example:100",
  company: "Example",
  title: "Product Designer",
  location: "Remote",
  url: "https://example.com/job",
  text: "Product design opportunity",
  sourceUpdatedAt: "2026-10-01T00:00:00Z",
  fingerprint: "version-1",
  version: 1,
};

/** Simulates a provider whose acceptance acknowledgement is lost, to exercise the no-blind-resend rule. */
class AmbiguousEmail extends EmailProvider {
  calls = 0;

  /** Records an external attempt then reports ambiguity, never certainty of rejection. */
  async send(): Promise<never> {
    this.calls++;
    throw new EmailSubmissionError("unknown");
  }
}

describe.skipIf(!enabled)(
  "scouting transactions in an isolated test schema",
  () => {
    let admin: ReturnType<typeof createPostgresClient>;
    let db: ReturnType<typeof createPostgresClient>;
    let activation: ActivateScout;
    let sources: PostgresSourceRepository;
    let records: PostgresScoutingRepository;
    let matching: ScoutOpportunities;
    const schema = `scouting_${randomUUID().replaceAll("-", "")}`;

    beforeAll(async () => {
      loadEnvFile(new URL("../../api/.env", import.meta.url));
      const url = new URL(process.env.DATABASE_URL!);
      url.pathname = "/scoutalert_test";
      admin = createPostgresClient(url.toString());
      await sql`CREATE SCHEMA ${sql.id(schema)}`.execute(admin);
      url.searchParams.set("options", `-c search_path=${schema}`);
      db = createPostgresClient(url.toString());
      await migrateDatabase(db, schema);
      activation = new ActivateScout(
        new ReviewSearchDraft(),
        new PostgresScoutActivationUnitOfWork(db),
        new NodeScoutActivationIdentity(),
        () => new Date(),
        { allowMultipleScouts: true },
      );
      sources = new PostgresSourceRepository(db);
      records = new PostgresScoutingRepository(db);
      matching = new ScoutOpportunities(records);
    });
    afterAll(async () => {
      await db?.destroy();

      if (admin && /^scouting_[a-f0-9]{32}$/.test(schema)) {
        await sql`DROP SCHEMA ${sql.id(schema)} CASCADE`.execute(admin);
      }

      await admin?.destroy();
    });

    /** Creates a verified synthetic owner and a real confirmed activation in this suite's private schema. */
    async function fixture(count = 1, draft = search, choices = alerts) {
      const ownerId = randomUUID();
      await db
        .insertInto("users")
        .values({
          id: ownerId,
          email: `scouting-${ownerId}@scoutalert.test`,
          verified_at: new Date(),
        })
        .execute();
      const scouts = [];

      for (let index = 0; index < count; index++) {
        scouts.push(
          await activation.execute(ownerId, "synthetic-browser", {
            key: randomUUID(),
            search: { ...draft, name: `Design scout ${index + 1}` },
            alerts: choices,
            confirmed: true,
          }),
        );
      }

      return { ownerId, scouts };
    }

    /** Publishes one complete synthetic public snapshot through the same source lease as production. */
    async function snapshot(postings = [posting]) {
      await sql`UPDATE opportunity_sources SET checked_at=NULL WHERE id='example'`.execute(
        db,
      );
      const now = new Date();
      const lease = await sources.claim("example", now);
      expect(lease).not.toBeNull();
      await sources.publish(
        { source: "example", checkedAt: now.toISOString(), postings },
        lease!,
      );
    }

    /** Runs the real matching use case under a distinct logical identity. */
    async function run(
      ownerId: string,
      scoutId: string,
      version = 1,
    ): Promise<ScoutRunRequest> {
      const request = { ownerId, scoutId, version, runId: randomUUID() };
      expect(await matching.execute(request)).toBe("done");

      return request;
    }

    it("shares meaningful evidence versions, protects refresh leases, and retains postings during outages", async () => {
      await snapshot();
      expect(await sources.claim("example", new Date())).toBeNull();
      await snapshot();
      const unchanged = await sql<{
        version: number;
      }>`SELECT version FROM opportunity_postings WHERE id='example:1'`.execute(
        db,
      );
      expect(unchanged.rows[0]?.version).toBe(1);
      await snapshot([
        {
          ...posting,
          title: "Senior Product Designer",
          fingerprint: "version-2",
        },
      ]);
      expect(
        (
          await sql<{
            count: string;
          }>`SELECT count(*) FROM opportunity_evidence WHERE posting_id='example:1'`.execute(
            db,
          )
        ).rows[0]?.count,
      ).toBe("2");
      await sql`UPDATE opportunity_sources SET checked_at=NULL WHERE id='example'`.execute(
        db,
      );
      const lease = await sources.claim("example", new Date());
      await sources.fail("example", lease!);
      expect(
        (
          await sql<{
            open: boolean;
          }>`SELECT open FROM opportunity_postings WHERE id='example:1'`.execute(
            db,
          )
        ).rows[0]?.open,
      ).toBe(true);
      await expect(
        sources.publish(
          {
            source: "example",
            checkedAt: new Date().toISOString(),
            postings: [],
          },
          lease!,
        ),
      ).rejects.toThrow("source_lease_expired");
      await snapshot([]);
      expect(
        (
          await sql<{
            open: boolean;
          }>`SELECT open FROM opportunity_postings WHERE id='example:1'`.execute(
            db,
          )
        ).rows[0]?.open,
      ).toBe(false);
    });

    it("rolls back earlier import batches when a later row fails and records complete closures on retry", async () => {
      const source = `atomic-${randomUUID()}`;
      const now = new Date();
      const old = {
        ...posting,
        source,
        id: `${source}:old`,
        externalId: "old",
        familyId: `${source}:old`,
      };
      const firstLease = await sources.claim(source, now);
      const oldCheckedAt = new Date(now.getTime() - 10 * 60_000).toISOString();
      await sources.publish(
        { source, checkedAt: oldCheckedAt, postings: [old] },
        firstLease!,
      );
      const lease = await sources.claim(source, new Date());
      const postings = Array.from({ length: 501 }, (_, index) => ({
        ...posting,
        source,
        id: `${source}:${index}`,
        externalId: String(index),
        familyId: `${source}:${index}`,
      }));
      const invalid = [...postings];
      invalid[500] = { ...invalid[500]!, sourceUpdatedAt: "invalid-date" };
      await expect(
        sources.publish(
          { source, checkedAt: now.toISOString(), postings: invalid },
          lease!,
        ),
      ).rejects.toThrow();
      expect(
        (
          await sql<{
            id: string;
            open: boolean;
          }>`SELECT id,open FROM opportunity_postings WHERE source_id=${source}`.execute(
            db,
          )
        ).rows,
      ).toEqual([{ id: old.id, open: true }]);
      expect(
        (
          await sql<{
            count: number;
          }>`SELECT count(*)::int AS count FROM opportunity_evidence e JOIN opportunity_postings p ON p.id=e.posting_id WHERE p.source_id=${source}`.execute(
            db,
          )
        ).rows[0]!.count,
      ).toBe(1);
      await expect(
        sources.publish(
          {
            source,
            checkedAt: now.toISOString(),
            postings: [...postings, postings[0]!],
          },
          lease!,
        ),
      ).rejects.toThrow("invalid_source_snapshot");
      await sources.publish(
        { source, checkedAt: now.toISOString(), postings },
        lease!,
      );
      expect(
        (
          await sql<{
            count: number;
          }>`SELECT count(*)::int AS count FROM opportunity_postings WHERE source_id=${source} AND open`.execute(
            db,
          )
        ).rows[0]!.count,
      ).toBe(501);
      expect(
        (
          await sql<{
            version: number;
            open: boolean;
          }>`SELECT version,open FROM opportunity_postings WHERE id=${old.id}`.execute(
            db,
          )
        ).rows[0],
      ).toEqual({ version: 2, open: false });
      expect(
        (
          await sql<{
            count: number;
          }>`SELECT count(*)::int AS count FROM opportunity_evidence e JOIN opportunity_postings p ON p.id=e.posting_id WHERE p.source_id=${source}`.execute(
            db,
          )
        ).rows[0]!.count,
      ).toBe(503);
      // This suite intentionally shares a schema; remove only the new load fixture before later matching scenarios.
      await sql`DELETE FROM opportunity_evidence WHERE posting_id IN (SELECT id FROM opportunity_postings WHERE source_id=${source})`.execute(
        db,
      );
      await sql`DELETE FROM opportunity_postings WHERE source_id=${source}`.execute(
        db,
      );
      await sql`DELETE FROM opportunity_sources WHERE id=${source}`.execute(db);
    });

    it("recovers dispatch leases, scopes results to owners, and rejects stale revisions at publication", async () => {
      await snapshot();
      const { ownerId, scouts } = await fixture();
      const scout = scouts[0]!;
      const intents = new PostgresDiscoveryIntentRepository(db);
      const first = await intents.claim();
      expect(first.length).toBeGreaterThan(0);
      expect(await intents.claim()).toEqual([]);
      await sql`UPDATE outbox_events SET lease_until=now()-interval '1 minute' WHERE id=${first[0]!.id}::uuid`.execute(
        db,
      );
      const recovered = await intents.claim();
      expect(recovered[0]?.id).toBe(first[0]?.id);
      await intents.acknowledge(first[0]!.id, first[0]!.lease);
      expect(
        (
          await db
            .selectFrom("outbox_events")
            .select("published_at")
            .where("id", "=", first[0]!.id)
            .executeTakeFirst()
        )?.published_at,
      ).toBeNull();
      await intents.acknowledge(recovered[0]!.id, recovered[0]!.lease);
      const request = await run(ownerId, scout.id);
      expect(await matching.execute(request)).toBe("done");
      const catalog = new PostgresOpportunityCatalogRepository(db);
      expect(await catalog.list(ownerId)).toHaveLength(1);
      expect(await catalog.list(randomUUID())).toEqual([]);
      const next = { ...request, runId: randomUUID() };
      const context = await records.begin(next);
      await sql`UPDATE scouts SET version=2 WHERE id=${scout.id}::uuid`.execute(
        db,
      );
      await records.complete(context!, []);
      expect(await catalog.list(ownerId)).toEqual([]);
      expect(
        await records.begin({ ...request, runId: randomUUID() }),
      ).toBeNull();
    });

    it("rejects changed evidence and waits for category-specific source evidence", async () => {
      await snapshot();
      const { ownerId, scouts } = await fixture();
      const request = {
        ownerId,
        scoutId: scouts[0]!.id,
        version: 1,
        runId: randomUUID(),
      };
      const context = await records.begin(request);
      const captured = (await records.candidates(context!))![0]!;
      await snapshot([
        { ...posting, fingerprint: "changed-during-assessment" },
      ]);
      await expect(
        records.complete(context!, [
          {
            posting: captured,
            assessment: {
              policy: "evidence-v1",
              reasons: ["Title"],
              uncertainties: ["Review"],
              rank: 2,
            },
          },
        ]),
      ).rejects.toThrow("evidence_changed");
      const service = await fixture(1, {
        ...search,
        category: "services",
        payPeriod: "project",
      });
      expect(
        await matching.execute({
          ownerId: service.ownerId,
          scoutId: service.scouts[0]!.id,
          version: 1,
          runId: randomUUID(),
        }),
      ).toBe("waiting");
      expect(
        (
          await db
            .selectFrom("scouts")
            .select("discovery_status")
            .where("id", "=", service.scouts[0]!.id)
            .executeTakeFirst()
        )?.discovery_status,
      ).toBe("searching");
    });

    it("groups overlapping scouts started with daily alerts and sends one digest to Mailpit", async () => {
      await snapshot();
      const { ownerId, scouts } = await fixture(2, search, {
        ...alerts,
        consentVersion: "opportunity-alerts-v2",
      });

      for (const scout of scouts) {
        await run(ownerId, scout.id);
      }

      const ledger = new PostgresOpportunityDeliveryRepository(db);
      const smtp = createSmtpClient({
        host: "127.0.0.1",
        port: Number(process.env.MAILPIT_SMTP_PORT ?? 1025),
        secure: false,
      });
      const delivery = new DeliverOpportunityDigests(
        ledger,
        new SmtpEmailProvider(smtp, {
          address: "no-reply@scoutalert.test",
          name: "ScoutAlert",
        }),
        new ScoutEmailTemplates("http://localhost:3030"),
      );

      try {
        await delivery.execute(new Date());
        await delivery.execute(new Date());
        await delivery.execute(new Date());
        const rows = await sql<{
          id: string;
          status: string;
          contents: { opportunities: { scouts: string[] }[] };
        }>`SELECT id,status,contents FROM opportunity_deliveries WHERE owner_id=${ownerId}::uuid`.execute(
          db,
        );
        expect(rows.rows).toHaveLength(1);
        expect(rows.rows[0]!.status).toBe("accepted");
        expect(rows.rows[0]!.contents.opportunities[0]!.scouts).toHaveLength(2);
        const query = new URL("http://127.0.0.1:8025/api/v1/search");
        query.searchParams.set(
          "query",
          `message-id:${rows.rows[0]!.id}@scoutalert.test`,
        );
        const captured = (await fetch(query).then((response) =>
          response.json(),
        )) as { messages: { ID: string }[] };
        expect(captured.messages).toHaveLength(1);
        const contents = (await fetch(
          `http://127.0.0.1:8025/api/v1/message/${captured.messages[0]!.ID}`,
        ).then((response) => response.json())) as {
          HTML: string;
          Text: string;
        };
        expect(contents.HTML).toContain("opportunity worth a look.");
        expect(contents.HTML).toContain("Manage alerts");
        expect(contents.Text).toContain(
          "Manage alerts: http://localhost:3030/dashboard/scouts",
        );
      } finally {
        smtp.close();
      }
    });

    it("emails new matches before the digest, deduplicates simultaneous triggers and sends later matches the same day", async () => {
      const { ownerId, scouts } = await fixture(2, search, {
        ...alerts,
        deliveryTime: "08:00",
        immediateAlerts: true,
        consentVersion: "opportunity-alerts-v3",
      });
      const beforeDigest = new Date();
      beforeDigest.setUTCHours(3, 0, 0, 0);
      let clock = beforeDigest;
      const smtp = createSmtpClient({
        host: "127.0.0.1",
        port: Number(process.env.MAILPIT_SMTP_PORT ?? 1025),
        secure: false,
      });
      const ledger = new PostgresOpportunityDeliveryRepository(db, () => clock);
      const delivery = new DeliverOpportunityDigests(
        ledger,
        new SmtpEmailProvider(smtp, {
          address: "no-reply@scoutalert.test",
          name: "ScoutAlert",
        }),
        new ScoutEmailTemplates("http://localhost:3030"),
        () => clock,
      );
      try {
        await snapshot();
        for (const scout of scouts) {
          await run(ownerId, scout.id);
        }
        const attempts = await Promise.all([
          delivery.execute(clock, ownerId),
          delivery.execute(clock, ownerId),
        ]);
        expect(attempts.sort()).toEqual([0, 1]);
        clock = new Date(beforeDigest.getTime() + 6 * 3_600_000);
        await sql`UPDATE delivery_scan_cursor SET after_owner=NULL WHERE id=1`.execute(
          db,
        );
        await delivery.execute(clock);
        const second = {
          ...posting,
          id: "example:second",
          externalId: "second",
          familyId: "example:second",
          url: "https://example.com/second",
          title: "Senior Product Designer",
        };
        await snapshot([posting, second]);
        await run(ownerId, scouts[0]!.id);
        expect(await delivery.execute(clock, ownerId)).toBe(1);
        expect(await delivery.execute(clock, ownerId)).toBe(0);
        const sent = await db
          .selectFrom("opportunity_deliveries")
          .select(["window_key", "status"])
          .where("owner_id", "=", ownerId)
          .execute();
        expect(sent).toHaveLength(2);
        for (const message of sent) {
          expect(message.window_key).toMatch(/^immediate:/);
          expect(message.status).toBe("accepted");
        }
        const inbox = new URL("http://127.0.0.1:8025/api/v1/search");
        inbox.searchParams.set(
          "query",
          `to:scouting-${ownerId}@scoutalert.test`,
        );
        const captured = (await fetch(inbox).then((response) =>
          response.json(),
        )) as { messages: { Subject: string }[] };
        expect(captured.messages.map((message) => message.Subject)).toEqual([
          "ScoutAlert: 1 new opportunity to review",
          "ScoutAlert: 1 new opportunity to review",
        ]);
      } finally {
        smtp.close();
      }
    });

    it("leaves a rejected immediate batch for the digest and blocks delivery after an opt-out", async () => {
      await snapshot();
      const choices: ScoutAlerts = {
        ...alerts,
        immediateAlerts: true,
        consentVersion: "opportunity-alerts-v3",
      };
      const { ownerId, scouts } = await fixture(1, search, choices);
      await run(ownerId, scouts[0]!.id);
      const now = new Date();
      const ledger = new PostgresOpportunityDeliveryRepository(db, () => now);
      const candidates = await ledger.candidates(ownerId);
      const first = await ledger.prepare(ownerId, "immediate", candidates);
      expect(first).not.toBeNull();
      await ledger.finish(first!.id, "rejected");
      expect(await ledger.prepare(ownerId, "immediate", candidates)).toBeNull();
      const digest = await ledger.prepare(
        ownerId,
        digestWindow(choices, now)!,
        candidates,
      );
      expect(digest?.opportunities.map((item) => item.id)).toEqual([
        posting.id,
      ]);
      await ledger.finish(digest!.id, "rejected");

      const other = await fixture(1, search, choices);
      await run(other.ownerId, other.scouts[0]!.id);
      const pending = await ledger.candidates(other.ownerId);
      expect(pending).toHaveLength(1);
      await db
        .updateTable("notification_preferences")
        .set({
          preferences: {
            ...choices,
            frequency: "dashboard",
            consent: false,
            immediateAlerts: false,
          },
          email_enabled: false,
          version: 2,
        })
        .where("owner_id", "=", other.ownerId)
        .execute();
      expect(
        await ledger.prepare(other.ownerId, "immediate", pending),
      ).toBeNull();
    });

    it.each([60, 120])(
      "paces automatic rediscovery at %i minutes while keeping explicit activation immediate",
      async (minutes) => {
        const { ownerId, scouts } = await fixture();
        const scout = scouts[0]!;
        const paced = new PostgresScoutingRepository(db, minutes);
        const initial = await db
          .selectFrom("outbox_events")
          .select("id")
          .where("aggregate_id", "=", scout.id)
          .execute();
        expect(initial).toHaveLength(1);
        // A normal refresh follows the completed initial search.
        const context = await records.begin({
          ownerId,
          scoutId: scout.id,
          version: 1,
          runId: initial[0]!.id,
        });
        await records.complete(context!, []);
        await sql`UPDATE outbox_events SET published_at=now()-make_interval(mins=>${minutes + 1}) WHERE id=${initial[0]!.id}::uuid`.execute(
          db,
        );
        await sql`UPDATE scouts SET discovery_requested_at=now()-make_interval(mins=>${minutes - 1}) WHERE id=${scout.id}::uuid`.execute(
          db,
        );
        await paced.reconcile(randomUUID(), new Date());
        expect(
          await db
            .selectFrom("outbox_events")
            .select("id")
            .where("aggregate_id", "=", scout.id)
            .where("event_type", "=", "scout.refresh_requested")
            .execute(),
        ).toHaveLength(0);
        await sql`UPDATE scouts SET discovery_requested_at=now()-make_interval(mins=>${minutes + 1}) WHERE id=${scout.id}::uuid`.execute(
          db,
        );
        await Promise.all([
          paced.reconcile(randomUUID(), new Date()),
          paced.reconcile(randomUUID(), new Date()),
        ]);
        expect(
          await db
            .selectFrom("outbox_events")
            .select("id")
            .where("aggregate_id", "=", scout.id)
            .where("event_type", "=", "scout.refresh_requested")
            .execute(),
        ).toHaveLength(1);
      },
    );

    it("reconciles orphaned runs and writes replay-safe refresh intents", async () => {
      const { ownerId, scouts } = await fixture();
      // The abandoned run below has no outbox admission; the previous request is from an earlier day.
      await sql`UPDATE outbox_events SET published_at=now()-interval '2 days' WHERE aggregate_id=${scouts[0]!.id}::uuid`.execute(
        db,
      );
      const request = {
        ownerId,
        scoutId: scouts[0]!.id,
        version: 1,
        runId: randomUUID(),
      };
      await records.begin(request);
      await sql`UPDATE discovery_runs SET started_at=now()-interval '21 minutes' WHERE id=${request.runId}::uuid`.execute(
        db,
      );
      await sql`UPDATE scouts SET discovery_requested_at=now()-interval '61 minutes' WHERE id=${request.scoutId}::uuid`.execute(
        db,
      );
      const epoch = randomUUID();
      await records.reconcile(epoch, new Date());
      expect(
        (
          await sql<{
            status: string;
          }>`SELECT status FROM discovery_runs WHERE id=${request.runId}::uuid`.execute(
            db,
          )
        ).rows[0]?.status,
      ).toBe("failed");
      expect(
        await db
          .selectFrom("outbox_events")
          .select("id")
          .where("aggregate_id", "=", request.scoutId)
          .where("event_type", "=", "scout.refresh_requested")
          .execute(),
      ).toHaveLength(1);
      await records.reconcile(epoch, new Date());
      expect(
        await db
          .selectFrom("outbox_events")
          .select("id")
          .where("aggregate_id", "=", request.scoutId)
          .where("event_type", "=", "scout.refresh_requested")
          .execute(),
      ).toHaveLength(1);
    });

    it("rechecks consent and holds ambiguous SMTP outcomes across retries", async () => {
      await snapshot();
      const { ownerId, scouts } = await fixture();
      await run(ownerId, scouts[0]!.id);
      const ledger = new PostgresOpportunityDeliveryRepository(db);
      await sql`UPDATE delivery_scan_cursor SET after_owner=NULL WHERE id=1`.execute(
        db,
      );
      const captured = (await ledger.candidates()).filter(
        (candidate) => candidate.ownerId === ownerId,
      );
      expect(captured.length).toBeGreaterThan(0);
      await sql`INSERT INTO consent_events (id,owner_id,scout_id,purpose,granted,wording_version,created_at) VALUES (${randomUUID()}::uuid,${ownerId}::uuid,${scouts[0]!.id}::uuid,'opportunity_alerts',false,'opportunity-alerts-v1',now()+interval '1 second')`.execute(
        db,
      );
      expect(
        await ledger.prepare(ownerId, "consent-check", captured),
      ).toBeNull();
      const ambiguous = await fixture();
      await run(ambiguous.ownerId, ambiguous.scouts[0]!.id);
      const email = new AmbiguousEmail();
      const delivery = new DeliverOpportunityDigests(
        ledger,
        email,
        new ScoutEmailTemplates("http://localhost:3030"),
      );
      await sql`UPDATE delivery_scan_cursor SET after_owner=NULL WHERE id=1`.execute(
        db,
      );
      await delivery.execute(new Date());
      await delivery.execute(new Date());
      await delivery.execute(new Date());
      expect(email.calls).toBe(1);
      expect(
        (
          await sql<{
            status: string;
          }>`SELECT status FROM opportunity_deliveries WHERE owner_id=${ambiguous.ownerId}::uuid`.execute(
            db,
          )
        ).rows[0]?.status,
      ).toBe("unknown");
    });

    it("retrieves either planned role from the index and prioritizes relevant titles for limited fit reviews", async () => {
      const draft = { ...search, target: "Android or Backend Engineer" };
      const { ownerId, scouts } = await fixture(1, draft);
      const request = {
        ownerId,
        scoutId: scouts[0]!.id,
        version: 1,
        runId: randomUUID(),
      };
      const openings = [
        ["android", "Android Engineer", "Build mobile apps"],
        ["backend", "Backend Engineer", "Build APIs"],
        [
          "incidental",
          "Account Manager",
          "Work with backend engineering teams",
        ],
        ["other", "Product Designer", "Design products"],
      ] as const;
      await snapshot(
        openings.map(([id, title, text]) => ({
          ...posting,
          id: `example:${id}`,
          externalId: id,
          familyId: id,
          title,
          text,
        })),
      );
      const context = (await records.begin(request))!;
      const plan = {
        strategy: { targets: ["Android Engineer", "Backend Engineer"] },
      };
      await sql`INSERT INTO web_discovery_cases(id,scout_id,owner_id,scout_version,plan,status,deadline)
        VALUES(${request.runId}::uuid,${request.scoutId}::uuid,${ownerId}::uuid,2,${JSON.stringify(plan)}::jsonb,'completed',now())`.execute(
        db,
      );
      expect(await records.candidates(context)).toEqual([]);

      await sql`UPDATE web_discovery_cases SET scout_version=1 WHERE id=${request.runId}::uuid`.execute(
        db,
      );
      const candidates = (await records.candidates(context))!;
      expect(
        candidates
          .slice(0, 2)
          .map((item) => item.externalId)
          .sort(),
      ).toEqual(["android", "backend"]);
      expect(candidates.slice(2).map((item) => item.externalId)).toEqual([
        "incidental",
      ]);
      expect(context.search.target).toBe(draft.target);
    });

    it("retrieves product design titles for a UI/UX brief without admitting a passing mention in the description", async () => {
      const draft = {
        ...search,
        target: "Remote Product design (UX / UI) roles",
      };
      const { ownerId, scouts } = await fixture(1, draft);
      const request = {
        ownerId,
        scoutId: scouts[0]!.id,
        version: 1,
        runId: randomUUID(),
      };
      const openings = [
        ["design", "Senior Product Designer", "Shape tools for artists"],
        ["marketing", "Product Marketing Manager", "Work with design teams"],
        ["recruiter", "Recruiter", "Partner with the product design team"],
      ] as const;
      await snapshot(
        openings.map(([id, title, text]) => ({
          ...posting,
          id: `example:${id}`,
          externalId: id,
          familyId: id,
          title,
          text,
        })),
      );
      const context = (await records.begin(request))!;
      expect(
        (await records.candidates(context))?.map((item) => item.externalId),
      ).toEqual(["design"]);
      expect(await matching.execute(request)).toBe("done");
      const run = await db
        .selectFrom("discovery_runs")
        .select("match_count")
        .where("id", "=", request.runId)
        .executeTakeFirstOrThrow();
      expect(run.match_count).toBe(0);
    });

    /** Rewinds the shared maintenance cursor so this simulated scan always includes the test account. */
    async function rewindDeliveryScan(): Promise<void> {
      await sql`UPDATE delivery_scan_cursor SET after_owner=NULL WHERE id=1`.execute(
        db,
      );
    }

    /** Limits the fair maintenance scan to the assertions for this synthetic recipient. */
    async function scheduledCandidates(
      ledger: PostgresOpportunityDeliveryRepository,
      ownerId: string,
    ) {
      await rewindDeliveryScan();
      return (await ledger.candidates()).filter(
        (item) => item.ownerId === ownerId,
      );
    }

    it("sends one digest reminder after 48 hours across scouts and never restarts the timer on rediscovery", async () => {
      await snapshot();
      const { ownerId, scouts } = await fixture(2, search, {
        ...alerts,
        immediateAlerts: true,
        consentVersion: "opportunity-alerts-v3",
      });
      for (const scout of scouts) {
        await run(ownerId, scout.id);
      }

      const start = Date.now();
      let clock = new Date(start);
      const ledger = new PostgresOpportunityDeliveryRepository(db, () => clock);
      const smtp = createSmtpClient({
        host: "127.0.0.1",
        port: Number(process.env.MAILPIT_SMTP_PORT ?? 1025),
        secure: false,
      });
      const delivery = new DeliverOpportunityDigests(
        ledger,
        new SmtpEmailProvider(smtp, {
          address: "no-reply@scoutalert.test",
          name: "ScoutAlert",
        }),
        new ScoutEmailTemplates("http://localhost:3030"),
        () => clock,
      );

      try {
        expect(await delivery.execute(clock, ownerId)).toBe(1);
        const due = start + 48 * 3_600_000;
        clock = new Date(due - 1);
        expect(await scheduledCandidates(ledger, ownerId)).toHaveLength(0);
        clock = new Date(due);
        expect(await delivery.execute(clock, ownerId)).toBe(0);
        await rewindDeliveryScan();
        await delivery.execute(clock);

        clock = new Date(due + 7 * 86_400_000);
        await run(ownerId, scouts[0]!.id);
        expect(await delivery.execute(clock, ownerId)).toBe(0);
        await rewindDeliveryScan();
        await delivery.execute(clock);
        const sent = await db
          .selectFrom("opportunity_deliveries")
          .select(["contents", "status", "window_key"])
          .where("owner_id", "=", ownerId)
          .orderBy("finished_at")
          .execute();
        expect(sent).toHaveLength(2);
        expect(sent[1]?.window_key).toMatch(/^digest:/);
        expect(sent[1]?.status).toBe("accepted");
        expect(sent[1]?.contents.opportunities).toHaveLength(1);
        expect(sent[1]?.contents.opportunities[0]).toMatchObject({
          id: posting.id,
          followUp: true,
        });
        expect(sent[1]?.contents.opportunities[0]?.scouts).toHaveLength(2);

        const inbox = new URL("http://127.0.0.1:8025/api/v1/search");
        inbox.searchParams.set(
          "query",
          `to:scouting-${ownerId}@scoutalert.test`,
        );
        const captured = (await fetch(inbox).then((response) =>
          response.json(),
        )) as { messages: { Subject: string }[] };
        expect(
          captured.messages.map((message) => message.Subject).sort(),
        ).toEqual([
          "ScoutAlert: 1 new opportunity to review",
          "ScoutAlert: Reminder for 1 opportunity",
        ]);
      } finally {
        smtp.close();
      }
    });

    it("keeps the original reservation when a mixed digest is rejected and only schedules its new item after acceptance", async () => {
      await snapshot();
      const { ownerId, scouts } = await fixture();
      await run(ownerId, scouts[0]!.id);
      let clock = new Date();
      const ledger = new PostgresOpportunityDeliveryRepository(db, () => clock);
      /** Claims the current scheduled window with freshly read eligibility. */
      async function prepareDigest() {
        return ledger.prepare(
          ownerId,
          digestWindow(alerts, clock)!,
          await scheduledCandidates(ledger, ownerId),
        );
      }
      const original = await prepareDigest();
      await ledger.finish(original!.id, "accepted");
      clock = new Date(clock.getTime() + 48 * 3_600_000);
      const next = {
        ...posting,
        id: "example:new",
        externalId: "new",
        familyId: "example:new",
        url: "https://example.com/new",
        title: "Senior Product Designer",
      };
      await snapshot([posting, next]);
      await run(ownerId, scouts[0]!.id);
      const mixed = await prepareDigest();
      expect(
        mixed?.opportunities.map((item) => [item.id, !!item.followUp]),
      ).toEqual([
        [next.id, false],
        [posting.id, true],
      ]);
      await ledger.finish(mixed!.id, "rejected");
      clock = new Date(clock.getTime() + 86_400_000);
      const retry = await prepareDigest();
      expect(retry?.opportunities).toEqual(mixed?.opportunities);
      await ledger.finish(retry!.id, "accepted");
      clock = new Date(clock.getTime() + 48 * 3_600_000);
      const due = await scheduledCandidates(ledger, ownerId);
      expect(due.map((item) => item.opportunity.id)).toEqual([next.id]);
      expect(due[0]?.followUpTo).toBe(retry!.id);
    });

    it.each(["hidden", "applied"] as const)(
      "rechecks %s just before reserving a due reminder across scouts",
      async (value) => {
        await snapshot();
        const { ownerId, scouts } = await fixture(2);
        for (const scout of scouts) {
          await run(ownerId, scout.id);
        }
        let clock = new Date();
        const ledger = new PostgresOpportunityDeliveryRepository(
          db,
          () => clock,
        );
        const feedback = new PostgresOpportunityFeedbackRepository(db);
        const original = await ledger.prepare(
          ownerId,
          digestWindow(alerts, clock)!,
          await scheduledCandidates(ledger, ownerId),
        );
        await ledger.finish(original!.id, "accepted");
        clock = new Date(clock.getTime() + 48 * 3_600_000);
        const window = digestWindow(alerts, clock)!;
        const due = await scheduledCandidates(ledger, ownerId);
        expect(due).toHaveLength(2);
        await feedback.record(ownerId, posting.id, {
          key: randomUUID(),
          value,
          version: 0,
        });
        expect(await scheduledCandidates(ledger, ownerId)).toHaveLength(0);
        expect(await ledger.prepare(ownerId, window, due)).toBeNull();
        await feedback.record(ownerId, posting.id, {
          key: randomUUID(),
          value: "none",
          version: 1,
        });
        const restored = await scheduledCandidates(ledger, ownerId);
        const competing = await Promise.all([
          ledger.prepare(ownerId, window, restored),
          ledger.prepare(ownerId, window, restored),
        ]);
        expect(competing.filter(Boolean)).toHaveLength(1);
        await ledger.finish(competing.find(Boolean)!.id, "unknown");
        clock = new Date(clock.getTime() + 7 * 86_400_000);
        expect(await scheduledCandidates(ledger, ownerId)).toHaveLength(0);
        expect(
          await ledger.prepare(ownerId, digestWindow(alerts, clock)!, restored),
        ).toBeNull();
      },
    );
  },
);
