import {
  admitBetaScout,
  type BetaAccessPolicy,
  type BetaAdmissionRecords,
} from "../../onboarding/domain/beta-access.js";
import { ReviewSearchDraft } from "../../onboarding/application/review-search-draft.js";
import { validateScoutAlerts } from "../../onboarding/domain/validate-scout-alerts.js";
import type {
  ActivatedScout,
  ScoutAlerts,
} from "../../onboarding/domain/scout-activation.js";
import type {
  SearchDraft,
  SearchIssue,
} from "../../onboarding/domain/search-draft.js";

/** Owner-editable snapshot. Its version fences changes to either the search or its delivery settings. */
export interface ManagedScout extends ActivatedScout {
  version: number;
}

/** A confirmed command carries the revision actually reviewed by the person and a retry identity. */
export type ScoutChange = { key: string; version: number } & (
  | { action: "update"; search: SearchDraft; alerts: ScoutAlerts }
  | { action: "alerts"; alerts: ScoutAlerts }
  | { action: "pause" | "resume" }
);

/** Expected lifecycle failures contain only public codes and field validation guidance. */
export class ScoutManagementError extends Error {
  /** Identifies safe missing-record, concurrent-edit or validation failures without personal data. */
  constructor(
    public readonly code:
      | "scout_not_found"
      | "scout_changed"
      | "request_conflict"
      | "search_needs_changes",
    public readonly issues?: SearchIssue[],
  ) {
    super(code);
    this.name = "ScoutManagementError";
  }
}

/** Transaction-scoped records serialize owner effects and commit revised state with discovery intent. */
export interface ScoutManagementRecords {
  /** Admission shares the lifecycle transaction and owner lock. */
  beta: BetaAdmissionRecords;
  /** Serializes lifecycle, feedback and delivery reservations for this owner. */
  lockOwner(ownerId: string): Promise<void>;
  /** Reads a prior command receipt after acquiring the owner lock. */
  receipt(
    ownerId: string,
    key: string,
  ): Promise<{ fingerprint: string; scout: ManagedScout } | null>;
  /** Locks the current scout and its preferences within this owner's scope. */
  find(ownerId: string, scoutId: string): Promise<ManagedScout | null>;
  /** Writes a new search revision and invalidates results from the superseded search. */
  save(ownerId: string, scout: ManagedScout, at: Date): Promise<void>;
  /** Revises delivery eligibility without disturbing recommendations or in-flight discovery. */
  savePreferences(ownerId: string, scout: ManagedScout): Promise<void>;
  /** Records the explicit alert choice confirmed by an edit, independently of pause/resume. */
  recordConsent(ownerId: string, scout: ManagedScout, at: Date): Promise<void>;
  /** Creates a unique durable refresh intent for the new active revision. */
  requestDiscovery(
    ownerId: string,
    scout: ManagedScout,
    at: Date,
  ): Promise<void>;
  /** Retains the immutable result so a lost-response retry has no duplicate effects. */
  saveReceipt(
    ownerId: string,
    key: string,
    fingerprint: string,
    scout: ManagedScout,
    at: Date,
  ): Promise<void>;
}

/** Native transaction participation remains behind the inward repository boundary. */
export abstract class ScoutManagementRepository {
  /** Returns current state for one verified owner only. */
  abstract find(ownerId: string, scoutId: string): Promise<ManagedScout | null>;
  /** Rolls back every participating write on validation, concurrency or persistence failure. */
  abstract transaction<T>(
    work: (records: ScoutManagementRecords) => Promise<T>,
  ): Promise<T>;
  /** Canonical digest of target and confirmed command, independent of object key ordering. */
  abstract fingerprint(scoutId: string, input: ScoutChange): string;
}

/** Applies explicit user changes without altering reusable personal facts or calling external providers. */
export class ManageScout {
  /** Receives repository, shared search rules and clock through composition. */
  constructor(
    private readonly records: ScoutManagementRepository,
    private readonly review: ReviewSearchDraft,
    private readonly now: () => Date,
    private readonly betaPolicy?: BetaAccessPolicy,
  ) {}

  /** Rejects stale edits, preserves discovery for delivery changes and replays the original receipt on retry. */
  async execute(
    ownerId: string,
    scoutId: string,
    input: ScoutChange,
  ): Promise<ManagedScout> {
    this.validate(input);
    const fingerprint = this.records.fingerprint(scoutId, input);

    return this.records.transaction(async (records) => {
      await records.lockOwner(ownerId);
      const receipt = await records.receipt(ownerId, input.key);

      if (receipt && receipt.fingerprint !== fingerprint) {
        throw new ScoutManagementError("request_conflict");
      }

      if (receipt) {
        return receipt.scout;
      }

      const current = await records.find(ownerId, scoutId);

      if (!current) {
        throw new ScoutManagementError("scout_not_found");
      }

      if (current.version !== input.version) {
        throw new ScoutManagementError("scout_changed");
      }

      const search = input.action === "update" ? input.search : current.search;
      const preferencesOnly =
        input.action === "alerts" ||
        (input.action === "update" && this.sameSearch(search, current.search));
      const scout: ManagedScout = {
        ...current,
        search,
        name: preferencesOnly
          ? current.name
          : search.name.trim() || `${search.target.trim()} scout`,
        alerts: "alerts" in input ? input.alerts : current.alerts,
        status:
          input.action === "pause"
            ? "paused"
            : input.action === "resume"
              ? "active"
              : current.status,
        version: current.version + 1,
        discovery: preferencesOnly ? current.discovery : "pending",
      };
      if (!preferencesOnly && this.betaPolicy && scout.status === "active") {
        await admitBetaScout(records.beta, this.betaPolicy, ownerId, scoutId);
      }

      const at = this.now();
      if (!preferencesOnly) {
        await records.save(ownerId, scout, at);
      }
      await records.savePreferences(ownerId, scout);

      if ("alerts" in input) {
        await records.recordConsent(ownerId, scout, at);
      }

      if (!preferencesOnly && scout.status === "active") {
        await records.requestDiscovery(ownerId, scout, at);
      }

      await records.saveReceipt(ownerId, input.key, fingerprint, scout, at);

      return scout;
    });
  }

  /** Full-form clients can submit the same flat search snapshot with a new delivery schedule. */
  private sameSearch(left: SearchDraft, right: SearchDraft): boolean {
    const fields = Object.keys({ ...left, ...right }) as (keyof SearchDraft)[];
    return fields.every((field) => left[field] === right[field]);
  }

  /** Validates only the settings that the user submitted. */
  private validate(input: ScoutChange): void {
    if (input.action === "alerts") {
      validateScoutAlerts(input.alerts);
      return;
    }
    if (input.action !== "update") {
      return;
    }

    const review = this.review.execute(input.search);

    if (!review.ready) {
      throw new ScoutManagementError("search_needs_changes", review.issues);
    }

    validateScoutAlerts(input.alerts);
  }
}
