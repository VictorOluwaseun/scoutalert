import { randomUUID } from "node:crypto";
import { sql, type Kysely, type Transaction } from "kysely";
import {
  ScoutingRepository,
  alternativeRolePhrases,
  discoveryAdmissionMinutes,
  primaryDesignTitleTerms,
  roleTerms,
  type Assessment,
  type Posting,
  type RunContext,
  type ScoutRunRequest,
} from "@repo/core/scouting";
import type { SearchDraft } from "@repo/core/onboarding";
import type { ScoutAlertDatabase } from "../../database/types/database.js";
import { currentDiscoveryAdmission } from "./current-discovery-admission.js";

/** Owns discovery state transitions and checks current versions again at publication. */
export class PostgresScoutingRepository extends ScoutingRepository {
  /** Receives native persistence and the automatic full-search interval; explicit activations and source updates bypass this cadence. */
  constructor(
    private readonly db: Kysely<ScoutAlertDatabase>,
    private readonly refreshMinutes = 60,
    private readonly dispatchBatch = 500,
  ) {
    super();
  }

  /** Locks the scout, recognizes replay and rejects stale inputs before returning the authoritative brief. */
  async begin(request: ScoutRunRequest): Promise<RunContext | null> {
    return this.db.transaction().execute(async (tx) => {
      const found = await sql<{
        search: SearchDraft;
        version: number;
      }>`SELECT search,version FROM scouts WHERE id=${request.scoutId}::uuid AND owner_id=${request.ownerId}::uuid AND status='active' FOR UPDATE`.execute(
        tx,
      );
      const scout = found.rows[0];

      if (!scout || scout.version !== request.version) {
        return null;
      }

      const existing = await sql<{
        status: string | null;
        dispatch_generation: number | null;
        current: boolean;
        superseded: boolean;
      }>`SELECT r.status,r.dispatch_generation,admission.current,
        EXISTS(SELECT 1 FROM discovery_runs newer WHERE newer.scout_id=r.scout_id AND newer.started_at>r.started_at) AS superseded
        FROM (SELECT ${currentDiscoveryAdmission(request)} AS current) admission
        LEFT JOIN discovery_runs r ON r.id=${request.runId}::uuid`.execute(tx);
      const run = existing.rows[0]!;
      const generation = request.dispatchGeneration ?? 0;
      const resumesFailure =
        (run.status === "failed" || run.status === "coverage_unavailable") &&
        generation > (run.dispatch_generation ?? 0);

      if (
        !run.current ||
        run.superseded ||
        (run.status && run.status !== "searching" && !resumesFailure)
      ) {
        return null;
      }

      await sql`INSERT INTO discovery_runs (id,scout_id,owner_id,scout_version,status,dispatch_generation)
        VALUES (${request.runId}::uuid,${request.scoutId}::uuid,${request.ownerId}::uuid,${request.version},'searching',${generation})
        ON CONFLICT (id) DO UPDATE SET status='searching',dispatch_generation=excluded.dispatch_generation,resumed_at=now(),finished_at=NULL
        WHERE discovery_runs.dispatch_generation<excluded.dispatch_generation`.execute(
        tx,
      );
      await sql`UPDATE scouts SET discovery_status='searching' WHERE id=${request.scoutId}::uuid`.execute(
        tx,
      );

      return { request, search: scout.search };
    });
  }

  /** Retrieves fresh indexed jobs for any role in the current search plan, service-term alternatives and reviewed discoveries. Private fit uses the original brief. */
  async candidates(context: RunContext): Promise<Posting[] | null> {
    const { request, search } = context;
    const services = search.category === "services";
    const kind = services ? "client_request" : "job";
    const ready = await sql<{ targets: string[] | null }>`SELECT (
      SELECT plan->'strategy'->'targets' FROM web_discovery_cases
      WHERE id=${request.runId}::uuid AND scout_id=${request.scoutId}::uuid
        AND owner_id=${request.ownerId}::uuid AND scout_version=${request.version}
    ) AS targets FROM opportunity_sources WHERE kind=${kind} AND checked_at>now()-interval '30 minutes' LIMIT 1`.execute(
      this.db,
    );

    if (!ready.rows.length) {
      return null;
    }

    const terms = roleTerms(search.target);
    const query = terms.join(" ");
    const roles = services
      ? []
      : alternativeRolePhrases(search.target, ready.rows[0]!.targets);
    const alternatives = (services ? terms : [query, ...roles]).join(" OR ");
    // The indexed document gives title words weight A. A description that merely mentions a design team cannot satisfy this clause.
    const primaryTitle = services ? [] : primaryDesignTitleTerms(search.target);
    const titleQuery = primaryTitle.length
      ? sql`to_tsquery('english', ${primaryTitle.map((term) => `${term}:A`).join(" & ")})`
      : sql`NULL::tsquery`;
    const discovered = await this.discoveredPostingIds(context);
    const found = await sql<Posting>`
      WITH retrieval AS (
        SELECT plainto_tsquery('english',${query}) AS exact,
          websearch_to_tsquery('english',${alternatives}) AS expanded, ${titleQuery} AS primary_title
      )
      SELECT p.id,p.kind,p.source_id AS source,p.external_id AS "externalId",p.family_id AS "familyId",p.company,p.title,p.location,p.url,p.content AS text,p.source_updated_at::text AS "sourceUpdatedAt",p.fingerprint,p.version
      FROM opportunity_postings p JOIN opportunity_sources s ON s.id=p.source_id CROSS JOIN retrieval
      WHERE NOT EXISTS(SELECT 1 FROM opportunity_feedback f WHERE f.owner_id=${request.ownerId}::uuid AND f.posting_id=p.id AND f.value='hidden') AND p.kind=${kind} AND p.open AND p.checked_at>now()-interval '30 minutes' AND s.checked_at>now()-interval '30 minutes'
        AND (p.search_document @@ retrieval.expanded OR p.search_document @@ retrieval.primary_title OR p.id=ANY(${discovered}::text[]))
      ORDER BY (p.id=ANY(${discovered}::text[])) DESC,(coalesce(p.search_document @@ retrieval.primary_title,false) OR (${roles.length > 0} AND to_tsvector('english',p.title) @@ retrieval.expanded)) DESC,
        (p.search_document @@ retrieval.exact) DESC,ts_rank_cd(p.search_document,retrieval.exact) DESC,ts_rank_cd(p.search_document,retrieval.expanded) DESC,p.id LIMIT 200
    `.execute(this.db);

    return found.rows;
  }

  /** Preserves this revision's recent contextual findings across matching retries; source versions, hiding, ownership and freshness remain mandatory. */
  private async discoveredPostingIds(context: RunContext): Promise<string[]> {
    const { request } = context;
    const result = await sql<{ id: string }>`
      SELECT p.id FROM web_discovery_cases c
      JOIN scouts own ON own.id=c.scout_id AND own.owner_id=c.owner_id AND own.version=c.scout_version AND own.status='active'
      JOIN web_discovery_case_leads cl ON cl.case_id=c.id
      JOIN web_discovery_leads l ON l.id=cl.lead_id
      JOIN web_lead_reviews r ON r.key=l.review_key AND r.state='ready' AND r.input->>'scope'='source'
      JOIN opportunity_postings p ON p.id=l.posting_id AND p.id=r.posting_id AND p.version=r.posting_version
      JOIN opportunity_sources s ON s.id=p.source_id
      WHERE c.owner_id=${request.ownerId}::uuid AND c.scout_id=${request.scoutId}::uuid AND c.scout_version=${request.version}
        AND c.started_at>now()-interval '1 day' AND c.plan->'exploration'->>'candidatePolicy'='contextual-v1'
        AND l.content_status='fetched' AND r.result->>'label' IN ('job_opening','client_request')
        AND r.input->>'documentFingerprint'=l.document->>'fingerprint'
        AND p.kind=${context.search.category === "services" ? "client_request" : "job"}
        AND p.open AND p.checked_at>now()-interval '30 minutes' AND s.checked_at>now()-interval '30 minutes'
        AND NOT EXISTS(SELECT 1 FROM opportunity_feedback f WHERE f.owner_id=${request.ownerId}::uuid AND f.posting_id=p.id AND f.value='hidden')
      GROUP BY p.id ORDER BY max(c.started_at) DESC,p.id LIMIT 8
    `.execute(this.db);
    return result.rows.map((row) => row.id);
  }

  /** Publishes a bounded result set atomically; changed scout/posting inputs force a fresh assessment. */
  async complete(
    context: RunContext,
    matches: { posting: Posting; assessment: Assessment }[],
    outcome: "completed" | "coverage_unavailable" = "completed",
  ): Promise<void> {
    const { request } = context;
    await this.db.transaction().execute(async (tx) => {
      // Shared source locks precede scout locks, matching the delivery gate's lock order.
      await sql`SELECT id FROM opportunity_sources ORDER BY id FOR SHARE`.execute(
        tx,
      );
      const scout =
        await sql`SELECT id FROM scouts WHERE id=${request.scoutId}::uuid AND owner_id=${request.ownerId}::uuid AND version=${request.version} AND status='active' FOR UPDATE`.execute(
          tx,
        );

      if (!scout.rows.length) {
        return;
      }

      const run =
        await sql`SELECT id FROM discovery_runs r WHERE id=${request.runId}::uuid AND scout_id=${request.scoutId}::uuid AND owner_id=${request.ownerId}::uuid AND scout_version=${request.version} AND status='searching'
          AND r.dispatch_generation=${request.dispatchGeneration ?? 0} AND ${currentDiscoveryAdmission(request)}
          AND NOT EXISTS(SELECT 1 FROM discovery_runs newer WHERE newer.scout_id=r.scout_id AND newer.started_at>r.started_at)`.execute(
          tx,
        );

      if (!run.rows.length) {
        return;
      }

      const records = matches.map(({ posting, assessment }) => ({
        postingId: posting.id,
        version: posting.version,
        assessment,
        rank: assessment.rank,
      }));
      const valid = await sql<{ count: number }>`
        SELECT count(*)::integer AS count FROM jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS m("postingId" text,version integer)
        JOIN opportunity_postings p ON p.id=m."postingId" AND p.version=m.version AND p.open AND p.checked_at>now()-interval '30 minutes'
        JOIN opportunity_sources s ON s.id=p.source_id AND s.checked_at>now()-interval '30 minutes'
      `.execute(tx);

      if (valid.rows[0]?.count !== matches.length) {
        throw new Error("evidence_changed");
      }

      await sql`DELETE FROM scout_recommendations WHERE scout_id=${request.scoutId}::uuid`.execute(
        tx,
      );
      await sql`
        INSERT INTO scout_recommendations (scout_id,owner_id,scout_version,posting_id,posting_version,assessment,rank)
        SELECT ${request.scoutId}::uuid,${request.ownerId}::uuid,${request.version},m."postingId",m.version,m.assessment,m.rank
        FROM jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS m("postingId" text,version integer,assessment jsonb,rank integer)
      `.execute(tx);
      await sql`UPDATE discovery_runs SET status=${outcome},finished_at=now(),match_count=${matches.length} WHERE id=${request.runId}::uuid`.execute(
        tx,
      );
      await sql`UPDATE scouts SET discovery_status=${outcome} WHERE id=${request.scoutId}::uuid`.execute(
        tx,
      );
    });
  }

  /** A terminal attempt becomes visible only if no newer run or revision superseded it. */
  async fail(request: ScoutRunRequest): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await sql`SELECT id FROM scouts WHERE id=${request.scoutId}::uuid FOR UPDATE`.execute(
        tx,
      );
      const result =
        await sql`UPDATE discovery_runs r SET status='failed',finished_at=now() WHERE id=${request.runId}::uuid AND scout_id=${request.scoutId}::uuid AND owner_id=${request.ownerId}::uuid AND scout_version=${request.version} AND status='searching'
          AND r.dispatch_generation=${request.dispatchGeneration ?? 0} AND ${currentDiscoveryAdmission(request)}
          AND NOT EXISTS(SELECT 1 FROM discovery_runs newer WHERE newer.scout_id=r.scout_id AND newer.started_at>r.started_at) RETURNING id`.execute(
          tx,
        );

      if (!result.rows.length) {
        return;
      }

      await sql`UPDATE scouts SET discovery_status='failed' WHERE id=${request.scoutId}::uuid AND version=${request.version}`.execute(
        tx,
      );
    });
  }

  /** Resumes unfinished admissions on the scout's local day and coalesces missed refresh intervals into one current search. */
  async reconcile(epoch: string, now: Date): Promise<number> {
    const deadline = new Date(
      now.getTime() - discoveryAdmissionMinutes * 60_000,
    );
    return this.db.transaction().execute(async (tx) => {
      await this.closeExpiredRuns(tx, now, deadline);
      const scouts = await sql<{
        id: string;
        owner_id: string;
        version: number;
        resume_id: string | null;
      }>`SELECT s.id,s.owner_id,s.version,CASE WHEN recovery.due THEN e.id END AS resume_id
        FROM scouts s JOIN notification_preferences n ON n.scout_id=s.id
        LEFT JOIN LATERAL (
          SELECT id,published_at FROM outbox_events
          WHERE aggregate_id=s.id AND aggregate_version=s.version
            AND deduplication_key NOT LIKE 'source-monitor:%' AND deduplication_key NOT LIKE 'native-x:%'
          ORDER BY created_at DESC,id DESC LIMIT 1
        ) e ON true
        LEFT JOIN discovery_runs r ON r.id=e.id
        CROSS JOIN LATERAL (SELECT e.published_at<=${deadline}
          AND scout_discovery_local_date(e.published_at,n.preferences->>'timezone') =
              scout_discovery_local_date(${now}::timestamptz,n.preferences->>'timezone')
          AND (r.id IS NULL OR r.status IN ('failed','coverage_unavailable'))
          AND NOT EXISTS(SELECT 1 FROM discovery_runs newer WHERE newer.scout_id=s.id AND newer.started_at>r.started_at)
          AS due) recovery
        WHERE s.status='active' AND (e.id IS NULL OR e.published_at IS NOT NULL)
          AND (recovery.due OR (
            greatest(s.discovery_requested_at,e.published_at)<=${now}::timestamptz-make_interval(mins=>${this.refreshMinutes})
            AND NOT EXISTS(SELECT 1 FROM web_discovery_cases c WHERE c.scout_id=s.id AND c.plan->>'origin' IN ('source_monitor','native_social') AND c.started_at>${now}::timestamptz-interval '5 minutes')
          ))
          AND NOT EXISTS(SELECT 1 FROM discovery_runs running WHERE running.scout_id=s.id AND running.scout_version=s.version AND running.status='searching')
        ORDER BY s.discovery_requested_at,s.id FOR UPDATE OF s SKIP LOCKED LIMIT ${this.dispatchBatch}`.execute(
        tx,
      );
      if (!scouts.rows.length) {
        return 0;
      }

      const resumable = scouts.rows.flatMap((scout) =>
        scout.resume_id ? [scout.resume_id] : [],
      );
      if (resumable.length) {
        await sql`UPDATE outbox_events SET published_at=NULL,lease_until=NULL,lease_token=NULL,dispatch_generation=dispatch_generation+1
          WHERE id=ANY(${resumable}::uuid[])`.execute(tx);
      }

      const intents = scouts.rows
        .filter((scout) => !scout.resume_id)
        .map((scout) => ({
          id: randomUUID(),
          ownerId: scout.owner_id,
          scoutId: scout.id,
          version: scout.version,
          key: `scout.refresh:${scout.id}:${scout.version}:${epoch}`,
        }));
      if (intents.length) {
        await sql`INSERT INTO outbox_events (id,owner_id,aggregate_id,aggregate_version,event_type,deduplication_key,payload,created_at)
          SELECT i.id::uuid,i."ownerId"::uuid,i."scoutId"::uuid,i.version,'scout.refresh_requested',i.key,jsonb_build_object('scoutId',i."scoutId",'ownerId',i."ownerId",'version',i.version),${now}
          FROM jsonb_to_recordset(${JSON.stringify(intents)}::jsonb) AS i(id text,"ownerId" text,"scoutId" text,version integer,key text)
          ON CONFLICT (deduplication_key) DO NOTHING`.execute(tx);
      }

      await sql`UPDATE scouts SET discovery_requested_at=${now} WHERE id=ANY(${scouts.rows.map((scout) => scout.id)}::uuid[])`.execute(
        tx,
      );
      return scouts.rows.length;
    });
  }

  /** Closes overdue matching attempts under the same scout-row locks as completion before evaluating recovery. */
  private async closeExpiredRuns(
    tx: Transaction<ScoutAlertDatabase>,
    now: Date,
    deadline: Date,
  ): Promise<void> {
    const expired = await sql<{ id: string }>`
      SELECT s.id FROM scouts s WHERE EXISTS(SELECT 1 FROM discovery_runs r WHERE r.scout_id=s.id
        AND r.status='searching' AND coalesce(r.resumed_at,r.started_at)<=${deadline})
      ORDER BY s.id FOR UPDATE SKIP LOCKED LIMIT 500`.execute(tx);
    const ids = expired.rows.map((row) => row.id);
    if (!ids.length) {
      return;
    }

    await sql`UPDATE discovery_runs SET status='failed',finished_at=${now} WHERE scout_id=ANY(${ids}::uuid[])
      AND status='searching' AND coalesce(resumed_at,started_at)<=${deadline}`.execute(
      tx,
    );
    await sql`UPDATE scouts s SET discovery_status='failed' WHERE id=ANY(${ids}::uuid[]) AND discovery_status='searching'
      AND EXISTS(SELECT 1 FROM discovery_runs r WHERE r.scout_id=s.id AND r.scout_version=s.version AND r.status='failed'
        AND NOT EXISTS(SELECT 1 FROM discovery_runs newer WHERE newer.scout_id=r.scout_id AND newer.started_at>r.started_at))`.execute(
      tx,
    );
  }
}
