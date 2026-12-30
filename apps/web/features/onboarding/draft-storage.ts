import { createDraft, type ScoutDraft, type Stage } from "./types";
import { briefPayPeriod, suggestBrief } from "./brief-suggestions";

const key = "scoutalert:onboarding-preview:v1";
const lifetime = 7 * 24 * 60 * 60 * 1000;
const restorableStages: Stage[] = [
  "goal",
  "focus",
  "preferences",
  "review",
  "email",
];
const enumValues = {
  category: ["employment", "contracts", "services"],
  arrangement: ["remote", "hybrid", "onsite", "open", "unknown"],
  currency: ["USD", "EUR", "GBP", "NGN"],
  payPeriod: ["year", "month", "hour", "project"],
  unknownEligibility: ["review", "exclude"],
  undisclosedPay: ["include", "exclude"],
  frequency: ["daily", "weekly", "dashboard"],
  weekday: [
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
  ],
};

/** Keeps the schedule but never restores consent flags or opts a draft into extra prompt emails. */
function sanitizeDraft(draft: ScoutDraft): ScoutDraft {
  const fields = Object.keys(createDraft()) as (keyof ScoutDraft)[];
  const brief = Object.fromEntries(
    fields.map((field) => [field, draft[field] ?? createDraft()[field]]),
  ) as unknown as ScoutDraft;

  return {
    ...brief,
    workTypeChosen: draft.workTypeChosen ?? Boolean(draft.target.trim()),
  };
}

/** Restores editable progress only when the brief has enough information for that screen. */
function restoreStage(draft: ScoutDraft, storedStage: unknown): Stage {
  if (!draft.goal.trim()) {
    return "goal";
  }

  const stage = restorableStages.includes(storedStage as Stage)
    ? (storedStage as Stage)
    : "email";

  if (stage !== "goal" && !draft.target.trim()) {
    return "goal";
  }

  return stage;
}

/** Treats malformed JSON as an invalid draft, separately from unavailable browser storage. */
function parseSnapshot(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Validates browser data before restoring it; account/contact information is never in this schema. */
function isDraft(value: unknown): value is ScoutDraft {
  if (!value || typeof value !== "object") {
    return false;
  }

  const record = value as Record<string, unknown>;
  const validTypes = Object.entries(createDraft()).every(
    ([field, fallback]) =>
      ([
        "workTypeChosen",
        "authorizationLocations",
        "sponsorshipNeed",
        "authorizationConfirmed",
      ].includes(field) &&
        record[field] === undefined) ||
      typeof record[field] === typeof fallback,
  );
  const validAuthorization =
    record.sponsorshipNeed === undefined ||
    ["needed", "not_needed", "unknown"].includes(
      String(record.sponsorshipNeed),
    );
  const validEnums = Object.entries(enumValues).every(([field, options]) =>
    options.includes(String(record[field])),
  );
  const withinLimits = Object.values(record).every(
    (item) => typeof item !== "string" || item.length <= 4000,
  );

  return validTypes && validEnums && validAuthorization && withinLimits;
}

/** Removes the editable brief after activation or an explicit discard, tolerating unavailable storage. */
export function clearDraft(): boolean {
  try {
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** Restores an expiring draft, or clears only the brief for an explicit fresh start; blocked storage stays usable. */
export async function loadDraft(freshStart = false): Promise<{
  draft: ScoutDraft;
  stage: Stage;
  available: boolean;
}> {
  const fresh = createDraft();
  fresh.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  try {
    if (freshStart) {
      localStorage.removeItem(key);

      return { draft: fresh, stage: "goal", available: true };
    }

    const raw = localStorage.getItem(key);

    if (!raw) {
      return { draft: fresh, stage: "goal", available: true };
    }

    const stored = parseSnapshot(raw);

    if (!stored || typeof stored !== "object") {
      localStorage.removeItem(key);

      return { draft: fresh, stage: "goal", available: true };
    }

    const snapshot = stored as {
      draft: unknown;
      stage: unknown;
      savedAt: unknown;
    };
    const validTime =
      typeof snapshot.savedAt === "number" &&
      snapshot.savedAt <= Date.now() &&
      Date.now() - snapshot.savedAt < lifetime;

    if (!isDraft(snapshot.draft) || !validTime) {
      localStorage.removeItem(key);

      return { draft: fresh, stage: "goal", available: true };
    }

    const draft = sanitizeDraft(snapshot.draft);
    draft.timezone ||= fresh.timezone;
    if (
      snapshot.draft.workTypeChosen === undefined &&
      !draft.target &&
      draft.goal.trim()
    ) {
      const suggestion = suggestBrief(draft.goal);
      draft.target = suggestion.target;
      draft.category = suggestion.category ?? draft.category;
      draft.payPeriod = briefPayPeriod(draft, suggestion.category);
      draft.workTypeChosen = Boolean(suggestion.category);
      const inferArrangement = draft.arrangement === "unknown";
      draft.arrangement = inferArrangement
        ? suggestion.arrangement
        : draft.arrangement;
      draft.arrangementRequired = inferArrangement
        ? suggestion.arrangementRequired
        : draft.arrangementRequired;
    }
    return {
      draft,
      stage: restoreStage(draft, snapshot.stage),
      available: true,
    };
  } catch {
    return { draft: fresh, stage: "goal", available: false };
  }
}

/** Stores only the brief and safe progress; empty drafts are removed and verification is never restored. */
export async function saveDraft(
  draft: ScoutDraft,
  stage: Stage,
): Promise<boolean> {
  if (!draft.goal.trim()) {
    return clearDraft();
  }

  try {
    const safeStage = restorableStages.includes(stage) ? stage : "email";
    localStorage.setItem(
      key,
      JSON.stringify({
        draft: sanitizeDraft(draft),
        stage: safeStage,
        savedAt: Date.now(),
      }),
    );

    return true;
  } catch {
    return false;
  }
}
