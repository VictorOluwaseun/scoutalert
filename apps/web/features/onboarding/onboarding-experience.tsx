"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, buttonVariants } from "@repo/ui/components/button";
import { Icon } from "@repo/ui/components/icon";
import { Brand } from "./components/brand";
import { ScoutIllustration } from "./components/scout-illustration";
import { ScoutSummary } from "./components/scout-summary";
import { OpportunityPreview } from "./components/opportunity-preview";
import { OpportunitySamplesLink } from "./components/opportunity-samples-link";
import { opportunitySamplesEnabled } from "./opportunity-samples";
import { FocusStep, PreferencesStep, ReviewStep } from "./steps/search-steps";
import { QuickBrief } from "./steps/quick-brief";
import { AccountStep } from "./steps/account-step";
import { useOnboarding } from "./use-onboarding";
import { useAccountSetup } from "./use-account-setup";
import { clearDraft } from "./draft-storage";
import { reviewSearch } from "./search-review";
import type { Stage } from "./types";
import { scoutAlertSchedule } from "../scouts/scout-presentation";
import { scoutLimitMessages } from "../account/scout-creation";

const backStages: Partial<Record<Stage, Stage>> = {
  focus: "goal",
  preferences: "goal",
  review: "preferences",
  email: "goal",
  verify: "email",
  explore: "review",
};
const progress = [
  { label: "Your search", stage: "goal" },
  { label: "Your account", stage: "email" },
] as const;

/** Composes server-reviewed onboarding with shared identity, durable activation and honest discovery status. */
export function OnboardingExperience() {
  const router = useRouter();
  const accountSetup = useAccountSetup();
  const {
    draft,
    stage,
    loaded,
    routeReady,
    storageAvailable,
    error,
    setError,
    update,
    navigate,
    goBack,
    markSearchReviewed,
    discard,
  } = useOnboarding({
    loaded: accountSetup.loaded,
    challenge: Boolean(accountSetup.challenge),
    saved: Boolean(accountSetup.receipt),
  });
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [changingAddress, setChangingAddress] = useState(false);
  const challengeEmail =
    !accountSetup.account && !changingAddress
      ? accountSetup.challenge?.email
      : undefined;
  const [guest, setGuest] = useState(true);
  const [reviewBusy, setReviewBusy] = useState(false);
  const reviewPending = useRef(false);
  const latestDraft = useRef(draft);
  const helpDialog = useRef<HTMLDialogElement>(null);
  const discardDialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    latestDraft.current = draft;
  }, [draft]);

  useEffect(() => {
    if (!routeReady) {
      return;
    }

    document
      .querySelector<HTMLElement>("main h1")
      ?.focus({ preventScroll: true });
  }, [routeReady, stage]);

  useEffect(() => {
    if (challengeEmail && (stage === "email" || stage === "verify")) {
      document.getElementById("verification-code")?.focus();
    }
  }, [challengeEmail, stage, routeReady]);

  /** Confirms the target scope and keeps a default name editable in review. */
  function confirmFocus() {
    if (!draft.target.trim()) {
      setError(
        "Add a role, skill, or kind of project for your scout to focus on.",
      );
      document.getElementById("target")?.focus();

      return;
    }

    update({ workTypeChosen: true });
    navigate("preferences");
  }

  /** Checks the exact visible brief before activation or account verification. */
  async function confirmBrief(fromPreferences = false) {
    if (!draft.goal.trim() || !draft.target.trim() || !draft.workTypeChosen) {
      const field = !draft.goal.trim()
        ? "goal"
        : !draft.workTypeChosen
          ? "brief-category"
          : "target";
      setError(
        field === "goal"
          ? "Describe the work you want to find."
          : field === "brief-category"
            ? "Choose a work type so we search in the right places."
            : "Add a role or service.",
      );
      const control = document.getElementById(field);
      control?.closest("details")?.setAttribute("open", "");
      control?.focus();
      return;
    }

    if (reviewPending.current) {
      return;
    }

    reviewPending.current = true;
    setReviewBusy(true);
    const submitted = JSON.stringify(draft);

    try {
      const result = await reviewSearch(draft);

      if (submitted !== JSON.stringify(latestDraft.current)) {
        setError("Your answers changed while we checked them. Review again.");

        return;
      }

      if (!result.ready) {
        setError(result.message);

        return;
      }

      markSearchReviewed();

      if (fromPreferences) {
        navigate("goal");
        return;
      }

      if (accountSetup.account) {
        await saveConfirmedScout();
        return;
      }

      navigate("email");
    } finally {
      reviewPending.current = false;
      setReviewBusy(false);
    }
  }

  /** Moves the reviewed search directly to the account screen, preserving guest exploration edits. */
  function confirmReview() {
    if (!draft.target.trim()) {
      navigate("focus");

      return;
    }

    if (!draft.name.trim()) {
      update({ name: `${draft.target.trim()} scout` });
    }

    navigate("email");
  }

  /** Starts the scout with the schedule shown alongside the activation button. */
  async function saveConfirmedScout() {
    const receipt = await accountSetup.activate(draft);

    if (receipt) {
      clearDraft();
      router.replace("/dashboard");
      router.refresh();
    }
  }

  /** Shows inline email feedback before requesting a code; an existing session saves directly. */
  async function requestVerification() {
    setError("");

    if (accountSetup.account) {
      await saveConfirmedScout();

      return;
    }

    if (!email.trim()) {
      setError("Enter your email address.");
      document.getElementById("email")?.focus();

      return;
    }

    if (
      email.trim().length > 254 ||
      !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email.trim())
    ) {
      setError("Enter a valid email address, like you@example.com.");
      document.getElementById("email")?.focus();

      return;
    }

    const sent = await accountSetup.sendCode(email);

    if (!sent) {
      return;
    }

    setCode("");
    setChangingAddress(false);
  }

  /** Checks code completeness inline before inbox verification; scout saving remains independently retryable. */
  async function verifyAndSave() {
    setError("");

    if (!/^\d{6}$/.test(code)) {
      setError(
        code
          ? "Your code should have six digits."
          : "Enter the six-digit code from your email.",
      );
      document.getElementById("verification-code")?.focus();

      return;
    }

    if (!(await accountSetup.verify(code))) {
      return;
    }

    setCode("");
    await saveConfirmedScout();
  }

  /** Supersedes the previous code only when the server accepts a new request. */
  async function resendCode() {
    const address = accountSetup.challenge?.email;

    if (!address) {
      return;
    }

    if (await accountSetup.sendCode(address)) {
      setCode("");
    }
  }

  /** Discards the browser brief and transient contact state after an explicit local confirmation. */
  function confirmDiscard() {
    discardDialog.current?.close();
    setEmail("");
    setCode("");
    setGuest(true);
    setChangingAddress(true);
    discard();
  }

  /** Clears both local validation and the preceding identity error on a new input. */
  function clearErrors() {
    setError("");
    accountSetup.clearError();
  }

  const common = { draft, update, error };
  const isAccount = stage === "email" || stage === "verify";
  const progressIndex = isAccount ? 1 : 0;
  const isEntry = stage === "goal";
  const isReady = stage === "ready";
  const isExploring = stage === "explore";

  if (!routeReady) {
    return <main className="scout-page" aria-busy="true" />;
  }

  if (accountSetup.account && accountSetup.scoutCreationLimit && !isReady) {
    return (
      <div className="scout-page">
        <header className="scout-header">
          <Link href="/dashboard">
            <Brand />
          </Link>
        </header>
        <main className="scout-main scout-flow-layout scout-ready-layout">
          <section className="scout-main-content scout-ready">
            <h1 className="scout-display" tabIndex={-1}>
              {accountSetup.scoutCreationLimit === "scout_limit"
                ? "You already have a scout"
                : "Your active scouts are at the limit"}
            </h1>
            <p className="scout-lede">
              {scoutLimitMessages[accountSetup.scoutCreationLimit]}
            </p>
            <div className="scout-ready-actions">
              <Link className={buttonVariants()} href="/dashboard/scouts">
                Manage scouts <Icon name="arrowRight" size={17} />
              </Link>
              <Button
                variant="ghost"
                disabled={accountSetup.busy}
                onClick={() => void accountSetup.signOut()}
              >
                Use another account
              </Button>
            </div>
            {accountSetup.error && <p role="alert">{accountSetup.error}</p>}
          </section>
        </main>
      </div>
    );
  }

  return (
    <div className="scout-page">
      <a className="scout-skip-link" href="#scout-main">
        Skip to your scout
      </a>
      <header className="scout-header">
        <button
          type="button"
          className="scout-brand-button"
          disabled={accountSetup.busy}
          aria-label="Return to your goal"
          onClick={() => navigate("goal")}
        >
          <Brand />
        </button>
        <div className="scout-header-actions">
          {isEntry && (
            <Link
              className="scout-text-button"
              href={accountSetup.account ? "/dashboard" : "/sign-in"}
            >
              {accountSetup.account ? "My dashboard" : "Sign in"}
            </Link>
          )}
          <span className="scout-preview-badge">
            <span />
            {accountSetup.receipt ? "Scout saved" : "Scout setup"}
          </span>
          <button
            className="scout-text-button"
            type="button"
            onClick={() => helpDialog.current?.showModal()}
          >
            How it works
            <Icon name="help" size={16} />
          </button>
        </div>
      </header>
      {!isEntry && !isReady && (
        <nav className="scout-progress" aria-label="Onboarding progress">
          <ol>
            {progress.map((item, index) => (
              <li
                key={item.stage}
                data-state={
                  index < progressIndex
                    ? "complete"
                    : index === progressIndex
                      ? "current"
                      : "upcoming"
                }
              >
                <button
                  type="button"
                  disabled={index >= progressIndex || accountSetup.busy}
                  aria-current={index === progressIndex ? "step" : undefined}
                  onClick={() => navigate(item.stage)}
                >
                  <span className="scout-progress-mark">
                    {index < progressIndex ? (
                      <Icon name="check" size={12} />
                    ) : (
                      index + 1
                    )}
                  </span>
                  {item.label}
                </button>
                {index < progress.length - 1 && (
                  <span className="scout-progress-line" />
                )}
              </li>
            ))}
          </ol>
        </nav>
      )}
      <main
        id="scout-main"
        className={`scout-main ${isEntry ? "scout-entry-layout" : "scout-flow-layout"} ${isReady ? "scout-ready-layout" : ""}`}
      >
        <div className="scout-main-content">
          {backStages[stage] && (
            <button
              type="button"
              className="scout-back"
              disabled={accountSetup.busy}
              onClick={() => goBack(backStages[stage]!)}
            >
              <Icon name="arrowLeft" size={15} />
              Back
            </button>
          )}
          {stage === "goal" && (
            <QuickBrief
              {...common}
              error={error || accountSetup.error}
              next={() => void confirmBrief()}
              advanced={() => {
                if (!draft.workTypeChosen) {
                  setError("Choose a work type first.");
                  document.getElementById("brief-category")?.focus();
                  return;
                }
                navigate("preferences");
              }}
              signedIn={Boolean(accountSetup.account)}
              saving={accountSetup.busy}
              busy={!loaded || reviewBusy || accountSetup.busy}
            />
          )}
          {stage === "focus" && <FocusStep {...common} next={confirmFocus} />}
          {stage === "preferences" && (
            <PreferencesStep
              {...common}
              next={() => void confirmBrief(true)}
              pending={reviewBusy}
            />
          )}
          {stage === "review" && (
            <ReviewStep
              {...common}
              next={confirmReview}
              edit={() => navigate("focus")}
              explore={() => {
                setGuest(true);
                navigate("explore");
              }}
            />
          )}
          {isAccount && (
            <AccountStep
              draft={draft}
              email={email}
              setEmail={(value) => {
                setEmail(value);
                clearErrors();
              }}
              code={code}
              setCode={(value) => {
                setCode(value);
                clearErrors();
              }}
              accountEmail={accountSetup.account?.email}
              challengeEmail={challengeEmail}
              next={challengeEmail ? verifyAndSave : requestVerification}
              error={error || accountSetup.error}
              busy={accountSetup.busy}
              resend={resendCode}
              resendSeconds={accountSetup.resendSeconds}
              changeEmail={() => {
                setEmail(challengeEmail ?? "");
                setCode("");
                setChangingAddress(true);
                clearErrors();
              }}
              signOut={() => void accountSetup.signOut()}
            />
          )}
          {opportunitySamplesEnabled && isExploring && (
            <OpportunityPreview
              draft={draft}
              guest={guest}
              edit={() => navigate("focus")}
              continueSetup={confirmReview}
            />
          )}
          {isReady && (
            <section className="scout-ready">
              <div className="scout-ready-symbol">
                <Icon name="check" size={35} />
              </div>
              <span className="scout-intro-pill">A good beginning</span>
              <h1 className="scout-display" tabIndex={-1}>
                Your next chapter
                <br />
                has a direction.
              </h1>
              <p className="scout-lede">
                Your scout is saved to your account. Your confirmed brief and
                alert choices are ready for its first search.
              </p>
              <div className="scout-ready-brief">
                <Icon name="compass" size={26} />
                <div>
                  <strong>{accountSetup.receipt?.name}</strong>
                  <span>
                    {accountSetup.receipt
                      ? scoutAlertSchedule(accountSetup.receipt.alerts)
                      : ""}
                  </span>
                </div>
                <span className="scout-ready-label">Saved</span>
              </div>
              <p className="scout-ready-note">
                <Icon name="eye" size={18} />
                <span>
                  Follow your search status and opportunities on your dashboard.
                  Your scout checks our connected job and client-project
                  sources.
                </span>
              </p>
              <div className="scout-ready-actions">
                <Link className={buttonVariants()} href="/dashboard">
                  Go to my dashboard
                  <Icon name="arrowRight" size={17} />
                </Link>
                {!accountSetup.scoutCreationLimit && (
                  <Button
                    variant="ghost"
                    onClick={() => {
                      accountSetup.startAnotherScout();
                      discard();
                    }}
                  >
                    Create another scout
                  </Button>
                )}
              </div>
              <OpportunitySamplesLink
                className="scout-ready-example-link"
                category={accountSetup.receipt?.search.category}
              />
            </section>
          )}
        </div>
        {isEntry && <ScoutIllustration />}
        {!isEntry && !isReady && (
          <ScoutSummary
            draft={draft}
            showExample={opportunitySamplesEnabled && !isAccount}
          />
        )}
      </main>
      <footer className="scout-footer">
        <span>
          {!storageAvailable ? (
            <>
              <Icon name="help" size={14} />
              Browser storage is unavailable. Keep this tab open to retain your
              draft.
            </>
          ) : (
            <>
              <Icon name="shield" size={14} />
              {accountSetup.receipt
                ? "Scout saved to your account. Follow its progress on your dashboard."
                : draft.goal
                  ? "Draft saved in this browser. Finish setup to start this scout."
                  : "Set up a scout to start finding opportunities."}
            </>
          )}
        </span>
        <div>
          {draft.goal && (
            <button
              type="button"
              disabled={accountSetup.busy}
              onClick={() => discardDialog.current?.showModal()}
            >
              Discard draft
            </button>
          )}
        </div>
      </footer>
      <dialog
        className="scout-dialog"
        ref={helpDialog}
        aria-labelledby="help-title"
      >
        <button
          className="scout-dialog-close"
          aria-label="Close explanation"
          onClick={() => helpDialog.current?.close()}
        >
          <Icon name="close" size={20} />
        </button>
        <div className="scout-step-symbol">
          <Icon name="compass" size={28} />
        </div>
        <h2 id="help-title">A scout briefed by you.</h2>
        <ol>
          <li>
            <strong>Tell it what you want.</strong>
            <p>A job, contract, or client project. Start in your own words.</p>
          </li>
          <li>
            <strong>Start your scout.</strong>
            <p>
              Verify your email if you’re new. Your scout emails new matches as
              soon as it finds them. Your daily digest covers remaining matches
              and can remind you once about each open opportunity.
            </p>
          </li>
          <li>
            <strong>Adjust it from your dashboard.</strong>
            <p>
              Use Edit search to refine the work you want or Alert settings to
              change when you hear from us.
            </p>
          </li>
        </ol>
        <p className="scout-dialog-note">
          Your scout checks connected job boards and client-project sources.
          Your dashboard shows what matched and which details still need
          checking.
        </p>
        <Button onClick={() => helpDialog.current?.close()}>
          Let’s give it a try
          <Icon name="arrowRight" size={16} />
        </Button>
      </dialog>
      <dialog
        className="scout-dialog"
        ref={discardDialog}
        aria-labelledby="discard-title"
      >
        <h2 id="discard-title">Start with a fresh brief?</h2>
        <p>
          This removes your saved draft from this browser. Your current answers
          won’t be kept.
        </p>
        <div className="scout-dialog-actions">
          <Button
            variant="secondary"
            onClick={() => discardDialog.current?.close()}
          >
            Keep my draft
          </Button>
          <Button onClick={confirmDiscard}>Discard draft</Button>
        </div>
      </dialog>
      <span className="sr-only" aria-live="polite">
        {stage === "goal"
          ? "Describe your goal"
          : `Onboarding screen: ${stage}`}
      </span>
    </div>
  );
}
