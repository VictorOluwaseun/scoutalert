import type { SearchDraft } from "../../onboarding/domain/search-draft.js";
import {
  designJobTerms,
  publicSearchTarget,
} from "../domain/public-search-target.js";
import {
  clientRequestQueries,
  clientRequestFreshness,
} from "./client-request-search.js";
import type {
  DiscoveryPlan,
  SearchCapability,
  DiscoveryLimits,
} from "../domain/contracts.js";

/** Freezes public intent; adaptive cases reserve part of their document budget for evidence-led follow-ups. */
export function planDiscovery(
  search: SearchDraft,
  version: number,
  maximumDocuments: number,
  capability?: SearchCapability,
  adaptive = false,
  exploration?: DiscoveryLimits["exploration"],
): DiscoveryPlan {
  const target = publicSearchTarget(search.target) ?? "";
  const publicTarget =
    search.category === "employment"
      ? designJobTerms(target, search.arrangement === "remote")
      : target;
  const arrangement = search.arrangement === "remote" ? " remote" : "";
  const demand = search.category === "services" ? '"looking for"' : "hiring";
  const intent =
    search.category === "employment" ? "jobs" : "freelance projects";
  const queries =
    search.category === "services"
      ? clientRequestQueries(
          [publicTarget],
          "client-demand-v8",
          search.arrangement === "remote",
        ).slice(0, 4)
      : [
          `${publicTarget}${arrangement} ${intent}`,
          `${publicTarget}${arrangement} ${demand}`,
          `site:x.com ${publicTarget} ${demand}`,
          `site:linkedin.com/posts ${publicTarget} ${demand}`,
        ];

  return {
    policy: adaptive ? "public-intent-v2" : "public-intent-v1",
    scoutVersion: version,
    category: search.category,
    queries: !publicTarget
      ? []
      : queries.map((query) => ({
          query,
          language: capability?.language ?? "en",
          country: capability?.country ?? null,
          freshness:
            search.category === "services"
              ? clientRequestFreshness(query, "client-demand-v8")
              : "month",
          page: 1,
          limit: 10,
        })),
    maximumDocuments,
    deadlineSeconds: 240,
    continuation: "explore_on_next_run",
    blockedReason: publicTarget ? null : "public_intent_required",
    ...(adaptive
      ? {
          exploration: {
            ...(search.category === "services"
              ? { queryPolicy: "client-demand-v8" as const }
              : {}),
            target: publicTarget,
            remote: search.arrangement === "remote",
            maximumRounds: exploration?.maximumRounds ?? 4,
            maximumSearches: 6,
            maximumDepth: exploration?.maximumDepth ?? 2,
            maximumSourcePages: exploration?.maximumSourcePages ?? 3,
          },
        }
      : {}),
  };
}
