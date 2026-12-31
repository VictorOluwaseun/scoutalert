import type { BetaAccessPolicy } from "../domain/beta-access.js";

/** Saved scouts include paused searches. The beta's active allowance is an independent constraint. */
export interface ScoutCreationPolicy {
  allowMultipleScouts: boolean;
  beta?: BetaAccessPolicy;
}

/** Owner-wide usage independent of pagination, bound to the owner lock during activation. */
export abstract class ScoutUsageRepository {
  /** Counts all saved scouts and the subset currently active for one verified owner. */
  abstract counts(ownerId: string): Promise<{ saved: number; active: number }>;
}

/** Evaluates the account limit for UI hints and again inside the activation transaction. */
export async function scoutCreationLimit(
  usage: ScoutUsageRepository,
  ownerId: string,
  policy: ScoutCreationPolicy,
): Promise<"scout_limit" | "active_scout_limit" | null> {
  if (policy.allowMultipleScouts && !policy.beta) {
    return null;
  }

  const { saved, active } = await usage.counts(ownerId);
  if (!policy.allowMultipleScouts && saved > 0) {
    return "scout_limit";
  }

  return policy.beta && active >= policy.beta.activeScoutsPerAccount
    ? "active_scout_limit"
    : null;
}

/** Supplies an advisory creation decision for account and dashboard screens without reserving a slot. */
export class ReadScoutCreationLimit {
  /** Uses the same policy as activation, with a read-only view of current account usage. */
  constructor(
    private readonly usage: ScoutUsageRepository,
    private readonly policy: ScoutCreationPolicy,
  ) {}

  /** Returns the blocking reason or null when the account can attempt activation. */
  execute(ownerId: string) {
    return scoutCreationLimit(this.usage, ownerId, this.policy);
  }
}
