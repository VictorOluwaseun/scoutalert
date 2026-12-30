import type { ScoutDraft } from "../types";

/** Describes the delivery settings that take effect when the user starts this scout. */
export function AlertNotice({
  draft,
}: {
  draft: Pick<ScoutDraft, "frequency">;
}) {
  const notice = {
    daily:
      "We’ll email new matches right away. Your daily digest can include one reminder per match after 48 hours.",
    weekly:
      "Your weekly digest can include new matches and one reminder per match.",
    dashboard: "Matches will appear on your dashboard only.",
  };

  return (
    <p id="alert-notice" className="scout-subtle">
      {notice[draft.frequency]} Manage alerts on your dashboard.
    </p>
  );
}
