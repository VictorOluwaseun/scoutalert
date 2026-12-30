import { exampleDetails } from "./fixtures";
import type { Arrangement, Category, ScoutDraft } from "./types";

const workTypes: [Category, RegExp][] = [
  [
    "employment",
    /\b(jobs?|roles?|positions?|employment|full[- ]time|part[- ]time|internships?)\b/i,
  ],
  ["contracts", /\b(contracts?|contracting|contractor|fixed[- ]term)\b/i],
  ["services", /\b(clients?|projects?|customers?|gigs?)\b/i],
];
const workModes: [Arrangement, RegExp][] = [
  ["remote", /\b(remote(?:ly)?|work from home)\b/i],
  ["hybrid", /\bhybrid\b/i],
  ["onsite", /\bon[- ]?site\b/i],
];

/** Gives a draft a sensible unit when a new work type is chosen, preserving an existing budget. */
export function briefPayPeriod(draft: ScoutDraft, category?: Category) {
  if (
    draft.minimumPay ||
    (draft.workTypeChosen && category === draft.category)
  ) {
    return draft.payPeriod;
  }
  if (category === "services") {
    return "project";
  }
  return category === "contracts" ? "hour" : "year";
}

/** Offers editable labels from the writer's words. Conflicting or negated work types require a choice. */
export function suggestBrief(goal: string) {
  const example = exampleDetails(goal);
  const wanted = goal
    .trim()
    .replace(/^.*?\b(?:looking for|searching for|seeking)\s+/i, "")
    .replace(/^(?:please\s+)?(?:find|show|get)\s+(?:me\s+)?/i, "");
  const typeText = wanted
    .replace(/\bproject (management|managers?|coordinators?)\b/gi, "$1")
    .replace(/\bcontract (?:jobs?|roles?|positions?)\b/gi, "contract");
  const types = workTypes.filter(([, pattern]) => pattern.test(typeText));
  const uncertain =
    /\b(?:avoid|excluding|except|no|not)\s+(?:\w+\s+)?(?:jobs?|roles?|contracts?|projects?|clients?)\b/i.test(
      typeText,
    );
  const category =
    example.category ??
    (types.length === 1 && !uncertain ? types[0]![0] : undefined);
  const modes = workModes.filter(([, pattern]) => pattern.test(goal));
  const negativeMode =
    /\b(?:no|not|except|excluding)\s+(?:fully\s+)?(?:remote|hybrid|on[- ]?site)\b/i.test(
      goal,
    );
  const arrangement =
    example.arrangement ??
    (modes.length === 1 && !negativeMode ? modes[0]![0] : "unknown");
  const arrangementRequired =
    arrangement !== "unknown" &&
    /\b(?:(?:must be|only|exclusively)\s+(?:fully\s+)?(?:remote|hybrid|on[- ]?site)|(?:remote|hybrid|on[- ]?site)[- ]only)\b/i.test(
      goal,
    );
  const phrase = wanted
    .replace(
      /^(?:an?\s+)?(?:paid\s+)?(?:fully\s+)?(?:remote|hybrid|on[- ]?site)(?:[- ]only)?\s+/i,
      "",
    )
    .replace(/\s+(?:I can|where I|based in|that (?:I|let)|ideally)\b.*$/i, "")
    .replace(
      /\s+(?:projects?|jobs?|roles?|positions?|contracts?)\b[.!]?\s*$/i,
      "",
    )
    .replace(/[.!?]+$/, "")
    .trim();
  const target = example.target ?? (phrase || goal.trim()).slice(0, 200).trim();
  return {
    category,
    target,
    arrangement,
    arrangementRequired,
    residence: example.residence ?? "",
    background: example.background ?? "",
  };
}

/** Updates suggestions while retaining a user's corrections. Clearing the brief resets its suggestions. */
export function changeBrief(
  draft: ScoutDraft,
  goal: string,
): Partial<ScoutDraft> {
  const previous = suggestBrief(draft.goal);
  const next = suggestBrief(goal);
  const editing = Boolean(goal.trim() && draft.goal.trim());
  const keepCategory =
    editing && draft.workTypeChosen && draft.category !== previous.category;
  const category = keepCategory ? draft.category : next.category;
  const arrangement =
    editing && draft.arrangement !== previous.arrangement
      ? draft.arrangement
      : next.arrangement;
  const keepRequirement =
    editing &&
    arrangement === draft.arrangement &&
    draft.arrangementRequired !== previous.arrangementRequired;
  return {
    goal,
    category: category ?? "employment",
    workTypeChosen: Boolean(category),
    target:
      editing && draft.target !== previous.target ? draft.target : next.target,
    residence:
      draft.residence !== previous.residence ? draft.residence : next.residence,
    background:
      draft.background !== previous.background
        ? draft.background
        : next.background,
    arrangement,
    arrangementRequired: keepRequirement
      ? draft.arrangementRequired
      : arrangement === next.arrangement && next.arrangementRequired,
    payPeriod: briefPayPeriod(draft, category),
  };
}
