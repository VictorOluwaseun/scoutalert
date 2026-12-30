import { sql, type Kysely } from "kysely";
import type {
  DiscoveryPlan,
  SourceDocumentResult,
  WebSearchResult,
} from "@repo/core/discovery";
import type { ScoutAlertDatabase } from "../../database/types/database.js";
import {
  canonicalDiscoveryUrl,
  discoveryKey,
  PUBLIC_DOCUMENT_VERSION,
} from "./discovery-identities.js";

/** Retires only unsent source work for obsolete captures under the shared source lock. Keep the input and attempt history for audit. */
export async function supersedeDeferredReviews(
  tx: Kysely<ScoutAlertDatabase>,
  leadIds: string[],
): Promise<void> {
  if (!leadIds.length) {
    return;
  }
  await sql`UPDATE web_lead_reviews r
    SET state='failed',failure='source_superseded',retry_at=NULL,lease_token=NULL
    FROM web_discovery_leads l
    WHERE r.lead_id=l.id AND r.lead_id=ANY(${leadIds}::text[])
      AND r.state='pending' AND r.failure='budget_deferred'
      AND r.input->>'scope'='source' AND r.lease_until IS NULL AND r.result IS NULL
      AND (l.content_status<>'fetched' OR r.input->>'documentFingerprint' IS DISTINCT FROM l.document->>'fingerprint')`.execute(
    tx,
  );
}

/** Applies public observations and evidence inside the coordinator's explicit current-revision transaction. */
export class PostgresDiscoveryLeadRepository {
  /** Receives the same transaction as case acceptance; no independent connection is opened. */
  constructor(private readonly tx: Kysely<ScoutAlertDatabase>) {}

  /** Retains incomplete leads and source candidates; source absence never withdraws earlier opportunities. */
  async acceptSearch(
    caseId: string,
    operationKey: string,
    result: WebSearchResult,
    plan: DiscoveryPlan,
    epoch: number,
  ): Promise<void> {
    const existing = await sql<{
      count: number;
      position: number;
    }>`SELECT count(*) FILTER(WHERE o.kind='document')::integer AS count,coalesce(max(s.position),0)::integer AS position FROM web_discovery_steps s JOIN web_discovery_operations o ON o.key=s.operation_key WHERE s.case_id=${caseId}::uuid`.execute(
      this.tx,
    );
    const initialAllowance =
      plan.policy === "public-intent-v3"
        ? 0
        : plan.exploration
          ? Math.ceil(plan.maximumDocuments / 2)
          : plan.maximumDocuments;
    let remaining = Math.min(
      Math.ceil(plan.maximumDocuments / Math.max(1, plan.queries.length)),
      Math.max(0, initialAllowance - (existing.rows[0]?.count ?? 0)),
    );
    let position = existing.rows[0]?.position ?? 0;
    const candidates = result.observations
      .flatMap((observation) => {
        const url = canonicalDiscoveryUrl(observation.url);

        return url ? [{ ...observation, url, id: discoveryKey(url) }] : [];
      })
      .sort((a, b) => a.id.localeCompare(b.id));

    if (!candidates.length) {
      return;
    }

    // Retain the first observation per operation and the last non-null public
    // metadata per lead, including when historical results repeat a canonical URL.
    const leads = new Map<string, (typeof candidates)[number]>();
    const observations = new Map<string, (typeof candidates)[number]>();
    const hosts = new Map<string, string>();
    for (const item of candidates) {
      const prior = leads.get(item.id);
      leads.set(item.id, {
        ...item,
        title: item.title ?? prior?.title ?? null,
        snippet: item.snippet ?? prior?.snippet ?? null,
      });
      observations.set(item.id, observations.get(item.id) ?? item);
      hosts.set(new URL(item.url).hostname, item.url);
    }
    const checked = sql`${result.checkedAt}::timestamptz`;
    const leadRows = [...leads.values()].map(
      (item) =>
        sql`(${item.id},${item.url},${new URL(item.url).hostname},${item.title},${item.snippet},${checked},${checked})`,
    );
    const observedRows = [...observations.values()].map(
      (item) =>
        sql`(${operationKey},${item.id},${item.rank},${item.title},${item.snippet},${checked})`,
    );
    const caseRows = [...leads.keys()].map(
      (id) => sql`(${caseId}::uuid,${id})`,
    );
    const hostRows = [...hosts]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([hostname, url]) => sql`(${hostname},${url},${checked},${checked})`,
      );
    await sql`INSERT INTO web_discovery_leads(id,url,source,title,snippet,first_seen_at,last_seen_at) VALUES ${sql.join(leadRows)}
      ON CONFLICT(id) DO UPDATE SET review_key=CASE WHEN web_discovery_leads.content_status<>'fetched' AND (coalesce(excluded.title,web_discovery_leads.title) IS DISTINCT FROM web_discovery_leads.title OR coalesce(excluded.snippet,web_discovery_leads.snippet) IS DISTINCT FROM web_discovery_leads.snippet) THEN NULL ELSE web_discovery_leads.review_key END,last_seen_at=excluded.last_seen_at,title=coalesce(excluded.title,web_discovery_leads.title),snippet=coalesce(excluded.snippet,web_discovery_leads.snippet) WHERE excluded.last_seen_at>=web_discovery_leads.last_seen_at`.execute(
      this.tx,
    );
    await sql`INSERT INTO web_discovery_observations(operation_key,lead_id,rank,title,snippet,observed_at) VALUES ${sql.join(observedRows)} ON CONFLICT DO NOTHING`.execute(
      this.tx,
    );
    await sql`INSERT INTO web_discovery_case_leads(case_id,lead_id) VALUES ${sql.join(caseRows)} ON CONFLICT DO NOTHING`.execute(
      this.tx,
    );
    await sql`INSERT INTO web_source_candidates(hostname,example_url,first_seen_at,last_seen_at) VALUES ${sql.join(hostRows)} ON CONFLICT(hostname) DO UPDATE SET last_seen_at=greatest(web_source_candidates.last_seen_at,excluded.last_seen_at)`.execute(
      this.tx,
    );

    for (const item of candidates.sort((a, b) => a.rank - b.rank)) {
      if (remaining === 0) {
        break;
      }

      const key = discoveryKey([PUBLIC_DOCUMENT_VERSION, item.url, epoch]);
      await sql`INSERT INTO web_discovery_operations(key,provider,kind,input) VALUES(${key},'public-documents','document',${JSON.stringify({ kind: "document", url: item.url })}::jsonb) ON CONFLICT DO NOTHING`.execute(
        this.tx,
      );
      const added =
        await sql`INSERT INTO web_discovery_steps(case_id,position,operation_key) VALUES(${caseId}::uuid,${position + 1},${key}) ON CONFLICT(case_id,operation_key) DO NOTHING RETURNING position`.execute(
          this.tx,
        );

      if (added.rows.length) {
        position += 1;
        remaining -= 1;
      }
    }
  }

  /** Stores retrieval status separately from availability; changed or inaccessible content withholds prior web postings until reviewed again. */
  async acceptDocument(result: SourceDocumentResult): Promise<void> {
    const leadId = discoveryKey(result.url);
    const current = await sql<{
      checked_at: Date | null;
      native: boolean;
      changed: boolean;
    }>`SELECT checked_at,document->'nativePost' IS NOT NULL AS native,
      document->>'fingerprint' IS DISTINCT FROM ${result.fingerprint} OR content_status<>${result.status} AS changed
      FROM web_discovery_leads WHERE id=${leadId} FOR UPDATE`.execute(this.tx);

    if (
      !current.rows.length ||
      (current.rows[0]!.native && !result.nativePost) ||
      (current.rows[0]!.checked_at &&
        current.rows[0]!.checked_at > new Date(result.checkedAt))
    ) {
      return;
    }

    await sql`UPDATE opportunity_postings SET open=false WHERE id=(SELECT posting_id FROM web_discovery_leads WHERE id=${leadId}) AND source_id IN ('web-discovery','web-client-requests') AND EXISTS(SELECT 1 FROM web_discovery_leads WHERE id=${leadId} AND (document->>'fingerprint' IS DISTINCT FROM ${result.fingerprint} OR ${result.status}<>'fetched'))`.execute(
      this.tx,
    );
    await sql`UPDATE web_discovery_leads SET checked_at=${result.checkedAt}::timestamptz,content_status=${result.status},review_key=CASE WHEN document->>'fingerprint' IS DISTINCT FROM ${result.fingerprint} OR content_status<>${result.status} THEN NULL ELSE review_key END,document=${JSON.stringify(result)}::jsonb WHERE id=${leadId}`.execute(
      this.tx,
    );
    if (current.rows[0]!.changed) {
      await supersedeDeferredReviews(this.tx, [leadId]);
    }
  }
}
