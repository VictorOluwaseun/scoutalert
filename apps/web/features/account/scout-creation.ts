export type ScoutCreationLimit = "scout_limit" | "active_scout_limit";

/** Only public creation errors can replace the onboarding form with a management link. */
export function isScoutCreationLimit(
  value: unknown,
): value is ScoutCreationLimit {
  return value === "scout_limit" || value === "active_scout_limit";
}

export const scoutLimitMessages: Record<ScoutCreationLimit, string> = {
  scout_limit:
    "You can create one scout per account. You can still edit your saved searches and alerts.",
  active_scout_limit:
    "Your account has reached its active scout limit. Pause an active scout before starting another.",
};
