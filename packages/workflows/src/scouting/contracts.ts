/** Serializable execution identity; business authorization is rechecked by each activity's core use case. */
export interface ScoutRunInput {
  scoutId: string;
  ownerId: string;
  version: number;
  runId: string;
  /** Older workflow histories omit the initial generation. */
  dispatchGeneration?: number;
}

/** Workflow/activity boundary carries IDs and small outcomes, never source snapshots or personal briefs. */
export interface ScoutingActivities {
  /** Advances one native public page or availability check with durable shared budgets. */
  discoverSocial(): Promise<"done" | "waiting" | "progress">;
  /** Revisits one due shared source, retaining evidence and durable subscriber dispatch. */
  monitorSources(): Promise<"done" | "waiting" | "progress">;
  /** Admits one current-revision public discovery step, reusing work across overlapping scouts. */
  discoverWeb(input: ScoutRunInput): Promise<"done" | "waiting" | "progress">;
  /** Reviews public demand and source evidence under the shared AI budget before private matching. */
  reviewDiscoveryLeads(
    input: ScoutRunInput,
  ): Promise<"done" | "waiting" | "progress">;
  /** Refreshes shared evidence once under a repository lease. */
  refreshSource(source: string): Promise<void>;
  /** Attempts a bounded private matching pass on current authoritative inputs. */
  scout(input: ScoutRunInput): Promise<"done" | "waiting" | "progress">;
  /** Records a terminal run failure without replacing a newer revision. */
  failRun(input: ScoutRunInput): Promise<void>;
  /** Reconciles one fair, bounded batch of scouts into durable dispatch intents. */
  reconcile(epoch: string): Promise<number>;
  /** Checks a finite batch of public posting revisions with durable shared leases. */
  researchAvailability(): Promise<number>;
  /** With an owner, checks new matches immediately. Without one, runs scheduled delivery and recovery. */
  deliverDigests(ownerId?: string): Promise<number>;
}
