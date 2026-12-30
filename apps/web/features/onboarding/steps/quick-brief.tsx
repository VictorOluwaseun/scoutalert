import { Button } from "@repo/ui/components/button";
import { Icon } from "@repo/ui/components/icon";
import { briefPayPeriod, changeBrief } from "../brief-suggestions";
import { Field, FormError, SelectInput } from "../components/form-parts";
import { AlertNotice } from "../components/alert-notice";
import { RotatingHeadline } from "../components/rotating-headline";
import {
  arrangementLabels,
  categories,
  categoryLabels,
  examples,
} from "../fixtures";
import type { Arrangement, Category, StepProps } from "../types";

/** Starts a search from one brief; corrections and advanced preferences are available before activation. */
export function QuickBrief({
  draft,
  update,
  next,
  error,
  busy,
  saving,
  signedIn,
  advanced,
}: StepProps & {
  busy: boolean;
  saving: boolean;
  signedIn: boolean;
  advanced: () => void;
}) {
  const hasGoal = Boolean(draft.goal.trim());
  const chooseType = (
    <div className="scout-field">
      <label htmlFor="brief-category">
        {draft.workTypeChosen
          ? "Type of work"
          : "Which kind of work do you mean?"}
      </label>
      <SelectInput
        id="brief-category"
        aria-invalid={Boolean(error && !draft.workTypeChosen)}
        aria-describedby={
          error && !draft.workTypeChosen ? "brief-error" : undefined
        }
        value={draft.workTypeChosen ? draft.category : ""}
        onChange={(e) => {
          const category = e.target.value as Category;
          update({
            category,
            workTypeChosen: true,
            payPeriod: briefPayPeriod(draft, category),
          });
        }}
      >
        {!draft.workTypeChosen && (
          <option value="" disabled>
            Choose a work type
          </option>
        )}
        {categories.map((item) => (
          <option key={item.value} value={item.value}>
            {item.title}
          </option>
        ))}
      </SelectInput>
    </div>
  );
  return (
    <section className="scout-goal-step">
      <RotatingHeadline />
      <p className="scout-lede">
        Describe the work you want. Your scout will look for opportunities and
        check them against your brief.
      </p>
      <form
        noValidate
        className="scout-goal-form"
        inert={saving}
        aria-busy={busy}
        onSubmit={(e) => {
          e.preventDefault();
          next();
        }}
      >
        <label htmlFor="goal">What would you like your scout to find?</label>
        <div className="scout-prompt-box">
          <textarea
            id="goal"
            rows={3}
            maxLength={4000}
            value={draft.goal}
            aria-invalid={Boolean(error && !hasGoal)}
            aria-describedby={error && !hasGoal ? "brief-error" : undefined}
            onChange={(e) => update(changeBrief(draft, e.target.value))}
            placeholder="Find remote website redesign projects I can do from Nigeria."
          />
        </div>
        {hasGoal && (
          <div className="scout-quick-summary">
            {!draft.workTypeChosen && chooseType}
            <div className="scout-brief-line">
              <Icon name="compass" size={20} />
              <span>
                {[
                  draft.workTypeChosen && categoryLabels[draft.category],
                  draft.target,
                  draft.arrangement !== "unknown" &&
                    (draft.arrangementRequired
                      ? `${arrangementLabels[draft.arrangement]} only`
                      : arrangementLabels[draft.arrangement]),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </div>
            <details>
              <summary>Edit search details</summary>
              <div className="scout-quick-fields">
                {draft.workTypeChosen && chooseType}
                <Field
                  id="target"
                  label="Role or service"
                  value={draft.target}
                  maxLength={200}
                  aria-invalid={Boolean(error && !draft.target.trim())}
                  aria-describedby={
                    error && !draft.target.trim() ? "brief-error" : undefined
                  }
                  onChange={(e) => update({ target: e.target.value })}
                />
                <div className="scout-field">
                  <label htmlFor="brief-arrangement">Work arrangement</label>
                  <SelectInput
                    id="brief-arrangement"
                    value={draft.arrangement}
                    onChange={(e) => {
                      const arrangement = e.target.value as Arrangement;
                      update({
                        arrangement,
                        arrangementRequired:
                          draft.arrangementRequired &&
                          arrangement !== "open" &&
                          arrangement !== "unknown",
                      });
                    }}
                  >
                    {Object.entries(arrangementLabels).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </SelectInput>
                </div>
                <button
                  className="scout-text-button"
                  type="button"
                  onClick={advanced}
                >
                  More search preferences
                </button>
              </div>
            </details>
          </div>
        )}
        <FormError id="brief-error">{error}</FormError>
        <div className="scout-form-actions">
          <Button
            type="submit"
            disabled={busy}
            aria-busy={busy}
            aria-describedby={signedIn ? "alert-notice" : "brief-help"}
          >
            {busy
              ? "Checking your scout…"
              : signedIn
                ? "Start my scout"
                : "Continue with email"}{" "}
            <Icon name="arrowRight" size={17} />
          </Button>
        </div>
        {signedIn ? (
          <AlertNotice draft={draft} />
        ) : (
          <p id="brief-help" className="scout-subtle">
            You can edit your search and alerts from your dashboard.
          </p>
        )}
      </form>
      {!hasGoal && (
        <div className="scout-examples">
          <span>Try an example goal</span>
          <div>
            {examples.map((example) => (
              <button
                key={example.label}
                type="button"
                onClick={() => {
                  update(changeBrief(draft, example.goal));
                  document.getElementById("goal")?.focus();
                }}
              >
                {example.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
