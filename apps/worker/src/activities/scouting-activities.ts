import {
  RefreshSource,
  ResearchAvailability,
  ScoutOpportunities,
  ScoutingRepository,
  type ScoutRunRequest,
} from "@repo/core/scouting";
import { DeliverOpportunityDigests } from "@repo/core/notifications";
import {
  DiscoverWeb,
  DiscoverSocial,
  ReviewDiscoveryLeads,
  LearnSourceMonitoring,
  MonitorSources,
} from "@repo/core/discovery";

/** Thin activity host delegates business decisions to shared framework-independent use cases. */
export class ScoutingActivityHost {
  /** Receives use cases and an inward persistence contract through Nest composition. */
  constructor(
    private readonly refresh: RefreshSource,
    private readonly matching: ScoutOpportunities,
    private readonly records: ScoutingRepository,
    private readonly delivery: DeliverOpportunityDigests,
    private readonly research: ResearchAvailability,
    private readonly web: DiscoverWeb,
    private readonly leadReviews: ReviewDiscoveryLeads,
    private readonly learning?: LearnSourceMonitoring,
    private readonly monitoring?: MonitorSources,
    private readonly social?: DiscoverSocial,
  ) {}

  /** Advances one shared public search or evidence step with durable budgets and revision checks. */
  discoverWeb(input: ScoutRunRequest) {
    return this.web.execute(input);
  }

  /** Shares public demand classification and source extraction before private fit assessment. */
  async reviewDiscoveryLeads(input: ScoutRunRequest) {
    await this.web.endWindow(input);
    const result = await this.leadReviews.execute(input);
    if (result === "done") {
      await this.learning?.execute(input);
    }
    return result;
  }

  /** Advances a finite shared source check independently of private search and matching concurrency. */
  monitorSources() {
    return this.monitoring?.execute() ?? Promise.resolve("done" as const);
  }

  /** Advances one shared native page or post refresh without using the generic HTML document pool. */
  discoverSocial() {
    return this.social?.execute() ?? Promise.resolve("done" as const);
  }

  /** Refreshes one server-approved public board; the repository collapses duplicate attempts. */
  refreshSource(source: string) {
    return this.refresh.execute(source, new Date());
  }

  /** Executes a private bounded match attempt with current owner and version checks. */
  scout(input: ScoutRunRequest) {
    return this.matching.execute(input);
  }

  /** Records terminal failure, preserving newer revisions and runs. */
  failRun(input: ScoutRunRequest) {
    return this.records.fail(input);
  }

  /** Produces durable refresh intents for the least recently requested scouts. */
  async reconcile(epoch: string) {
    let total = 0;

    for (let batch = 0; batch < 10; batch++) {
      const processed = await this.records.reconcile(epoch, new Date());
      total += processed;

      if (processed < 500) {
        return total;
      }
    }

    return total;
  }

  /** Performs a bounded shared employer-source check without occupying the matching or mail pools. */
  researchAvailability() {
    return this.research.execute();
  }

  /** Owner-scoped calls follow matching. Unscoped maintenance checks every due delivery mode. */
  deliverDigests(ownerId?: string) {
    return this.delivery.execute(new Date(), ownerId);
  }
}
