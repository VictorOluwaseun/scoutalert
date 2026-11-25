import { sql } from "kysely";
import type { ScoutRunRequest } from "@repo/core/scouting";

/** Matches the authorized relay attempt. Legacy requests and direct runs without an outbox event use generation zero. */
export function currentDiscoveryAdmission(request: ScoutRunRequest) {
  return sql<boolean>`coalesce((SELECT dispatch_generation FROM outbox_events WHERE id=${request.runId}::uuid),0)=${request.dispatchGeneration ?? 0}`;
}
