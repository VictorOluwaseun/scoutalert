import { Button } from "@repo/ui/components/button";
import { Field, FormError } from "../components/form-parts";
import { AlertNotice } from "../components/alert-notice";
import type { StepProps } from "../types";

/** Shows the delivery schedule with the action that verifies and starts the scout. */
export function AccountStep({
  draft,
  email,
  setEmail,
  code,
  setCode,
  accountEmail,
  challengeEmail,
  changeEmail,
  signOut,
  next,
  resend,
  resendSeconds,
  busy,
  error,
}: Pick<StepProps, "draft" | "next" | "error"> & {
  email: string;
  setEmail: (value: string) => void;
  code: string;
  setCode: (value: string) => void;
  accountEmail?: string;
  challengeEmail?: string;
  changeEmail: () => void;
  signOut: () => void;
  resend: () => void;
  resendSeconds: number;
  busy: boolean;
}) {
  const startingScout = Boolean(accountEmail || challengeEmail);

  return (
    <section className="scout-contact-step">
      <h1 className="scout-display" tabIndex={-1}>
        {accountEmail ? "Start your scout" : "Verify your email"}
      </h1>
      <p className="scout-lede">
        {accountEmail ? (
          <>
            Signed in as <strong>{accountEmail}</strong>.
          </>
        ) : challengeEmail ? (
          <>
            Enter the six-digit code we sent to{" "}
            <strong>{challengeEmail}</strong>.
          </>
        ) : (
          "We’ll send you a sign-in code so you can save this scout."
        )}
      </p>
      <form
        noValidate
        className="scout-step-form"
        onSubmit={(e) => {
          e.preventDefault();
          next();
        }}
      >
        {!accountEmail && !challengeEmail && (
          <Field
            id="email"
            label="Email address"
            type="email"
            autoComplete="email"
            maxLength={254}
            value={email}
            required
            disabled={busy}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? "account-error" : undefined}
          />
        )}
        {challengeEmail && (
          <Field
            id="verification-code"
            label="Six-digit code"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            required
            disabled={busy}
            onChange={(e) =>
              setCode(e.target.value.replace(/\D/g, "").slice(0, 6))
            }
            aria-invalid={Boolean(error)}
            aria-describedby={error ? "account-error" : undefined}
          />
        )}
        <FormError id="account-error">{error}</FormError>
        <Button
          type="submit"
          disabled={busy}
          aria-busy={busy}
          aria-describedby={startingScout ? "alert-notice" : undefined}
        >
          {busy
            ? "Please wait…"
            : accountEmail
              ? "Start my scout"
              : challengeEmail
                ? "Verify and start my scout"
                : "Send verification code"}
        </Button>
      </form>
      {startingScout && <AlertNotice draft={draft} />}
      {challengeEmail && (
        <div className="scout-account-actions">
          <button
            className="scout-text-button"
            type="button"
            disabled={busy || resendSeconds > 0}
            onClick={resend}
          >
            {resendSeconds > 0
              ? `Resend in ${resendSeconds}s`
              : "Send a new code"}
          </button>
          <button
            className="scout-text-button"
            type="button"
            disabled={busy}
            onClick={changeEmail}
          >
            Use a different email
          </button>
        </div>
      )}
      {accountEmail && (
        <button
          className="scout-text-button"
          type="button"
          disabled={busy}
          onClick={signOut}
        >
          Use a different account
        </button>
      )}
    </section>
  );
}
