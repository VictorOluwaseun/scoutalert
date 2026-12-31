import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(
  new URL("../packages/adapters/package.json", import.meta.url),
);
const { chromium } = require("playwright");
const origin = process.env.SCOUTALERT_WEB_ORIGIN ?? "http://localhost:3030";
const production =
  process.env.NODE_ENV === "production" ||
  new URL(origin).hostname === "scoutalert.app";
const browser = await chromium.launch({ headless: true, channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const errors = [];
const reviews = [];
let contextReads = 0;
let account = null;
let scoutCreationLimit = null;
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/identity/context", (route) => {
  contextReads++;
  return route.fulfill({
    json: {
      account,
      scoutCreationLimit,
      challenge: null,
      csrfToken: "test-token",
    },
  });
});
await page.route("**/api/onboarding/review", (route) => {
  reviews.push(route.request().postDataJSON().search);
  return route.fulfill({ json: { status: "review_ready" } });
});
try {
  await page.goto(new URL("/onboarding?step=goal&new=1", origin).href);
  const goal = page.getByLabel("What would you like your scout to find?");
  const next = page.getByRole("button", { name: "Continue with email" });
  const sendCode = page.getByRole("button", { name: "Send verification code" });
  const original =
    "Find remote website redesign projects I can do from Nigeria.";
  await goal.fill(original);
  assert.equal(
    contextReads,
    1,
    "A fresh browser needs one initial identity binding.",
  );
  await next.click();
  await page.waitForURL("**step=email");
  await sendCode.waitFor();
  assert.equal(reviews.at(-1).category, "services");
  assert.equal(reviews.at(-1).target, "website redesign");
  assert.equal(reviews.at(-1).arrangement, "remote");
  assert.equal(reviews.at(-1).goal, original);
  assert.equal(reviews.at(-1).authorizationConfirmed, false);
  assert.equal("workTypeChosen" in reviews.at(-1), false);
  assert.equal(await page.getByRole("checkbox").count(), 0);
  await page.reload();
  await sendCode.waitFor();
  assert.equal(await page.getByRole("checkbox").count(), 0);
  await page.goBack();
  await goal.waitFor();
  assert.equal(await goal.inputValue(), original);
  await page.goForward();
  await sendCode.waitFor();
  await page.goto(new URL("/onboarding?step=verify", origin).href);
  await page.waitForURL("**step=email");
  await sendCode.waitFor();

  await page.goto(new URL("/onboarding?step=review", origin).href);
  await page.getByRole("button", { name: "Continue to account" }).waitFor();
  const samples = page.getByRole("button", {
    name: "See sample opportunities",
  });
  const disclaimer = page.getByText(
    "Fictional examples · No live search results",
  );
  assert.equal(await samples.count(), production ? 0 : 1);
  assert.equal(await disclaimer.count(), 0);
  if (production) {
    await page.goto(new URL("/onboarding?step=explore", origin).href);
    await goal.waitFor();
    assert.equal(await goal.inputValue(), original);
    assert.equal(await disclaimer.count(), 0);
  } else {
    await samples.click();
    await page.waitForURL("**step=explore");
    await disclaimer.waitFor();
  }

  await page.goto(new URL("/onboarding?step=goal&new=1", origin).href);
  await goal.fill("Design work");
  await next.click();
  await page
    .getByRole("alert")
    .getByText(/Choose a work type/)
    .waitFor();
  await page
    .getByLabel("Which kind of work do you mean?", { exact: true })
    .selectOption("contracts");
  await page.getByText("Edit search details", { exact: true }).click();
  await page
    .getByLabel("Role or service", { exact: true })
    .fill("Product design");
  await page.getByRole("button", { name: "More search preferences" }).click();
  await page.getByLabel("Where are you based?").fill("Lagos");
  await page.getByRole("button", { name: "Use these preferences" }).click();
  await next.waitFor();
  await goal.fill("Design work for Lagos teams");
  await next.click();
  await sendCode.waitFor();
  assert.equal(reviews.at(-1).category, "contracts");
  assert.equal(reviews.at(-1).target, "Product design");
  assert.equal(reviews.at(-1).residence, "Lagos");

  await page.evaluate(() => {
    const key = "scoutalert:onboarding-preview:v1";
    const snapshot = JSON.parse(localStorage.getItem(key));
    snapshot.stage = "goal";
    snapshot.draft.goal = "Find remote-only UX research contracts";
    snapshot.draft.target = "";
    snapshot.draft.category = "employment";
    snapshot.draft.arrangement = "unknown";
    snapshot.draft.arrangementRequired = false;
    snapshot.draft.frequency = "weekly";
    snapshot.draft.alertConsent = true;
    snapshot.draft.promptAlerts = true;
    delete snapshot.draft.workTypeChosen;
    localStorage.setItem(key, JSON.stringify(snapshot));
  });
  const reviewCount = reviews.length;
  await page.goto(new URL("/onboarding?step=goal", origin).href);
  await next.waitFor();
  assert.equal(
    reviews.length,
    reviewCount,
    "Opening a brief does not submit it for review.",
  );
  assert.equal(
    await goal.inputValue(),
    "Find remote-only UX research contracts",
  );
  await next.click();
  await sendCode.waitFor();
  assert.equal(reviews.at(-1).category, "contracts");
  assert.equal(reviews.at(-1).target, "UX research");
  assert.equal(reviews.at(-1).payPeriod, "hour");
  assert.equal(reviews.at(-1).arrangementRequired, true);
  account = { id: "returning-account", email: "review@scoutalert.test" };
  const start = page.getByRole("button", { name: "Start my scout" });
  const attempts = [];
  await page.route("**/api/onboarding/scouts", (route) => {
    attempts.push(route.request().postDataJSON().alerts);
    const code = attempts.length === 1 ? "active_scout_limit" : "scout_limit";
    return route.fulfill({ status: 409, json: { code } });
  });
  await page.reload();
  await start.waitFor();
  await page
    .getByText(
      /weekly digest can include new matches and one reminder per match/i,
    )
    .waitFor();
  assert.equal(await page.getByRole("checkbox").count(), 0);
  assert.equal(attempts.length, 0);
  await start.click();
  await page.getByText(/reached its active scout limit/i).waitFor();
  assert.equal(attempts[0].frequency, "weekly");
  assert.equal(attempts[0].consent, true);
  assert.equal(attempts[0].consentVersion, "opportunity-alerts-v3");
  assert.equal(attempts[0].immediateAlerts, false);
  assert.equal(attempts[0].promptAlerts, false);
  await page.evaluate(() => {
    const key = "scoutalert:onboarding-preview:v1";
    const snapshot = JSON.parse(localStorage.getItem(key));
    snapshot.draft.frequency = "dashboard";
    localStorage.setItem(key, JSON.stringify(snapshot));
  });
  await page.reload();
  await page.getByText(/matches will appear on your dashboard only/i).waitFor();
  await start.click();
  const manage = page.getByRole("link", { name: "Manage scouts" });
  await page.getByText(/one scout per account/i).waitFor();
  assert.equal(await manage.getAttribute("href"), "/dashboard/scouts");
  assert.equal(attempts[1].frequency, "dashboard");
  assert.equal(attempts[1].consent, false);
  assert.equal(attempts[1].immediateAlerts, false);
  assert.equal(attempts[1].promptAlerts, false);
  account = null;
  await page.goto(new URL("/onboarding?step=goal", origin).href);
  await next.waitFor();
  let releaseReview;
  const gate = new Promise((resolve) => {
    releaseReview = resolve;
  });
  let signalStart;
  const started = new Promise((resolve) => {
    signalStart = resolve;
  });
  await page.route("**/api/onboarding/review", async (route) => {
    signalStart();
    await gate;
    await route.fulfill({ json: { status: "review_ready" } });
  });
  await next.click();
  await started;
  await goal.fill("Design work on contract for Lagos teams");
  releaseReview();
  await page
    .getByRole("alert")
    .getByText(/answers changed/)
    .waitFor();
  account = { id: "returning-account", email: "review@scoutalert.test" };
  scoutCreationLimit = "scout_limit";
  await page.goto(new URL("/onboarding?step=goal&new=1", origin).href);
  await manage.waitFor();
  assert.equal(await goal.count(), 0);
  assert.equal(await start.count(), 0);
  assert.equal(attempts.length, 2);
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
  assert.deepEqual(errors, []);
  console.log(
    "Phone navigation passed with creation limits, manual corrections, optional preferences, weekly and dashboard-only drafts and a stale review.",
  );
} finally {
  await browser.close();
}
