import * as opportunityFollowUp from "./migrations/20261230-opportunity-follow-up.js";
import * as discoveryCatchUp from "./migrations/20261125-discovery-catch-up.js";
import * as betaBudget from "./migrations/20261109-beta-budget.js";
import * as fairTokenPacing from "./migrations/20261102-token-pacing-fairness.js";
import * as miniTokenPacing from "./migrations/20261102-mini-token-pacing.js";
import * as privateMail from "./migrations/20261005-private-mail.js";
import * as tokenBudget from "./migrations/20261029-intelligence-token-budget.js";
import * as selectiveReview from "./migrations/20261029-selective-model-review.js";
import * as sourceNavigationBounds from "./migrations/20261004-source-navigation-bounds.js";
import * as reviewRecovery from "./migrations/20261004-review-recovery.js";
import * as discoveryPerformance from "./migrations/20261003-yield-scheduling.js";
import * as monitorExpansionWindow from "./migrations/20261002-source-monitor-expansion-window.js";
import * as xDiscovery from "./migrations/20261002-x-discovery.js";
import * as xContext from "./migrations/20261003-x-context.js";
import * as sourceMonitoring from "./migrations/20261002-continuous-source-monitoring.js";
import * as strategyReasoning from "./migrations/20261001-worldwide-strategy-reasoning.js";
import * as reviewStatus from "./migrations/20261001-worldwide-review-status.js";
import * as sourceExploration from "./migrations/20261001-worldwide-source-exploration.js";
import * as windowedDiscovery from "./migrations/20261001-windowed-discovery.js";
import * as webDiscovery from "./migrations/20261001-worldwide-discovery.js";
import * as leadIntelligence from "./migrations/20261001-worldwide-lead-intelligence.js";
import * as verifiedResearch from "./migrations/20261001-verified-research.js";
import * as controls from "./migrations/20261001-user-controls.js";
import type { Kysely } from "kysely";
import { Migrator } from "kysely/migration";
import * as research from "./migrations/20261001-targeted-research.js";
import * as intelligence from "./migrations/20261001-scout-intelligence.js";
import * as initial from "./migrations/20260930-identity-and-activation.js";
import * as scouting from "./migrations/20261001-live-scouting.js";
import * as deliveryCursor from "./migrations/20261001-recipient-scan.js";
import type { ScoutAlertDatabase } from "./types/database.js";

/** Runs versioned migrations under Kysely's PostgreSQL migration lock; callers own client lifecycle. */
export async function migrateDatabase(
  db: Kysely<ScoutAlertDatabase>,
  migrationTableSchema?: string,
): Promise<void> {
  const migrator = new Migrator({
    db,
    migrationTableSchema,
    provider: {
      getMigrations: async () => ({
        "20261230-opportunity-follow-up": opportunityFollowUp,
        "20261125-discovery-catch-up": discoveryCatchUp,
        "20261109-beta-budget": betaBudget,
        "20261102-token-pacing-fairness": fairTokenPacing,
        "20261102-mini-token-pacing": miniTokenPacing,
        "20261029-intelligence-token-budget": tokenBudget,
        "20261029-selective-model-review": selectiveReview,
        "20261005-private-mail": privateMail,
        "20261004-source-navigation-bounds": sourceNavigationBounds,
        "20261004-review-recovery": reviewRecovery,
        "20261002-x-discovery": xDiscovery,
        "20261003-x-context": xContext,
        "20261003-yield-scheduling": discoveryPerformance,
        "20261002-continuous-source-monitoring": sourceMonitoring,
        "20261002-source-monitor-expansion-window": monitorExpansionWindow,
        "20260930-identity-and-activation": initial,
        "20261001-live-scouting": scouting,
        "20261001-recipient-scan": deliveryCursor,
        "20261001-scout-intelligence": intelligence,
        "20261001-targeted-research": research,
        "20261001-user-controls": controls,
        "20261001-verified-research": verifiedResearch,
        "20261001-windowed-discovery": windowedDiscovery,
        "20261001-worldwide-discovery": webDiscovery,
        "20261001-worldwide-lead-intelligence": leadIntelligence,
        "20261001-worldwide-review-status": reviewStatus,
        "20261001-worldwide-source-exploration": sourceExploration,
        "20261001-worldwide-strategy-reasoning": strategyReasoning,
      }),
    },
  });
  const result = await migrator.migrateToLatest();

  if (result.error) {
    throw new Error("ScoutAlert database migration failed.", {
      cause: result.error,
    });
  }
}
