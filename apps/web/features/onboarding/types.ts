export type Stage =
  | "goal"
  | "focus"
  | "preferences"
  | "review"
  | "email"
  | "verify"
  | "ready"
  | "explore";
export type Category = "employment" | "contracts" | "services";
export type Arrangement = "remote" | "hybrid" | "onsite" | "open" | "unknown";
export type Frequency = "daily" | "weekly" | "dashboard";

/** Browser-only view model; it contains no account, verified identity, or delivery state. */
export interface ScoutDraft {
  goal: string;
  category: Category;
  /** An editable work type is available, either suggested by the brief or chosen explicitly. */
  workTypeChosen: boolean;
  target: string;
  name: string;
  arrangement: Arrangement;
  arrangementRequired: boolean;
  residence: string;
  workLocations: string;
  background: string;
  authorizationLocations?: string;
  sponsorshipNeed?: "not_needed" | "needed" | "unknown";
  authorizationConfirmed?: boolean;
  minimumPay: string;
  currency: "USD" | "EUR" | "GBP" | "NGN";
  payPeriod: "year" | "month" | "hour" | "project";
  unknownEligibility: "review" | "exclude";
  undisclosedPay: "include" | "exclude";
  frequency: Frequency;
  timezone: string;
  deliveryTime: string;
  weekday: string;
}

export interface StepProps {
  draft: ScoutDraft;
  /** Updates presentation state; no interpretation, persistence query, or remote work is performed. */
  update: (patch: Partial<ScoutDraft>) => void;
  /** Advances after the screen's applicable local or server validation succeeds. */
  next: () => void;
  error: string;
}

/** Suggests daily delivery for a new scout. Nothing is scheduled until activation. */
export function createDraft(): ScoutDraft {
  return {
    goal: "",
    category: "employment",
    workTypeChosen: false,
    target: "",
    name: "",
    arrangement: "unknown",
    arrangementRequired: false,
    residence: "",
    workLocations: "",
    background: "",
    authorizationLocations: "",
    sponsorshipNeed: "unknown",
    authorizationConfirmed: false,
    minimumPay: "",
    currency: "USD",
    payPeriod: "year",
    unknownEligibility: "review",
    undisclosedPay: "include",
    frequency: "daily",
    timezone: "",
    deliveryTime: "08:00",
    weekday: "Monday",
  };
}
