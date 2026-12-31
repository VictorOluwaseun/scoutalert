import { sql, type Kysely } from "kysely";
import type { ScoutUsageRepository } from "@repo/core/onboarding";
import type { ScoutAlertDatabase } from "../../database/types/database.js";

/** Reads owner-wide counts through either the activation transaction or the read pool. */
export class PostgresScoutUsageRepository implements ScoutUsageRepository {
  /** Receives the caller's database scope so activation never reads outside its transaction. */
  constructor(private readonly db: Kysely<ScoutAlertDatabase>) {}

  /** Counts paused and active scouts together while preserving the independent active quota. */
  counts(ownerId: string) {
    return this.db
      .selectFrom("scouts")
      .where("owner_id", "=", ownerId)
      .select([
        sql<number>`count(*)::integer`.as("saved"),
        sql<number>`count(*) filter (where status = 'active')::integer`.as(
          "active",
        ),
      ])
      .executeTakeFirstOrThrow();
  }
}
