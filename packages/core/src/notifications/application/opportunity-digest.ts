import {
  promptWindow,
  isPromptMatch,
  hasOutdatedAssessment,
  hasUnavailablePosting,
} from "./prompt-policy.js";
import type { SearchDraft } from "../../onboarding/domain/search-draft.js";
import type { ScoutAlerts } from "../../onboarding/domain/scout-activation.js";
import type { OpportunityView } from "../../scouting/domain/discovery.js";
import { EmailProvider, EmailSubmissionError } from "./ports/email-provider.js";
import {
  EmailTemplates,
  type OpportunityEmailItem,
} from "./ports/email-templates.js";

/** Versioned contribution captured for consent and evidence rechecks immediately before dispatch. */
export interface DigestCandidate {
  ownerId: string;
  scoutId: string;
  scoutVersion: number;
  preferenceVersion: number;
  postingVersion: number;
  /** Original accepted delivery, present only when its single reminder is due. */
  followUpTo?: string | null;
  alerts: ScoutAlerts;
  search: SearchDraft;
  opportunity: OpportunityView;
}

/** Recipient-level ledger record; a stable ID traces provider acceptance without claiming SMTP deduplication. */
export interface PreparedDigest {
  id: string;
  recipient: string;
  opportunities: OpportunityEmailItem[];
}

/** Owns current consent checks and atomic recipient/window reservations. */
export abstract class OpportunityDeliveryRepository {
  /** Scans fairly for maintenance, or only this owner's immediate subscriptions after a match. */
  abstract candidates(ownerId?: string): Promise<DigestCandidate[]>;
  /** Rechecks every current version/consent and claims one delivery across contributing scouts. */
  abstract prepare(
    ownerId: string,
    window: string,
    candidates: DigestCandidate[],
  ): Promise<PreparedDigest | null>;
  /** Persists a provider outcome; ambiguous/submitting deliveries are retained and never automatically resent. */
  abstract finish(
    id: string,
    status: "accepted" | "rejected" | "unknown",
    messageId?: string,
  ): Promise<void>;
  /** Makes a lost acknowledgement visible, keeping its reserved items to prevent duplicate external effects. */
  abstract recoverUncertain(): Promise<void>;
}

/** Computes a local digest window, allowing recovery later the same day; repeated DST hours share one identity. */
export function digestWindow(alerts: ScoutAlerts, now: Date): string | null {
  if (!alerts.consent || alerts.frequency === "dashboard") {
    return null;
  }

  const fields = new Intl.DateTimeFormat("en-CA", {
    timeZone: alerts.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const parts = Object.fromEntries(
    fields.map((part) => [part.type, part.value]),
  );

  if (`${parts.hour}:${parts.minute}` < alerts.deliveryTime) {
    return null;
  }

  if (
    alerts.frequency === "weekly" &&
    parts.weekday?.toLowerCase() !== alerts.weekday.toLowerCase()
  ) {
    return null;
  }

  return `digest:${alerts.timezone}:${parts.year}-${parts.month}-${parts.day}:${alerts.deliveryTime}`;
}

/** A saved digest on its own, including an older subscription, never enables unscheduled sends. */
export function immediateAlertsEnabled(alerts: ScoutAlerts): boolean {
  return (
    alerts.frequency === "daily" &&
    alerts.consent &&
    alerts.consentVersion === "opportunity-alerts-v3" &&
    alerts.immediateAlerts === true &&
    !alerts.promptAlerts
  );
}

/** Only acceptance of the original email starts the elapsed-time wait, independent of local clock changes. */
export function followUpDueAt(acceptedAt: Date): Date {
  return new Date(acceptedAt.getTime() + 48 * 60 * 60_000);
}

/** The initial scan and the locked recheck must agree on eligibility. Reminders only belong in a scheduled digest. */
export function deliveryWindows(
  candidate: Pick<
    DigestCandidate,
    "alerts" | "opportunity" | "search" | "followUpTo"
  >,
  now: Date,
  immediateOnly = false,
): string[] {
  const { alerts, opportunity, search } = candidate;
  if (
    hasOutdatedAssessment(opportunity) ||
    hasUnavailablePosting(opportunity, now)
  ) {
    return [];
  }

  const evidence = opportunity.availability;
  if (
    candidate.followUpTo &&
    (immediateOnly || (evidence && evidence.status !== "available"))
  ) {
    return [];
  }

  if (candidate.followUpTo) {
    const digest = digestWindow(alerts, now);
    return digest ? [digest] : [];
  }

  const windows: string[] = [];
  if (immediateAlertsEnabled(alerts)) {
    windows.push("immediate");
  }
  if (immediateOnly) {
    return windows;
  }

  const prompt = promptWindow(alerts, now);
  if (prompt && isPromptMatch(opportunity, search, now)) {
    windows.push(prompt);
  }
  const digest = digestWindow(alerts, now);
  if (digest) {
    windows.push(digest);
  }
  return windows;
}

/** Claims immediate batches first, then strong matches and digests through the same item ledger. */
export class DeliverOpportunityDigests {
  /** Receives inward ledger and mail ports; application code never accesses SMTP or database clients. */
  constructor(
    private readonly records: OpportunityDeliveryRepository,
    private readonly email: EmailProvider,
    private readonly templates: EmailTemplates,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** An owner trigger bypasses the shared cursor and scheduled mail. Maintenance recovers interrupted work. */
  async execute(now: Date, ownerId?: string): Promise<number> {
    const startedAt = this.now().getTime();
    if (ownerId === undefined) {
      await this.records.recoverUncertain();
    }
    const groups = new Map<
      string,
      { owner: string; window: string; candidates: DigestCandidate[] }
    >();

    for (const candidate of await this.records.candidates(ownerId)) {
      if (ownerId !== undefined && candidate.ownerId !== ownerId) {
        continue;
      }
      const windows = deliveryWindows(candidate, now, ownerId !== undefined);

      for (const window of windows) {
        const key = `${candidate.ownerId}:${window}`;
        const group = groups.get(key) ?? {
          owner: candidate.ownerId,
          window,
          candidates: [],
        };
        group.candidates.push(candidate);
        groups.set(key, group);
      }
    }

    let accepted = 0;
    const priority = (window: string) =>
      window === "immediate" ? 0 : window.startsWith("prompt:") ? 1 : 2;
    const ordered = [...groups.values()].sort(
      (a, b) => priority(a.window) - priority(b.window),
    );
    const attempted = new Set<string>();

    for (const group of ordered) {
      if (this.now().getTime() - startedAt > 120_000) {
        return accepted;
      }

      const candidates = group.candidates.filter(
        (item) => !attempted.has(`${group.owner}:${item.opportunity.id}`),
      );
      if (!candidates.length) {
        continue;
      }

      const delivery = await this.records.prepare(
        group.owner,
        group.window,
        candidates,
      );

      if (!delivery) {
        continue;
      }

      for (const item of delivery.opportunities) {
        attempted.add(`${group.owner}:${item.id}`);
      }

      try {
        const submission = await this.email.send({
          id: delivery.id,
          recipient: delivery.recipient,
          ...this.templates.opportunities({
            kind:
              group.window === "immediate"
                ? "immediate"
                : group.window.startsWith("prompt:")
                  ? "prompt"
                  : "digest",
            opportunities: delivery.opportunities,
          }),
        });
        await this.records.finish(
          delivery.id,
          "accepted",
          submission.providerMessageId,
        );
        accepted++;
      } catch (error) {
        await this.records.finish(
          delivery.id,
          error instanceof EmailSubmissionError && error.outcome === "rejected"
            ? "rejected"
            : "unknown",
        );
      }
    }

    return accepted;
  }
}
