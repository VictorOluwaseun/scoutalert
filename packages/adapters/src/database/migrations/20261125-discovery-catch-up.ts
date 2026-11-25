import { sql, type Kysely } from "kysely";

/** Keeps a logical search and its paid work stable across timed-out workflow admissions. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE outbox_events ADD COLUMN dispatch_generation integer NOT NULL DEFAULT 0 CHECK (dispatch_generation >= 0);
    ALTER TABLE discovery_runs ADD COLUMN dispatch_generation integer NOT NULL DEFAULT 0 CHECK (dispatch_generation >= 0),
      ADD COLUMN resumed_at timestamptz;
    ALTER TABLE web_discovery_cases ADD COLUMN dispatch_generation integer NOT NULL DEFAULT 0 CHECK (dispatch_generation >= 0);
    ALTER TABLE beta_discovery_dispatch ADD COLUMN outbox_event_id uuid;
    CREATE INDEX outbox_latest_discovery_idx ON outbox_events (aggregate_id, aggregate_version, created_at DESC, id DESC)
      WHERE deduplication_key NOT LIKE 'source-monitor:%' AND deduplication_key NOT LIKE 'native-x:%';

    CREATE FUNCTION scout_discovery_local_date(instant timestamptz, zone_name text) RETURNS date
    LANGUAGE plpgsql STABLE AS $function$
    BEGIN
      -- Notification preferences use ISO offsets, whose signs are the reverse of PostgreSQL text time zones.
      IF zone_name ~ '^[+-]([01][0-9]|2[0-3])(:?[0-5][0-9])?$' THEN
        RETURN (instant AT TIME ZONE (
          CASE left(zone_name,1) WHEN '-' THEN -1 ELSE 1 END *
          make_interval(hours => substr(zone_name,2,2)::integer,
                        mins => coalesce(nullif(substr(replace(zone_name,':',''),4),''),'0')::integer)
        ))::date;
      END IF;
      RETURN (instant AT TIME ZONE coalesce(zone_name,'UTC'))::date;
    EXCEPTION WHEN data_exception THEN
      -- Legacy dashboard-only scouts can have an unvalidated zone and still need discovery.
      RETURN (instant AT TIME ZONE 'UTC')::date;
    END;
    $function$;
  `.execute(db);
}
