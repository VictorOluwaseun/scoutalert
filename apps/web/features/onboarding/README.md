# Onboarding interface

The selected visual direction is **Ink + citron**: cool-white canvas, ink text and actions, citron used sparingly for emphasis, Manrope typography, and light illustration and scout-brief panels. The [design comparison](../../../../design-previews/scoutalert-themes.html) records the chosen direction.

The Latin subset of Manrope is bundled with the web app so onboarding does not depend on a font request to a third party at runtime. Its SIL Open Font License is retained beside the font file.

People can describe a job, contract or client project in their own words. An editable summary suggests a work type, target and work arrangement. The API validates the brief before activation, and the original words remain available for discovery.

The root URL redirects to `/onboarding`. New users move from the brief to `/onboarding?step=email`, where they request and enter their code. Browser Back and Forward preserve edits. Opening a brief restores the local answers immediately. Reloading the account screen requests a fresh server review of those answers. Saved-scout links require the owner's verified session.

The opening headline cycles through three plain-language promises about finding work, worthwhile matches, and alerts for jobs and projects. It pauses while hovered or while someone is using the goal form, and stops when the page is hidden or reduced motion is requested. The description below stays fixed so the product remains understandable at any point in the cycle.

## Flow

1. Describe the work once. Check the suggested details inline, choose a work type if the goal is ambiguous, or open optional preferences for pay, geography and eligibility.
2. Request and enter an email code, then verify and start the scout. A signed-in person can start directly from the brief. Both paths show the delivery schedule beside the start button and open the dashboard after activation.

New scouts email new matches immediately and check for remaining unsent matches in a daily digest at 08:00 in the browser’s timezone. The digest can also include one reminder per still-open posting at least 48 hours after the first email. Onboarding has no alert picker. Starting the scout confirms the notice next to the button. Requesting a code or signing in alone leaves alerts unchanged. Owners can change the schedule or turn off emails in **Alert settings** on their dashboard.

The browser calculates the summary. Exact example phrases can supply known fields, and older drafts keep their saved answers. Work authorization requires an explicit choice.

Every onboarding form disables native validation popups with `noValidate`. React displays inline validation messages, focuses incomplete email/code/target/schedule fields, and connects contact errors through `aria-describedby` and `aria-invalid`. Email input semantics, autocomplete and numeric code keyboards remain available. Local checks provide immediate feedback; server validation remains authoritative for identity, search details and activation.

## Local state

`use-onboarding.ts` owns URL-driven progress, screen state, and user edits. `stage-route.ts` maps known steps to same-origin URLs and guards deep links. `draft-storage.ts` encapsulates local draft recovery under `scoutalert:onboarding-preview:v1` with a seven-day expiry, runtime validation, and a whitelist of known fields.

Draft recovery excludes email addresses, verification codes and consent. It preserves weekly and dashboard-only schedules and leaves extra prompt emails off. Sessions use host-only HttpOnly cookies and are authorized by PostgreSQL. The server restores current code generations and returns an owner-scoped receipt for completion URLs. Activation retries retain a non-authoritative request key in session storage, with an in-memory fallback. Unavailable storage leaves the current tab usable.

Example bookmarks are held in memory for the opportunity screen and reset on leaving it. The draft can be discarded through an explicit confirmation dialog.

## Organization

- `onboarding-experience.tsx`: screen composition, progress navigation, server-review coordination, and dialogs.
- `search-review.ts`: search-answer submission and review response handling.
- `account-client.ts`, `use-account-setup.ts`: activation requests, shared identity re-exports and recoverable contact/save state. The common identity transport now lives in `features/account`; saved-scout transport contracts live in `features/scouts`.
- `server/`: thin private API transport, bounded requests, HttpOnly cookies and Origin/CSRF checks.
- `steps/`: brief, optional preferences, and single-screen verification forms.
- `components/`: shared form parts, live brief, illustration, alert notice and opportunity preview.
- `types.ts`: presentation view model and safe defaults.
- `stage-route.ts`: URL mapping and prerequisite checks.
- `fixtures.ts`: fictional examples and exact example seeds.
- `onboarding.css`: feature-prefixed styles, responsive layouts, focus treatment, and reduced motion support.

Review remains stateless. Identity creates or reuses a durable verified account, and activation atomically claims the approved draft and saves the scout, preferences, consent, retry receipt and unique initial-discovery outbox intent. Fictional opportunity fixtures remain clearly labelled. See [connected onboarding](../../../../docs/engineering/scoutalert-connected-onboarding.md) for guarantees and remaining discovery/delivery work.

## Manual verification

- Submit an empty brief, edit an example, and navigate backward without losing answers.
- Submit empty or malformed emails and empty or partial verification codes; confirm inline errors replace browser popups, focus the relevant field, and clear on editing. Check the required target and empty schedule fields the same way.
- Exercise all three categories and verify hourly versus project versus annual compensation units.
- Keep residence separate from hiring geography; review unknown eligibility and undisclosed compensation policies.
- Explore as a guest, filter examples, save/unsave, and exercise an empty shortlist.
- Check daily and immediate alerts for both start paths. Test invalid timezones, weekly scheduling, optional strong-match alerts and dashboard-only delivery in the editor.
- Stop the API and confirm review shows a retryable error without losing the local draft; restore the API and retry.
- Request an email code, find it in Mailpit, correct a wrong code, test resend timing and save a real scout.
- Reopen the route: retain the brief, clear typed code/remembered consent, restore server-authorized contact state and retrieve saved receipts safely.
- Move through steps, use browser Back and Forward, refresh a later step, and open a later step directly; confirm the URL and prerequisites select the expected screen.
- Verify keyboard access, Escape dismissal, visible focus, and layouts at desktop, phone, and 320-pixel widths.

Run `node scripts/check-onboarding-navigation.mjs` for navigation and draft recovery. With a local API, PostgreSQL, Redis and Mailpit running, `node scripts/check-onboarding-connection.mjs --phone` verifies the real mobile sign-up and edit flows. Set `SCOUTALERT_WEB_ORIGIN` and `MAILPIT_HTTP_URL` to use different local ports.

Optional authorization countries, sponsorship needs and explicit confirmation are part of the reviewed brief. Residence never fills these answers. Prompt alerts require supported eligibility; unknowns remain reviewable according to the user’s choices.

## Expanded discovery handoff target

The confirmed goal will feed the [Scout Planner and adaptive discovery system](../../../../docs/architecture/scoutalert-discovery-architecture.md) through the existing durable activation intent. Those capabilities are not enabled by this documentation update. Users should not need to choose providers or supply a formal job title for a meaningful client/service goal.

The target handoff distinguishes saved, planning, searching, partial coverage and delayed/access-limited work; it does not wait for a worldwide crawl before showing the saved scout. Actual connected integrations and optional fictional examples remain clearly identified. ONB-030–031 in the [onboarding backlog](../../../../docs/user-stories/scoutalert-onboarding-user-stories-v0.1.md) define preserved intent and truthful status requirements. The editable summary preserves the original goal through activation.
