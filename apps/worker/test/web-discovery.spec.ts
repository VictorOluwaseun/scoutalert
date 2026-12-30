import { describe, expect, it, vi } from "vitest";
import {
  normalizeReasoning,
  monitorFingerprint,
  planDiscovery,
  socialQuery,
  validReasoning,
} from "@repo/core/discovery";
import type { SearchDraft } from "@repo/core/onboarding";
import {
  SerperSearchProvider,
  PublicSourceDocumentRepository,
  PublicHttpRepository,
  isPublicAddress,
  documentText,
  parseFormalPosting,
  canonicalDiscoveryUrl,
  reviewInput,
} from "@repo/adapters/discovery";

const brief: SearchDraft = {
  goal: "PRIVATE GOAL",
  category: "employment",
  target: "Product designer",
  name: "PRIVATE NAME",
  arrangement: "remote",
  arrangementRequired: true,
  residence: "PRIVATE RESIDENCE",
  workLocations: "PRIVATE LOCATION",
  background: "PRIVATE BACKGROUND",
  minimumPay: "60000",
  currency: "USD",
  payPeriod: "year",
  unknownEligibility: "review",
  undisclosedPay: "include",
};
const now = new Date("2026-10-01T10:00:00Z");
const job = {
  "@type": "JobPosting",
  title: "Product designer",
  hiringOrganization: { name: "Example" },
  description: "<p>Design useful products. Remote work.</p>",
  datePosted: "2026-09-30",
  jobLocationType: "TELECOMMUTE",
};

/** Encodes a synthetic structured listing; no live source or paid provider is used. */
function html(value: unknown) {
  return `<script type="application/ld+json">${JSON.stringify(value)}</script><p>Public description</p>`;
}

describe("public discovery boundaries", () => {
  it("exports only public target intent, preserves the confirmed brief, and covers open-web and indexed social paths", () => {
    const original = structuredClone(brief);
    const plan = planDiscovery(brief, 3, 4);
    expect(JSON.stringify(plan)).not.toContain("PRIVATE");
    expect(plan.queries).toHaveLength(4);
    expect(plan.queries.map((query) => query.query).join(" ")).toContain(
      "site:x.com",
    );
    expect(plan.queries.map((query) => query.query).join(" ")).toContain(
      "site:linkedin.com/posts",
    );
    expect(brief).toEqual(original);
    expect(plan.scoutVersion).toBe(3);
  });
  it.each([
    "person@example.com",
    "https://private.example/brief",
    "company.example/UI/UX",
    "team.UI/UX",
    "/UI/UX",
    "UI/UX/private",
    "UI/UX@example.org",
    "UI/UX\nprivate",
    "design/private",
    "123456789",
    "designer\nprivate information",
  ])("rejects unsafe query intent %s", (target) => {
    const search = { ...brief, target };
    expect(planDiscovery(search, 1, 4).queries).toEqual([]);
    expect(socialQuery(search)).toBeNull();
  });
  it.each([
    [
      "Remote Product design (UI/UX) roles",
      "Product design UI UX",
      "remote product design ui ux roles",
    ],
    ["ux / ui designer", "ux ui designer", "ux ui designer"],
    ["UI/UX jobs", "UI UX", "ui ux jobs"],
  ])(
    "uses both design disciplines in web, social and model-planned searches for %s",
    (target, words, socialWords) => {
      const search = { ...brief, target };
      const plan = planDiscovery(search, 1, 4, undefined, true);
      expect(plan.blockedReason).toBeNull();
      expect(plan.queries[0]?.query).toBe(`${words} remote jobs`);
      expect(plan.exploration?.target).toBe(words);
      expect(socialQuery(search)).toContain(`"${socialWords}"`);
      const input = {
        kind: "strategy",
        intent: { target: words, category: "employment", remote: true },
      } as const;
      const model = normalizeReasoning(input, {
        kind: "strategy",
        strategy: { targets: [target], explanation: "Use the confirmed role." },
      });
      expect(validReasoning(input, model)).toBe(true);
      expect(search.target).toBe(target);
    },
  );
  it("looks for service demand without changing hard requirements", () => {
    expect(
      planDiscovery({ ...brief, category: "services" }, 1, 4)
        .queries.map((query) => query.query)
        .join(" "),
    ).toContain('"request for proposal"');
  });
  it.each([
    "127.0.0.1",
    "10.0.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "192.0.2.1",
    "::1",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "2001:db8::1",
  ])("blocks special-use address %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
  it("admits ordinary public addresses and preserves meaningful URL variants", () => {
    expect(isPublicAddress("8.8.8.8")).toBe(true);
    expect(
      canonicalDiscoveryUrl(
        "https://example.com/jobs?id=1&utm_source=feed#top",
      ),
    ).toBe("https://example.com/jobs?id=1");
    expect(
      canonicalDiscoveryUrl("https://person:secret@example.com/jobs"),
    ).toBeNull();
    expect(canonicalDiscoveryUrl("https://example.internal/jobs")).toBeNull();
  });
  it("rejects mixed public/private DNS answers before opening a socket", async () => {
    const resolve = vi.fn().mockResolvedValue([
      { address: "8.8.8.8", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]);
    const http = new PublicHttpRepository(resolve);
    await expect(
      http.read("https://example.com/job", 1000, AbortSignal.timeout(2000)),
    ).rejects.toThrow("source_address_blocked");
  });
  it("allows a slow system lookup to reach address validation and honours cancellation while DNS is pending", async () => {
    const resolve = vi.fn(
      () =>
        new Promise<{ address: string; family: number }[]>((done) => {
          setTimeout(() => done([{ address: "127.0.0.1", family: 4 }]), 3150);
        }),
    );
    const http = new PublicHttpRepository(
      resolve as unknown as ConstructorParameters<
        typeof PublicHttpRepository
      >[0],
    );
    const abort = new AbortController();
    const cancelled = http.read("https://example.com/job", 1000, abort.signal);
    abort.abort(new Error("capture_cancelled"));
    await expect(cancelled).rejects.toThrow("capture_cancelled");
    await expect(
      http.read("https://example.com/job", 1000, AbortSignal.timeout(5000)),
    ).rejects.toThrow("source_address_blocked");
  });
  it("does not fetch pages denied by robots or follow redirected crawl policy", async () => {
    const read = vi.fn().mockResolvedValue({
      status: 200,
      contentType: "text/plain",
      body: "User-agent: ScoutAlert\nDisallow: /",
    });
    const repository = new PublicSourceDocumentRepository({
      read,
    } as unknown as PublicHttpRepository);
    expect((await repository.read("https://example.com/job")).reason).toBe(
      "crawl_policy_denied",
    );
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValue({ status: 302, contentType: "text/html", body: "" });
    expect((await repository.read("https://example.com/job")).status).toBe(
      "access_limited",
    );
    expect(read).toHaveBeenCalledTimes(2);
  });
  it("does not interpret a login or challenge HTML page as permissive robots", async () => {
    const read = vi.fn().mockResolvedValue({
      status: 200,
      contentType: "text/html",
      body: "<p>Log in</p>",
    });
    const repository = new PublicSourceDocumentRepository({
      read,
    } as unknown as PublicHttpRepository);
    expect((await repository.read("https://example.com/job")).reason).toBe(
      "crawl_policy_unavailable",
    );
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("keeps informal, incomplete, expired and multi-job pages as leads", () => {
    expect(
      parseFormalPosting(
        "<p>Looking for a designer. Message me.</p>",
        "https://example.com/post",
        now,
      ),
    ).toBeNull();
    expect(
      parseFormalPosting(
        html({ ...job, hiringOrganization: undefined }),
        "https://example.com/job",
        now,
      ),
    ).toBeNull();
    expect(
      parseFormalPosting(
        html({ ...job, validThrough: "2026-09-01" }),
        "https://example.com/job",
        now,
      ),
    ).toBeNull();
    expect(
      parseFormalPosting(html([job, job]), "https://example.com/jobs", now),
    ).toBeNull();
  });
  it("promotes only explicit formal facts and strips executable content", () => {
    expect(
      parseFormalPosting(html(job), "https://example.com/job", now),
    ).toMatchObject({
      company: "Example",
      title: "Product designer",
      location: "Remote",
      sourceUpdatedAt: "2026-09-30T00:00:00.000Z",
    });
    expect(documentText('<script>alert("secret")</script><p>Hiring</p>')).toBe(
      "Hiring",
    );
  });
  it("shares the review across WWR counters and ads but recognizes material job edits", async () => {
    const url = "https://weworkremotely.com/remote-jobs/example-designer";
    const readJob = async (
      age: number,
      pay = 90000,
      apply = "apply",
      expires = "2099-05-01",
    ) => {
      const body = [
        html({ ...job, validThrough: expires }),
        `<p>Posted ${age} hours ago</p><p>Jobs posted: ${age}</p>`,
        `<p>* Posted on ${age} hours ago</p><p>${44500 + age} Remote jobs posted</p>`,
        `<p>Salary USD ${pay} per year. Latin America Only</p>`,
        `<a href="/${apply}">Apply now</a><a href="/listing_ads/18/click?pk=${age}">Try free</a>`,
      ].join("");
      const read = vi
        .fn()
        .mockResolvedValueOnce({ status: 404, body: "" })
        .mockResolvedValueOnce({ status: 200, contentType: "text/html", body });
      const doc = await new PublicSourceDocumentRepository({
        read,
      } as unknown as PublicHttpRepository).read(url);
      expect(doc.posting?.title).toBe(job.title);
      expect(doc.text).toContain("Latin America Only");
      expect(doc.links).toEqual([
        { url: new URL(`/${apply}`, url).href, text: "Apply now" },
      ]);
      const input = reviewInput({
        id: "listing",
        url,
        title: null,
        snippet: null,
        content_status: doc.status,
        document: doc,
        last_seen_at: doc.checkedAt,
      });
      return { review: input.fingerprint, monitor: monitorFingerprint(doc) };
    };
    const [original, refreshed, pay, link, deadline] = await Promise.all([
      readJob(21),
      readJob(22),
      readJob(23, 95000),
      readJob(24, 90000, "new-application"),
      readJob(25, 90000, "apply", "2099-06-01"),
    ]);
    expect(refreshed).toEqual(original);
    for (const changed of [pay, link, deadline]) {
      expect(changed.review).not.toBe(original.review);
      expect(changed.monitor).not.toBe(original.monitor);
    }
  });
  it("withholds the job board homepage when a WWR job redirects there", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({ status: 404, body: "" })
      .mockResolvedValueOnce({
        status: 302,
        body: "",
        headers: { location: "/" },
      })
      .mockResolvedValueOnce({
        status: 200,
        contentType: "text/html",
        body: html(job),
      });
    const repository = new PublicSourceDocumentRepository({
      read,
    } as unknown as PublicHttpRepository);
    expect(
      await repository.read(
        "https://weworkremotely.com/remote-jobs/example-designer",
      ),
    ).toMatchObject({
      status: "unavailable",
      reason: "source_not_found",
      text: null,
      posting: null,
    });
  }, 10000);
  it("keeps monthly search filtering while permitting an explicitly undated source query", async () => {
    const request = vi
      .fn()
      .mockImplementation(
        async () => new Response(JSON.stringify({ organic: [] })),
      );
    const provider = new SerperSearchProvider(
      "synthetic-key",
      { language: "en", country: "us", requestCostMicros: 10000 },
      request,
    );
    const query = planDiscovery(brief, 1, 4).queries[0]!;
    await provider.search(query);
    await provider.search({ ...query, freshness: "any" });
    expect(JSON.parse(request.mock.calls[0]![1].body).tbs).toBe("qdr:m");
    expect(JSON.parse(request.mock.calls[1]![1].body)).not.toHaveProperty(
      "tbs",
    );
  });

  it("uses a fixed provider endpoint, validates its response and keeps credentials in the header", async () => {
    const request = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          organic: [
            {
              title: "Public request",
              link: "https://example.com/post",
              snippet: "Looking for help",
            },
          ],
        }),
      ),
    );
    const provider = new SerperSearchProvider(
      "synthetic-key",
      { language: "en", country: "us", requestCostMicros: 10000 },
      request,
    );
    const result = await provider.search(
      planDiscovery(brief, 1, 4).queries[0]!,
    );
    expect(result.observations).toHaveLength(1);
    expect(result.completeness).toBe("window");
    expect(request.mock.calls[0]![0]).toBe("https://google.serper.dev/search");
    expect(request.mock.calls[0]![1].body).not.toContain("synthetic-key");
    request.mockResolvedValue(
      new Response(JSON.stringify({ message: "Quota exceeded" })),
    );
    await expect(
      provider.search(planDiscovery(brief, 1, 4).queries[0]!),
    ).rejects.toThrow();
  });

  it("drops opaque Google navigation links, keeps explicit destinations once and paginates by the raw result count", async () => {
    const links = [
      "https://www.google.com/goto?url=CAESawHEIkXX",
      "https://www.google.com/url?q=https%3A%2F%2Fexample.org%2Fjobs%3Fid%3D2",
      "https://example.org/jobs?id=2&utm_source=search",
      "https://www.google.com/goto?url=https://127.0.0.1/job",
      "https://www.google.com/goto?url=https://www.google.com/goto",
      "https://other.org/url?q=https://example.org",
    ];
    const provider = new SerperSearchProvider(
      "fixture",
      { language: "en", country: "us", requestCostMicros: 1 },
      async () => Response.json({ organic: links.map((link) => ({ link })) }),
    );
    const result = await provider.search({
      ...planDiscovery(brief, 1, 4).queries[0]!,
      limit: links.length,
    });
    expect(result.observations.map(({ url, rank }) => [url, rank])).toEqual([
      ["https://example.org/jobs?id=2", 2],
      ["https://other.org/url?q=https://example.org", 6],
    ]);
    expect(result.nextPage).toBe(2);
  });
});
