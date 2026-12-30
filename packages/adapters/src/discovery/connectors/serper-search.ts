import { z } from "zod";
import { isIP } from "node:net";
import { canonicalDiscoveryUrl } from "../persistence/discovery-identities.js";
import {
  WebSearchProvider,
  type SearchCapability,
  type WebSearchQuery,
  type WebSearchResult,
} from "@repo/core/discovery";
import { readSourceResponse } from "../../scouting/connectors/source-http.js";

const responseSchema = z.object({
  organic: z
    .array(
      z.object({
        link: z.url().max(2048),
        title: z.string().max(1000).optional(),
        snippet: z.string().max(8000).optional(),
        position: z.number().int().positive().optional(),
      }),
    )
    .max(100),
});

/** Keeps source URLs and explicit Google destinations. Opaque navigation tokens provide no source identity. */
function sourceUrl(value: string): string | null {
  const original = new URL(value);
  const wrapper = (url: URL) =>
    ["google.com", "www.google.com"].includes(url.hostname) &&
    ["/goto", "/url"].includes(url.pathname);
  const target = wrapper(original)
    ? (original.searchParams.get("url") ?? original.searchParams.get("q"))
    : value;
  const canonical = target && canonicalDiscoveryUrl(target);
  if (!canonical) {
    return null;
  }
  const destination = new URL(canonical);
  return wrapper(destination) ||
    isIP(destination.hostname.replace(/^\[|\]$/g, ""))
    ? null
    : canonical;
}

/** Google-index adapter preserves public-index semantics; social results do not imply native platform monitoring. */
export class SerperSearchProvider extends WebSearchProvider {
  readonly capability: SearchCapability;

  /** Cost is a configured admission reservation, not a claim about measured provider billing. */
  constructor(
    private readonly apiKey: string,
    settings: { language: string; country: string; requestCostMicros: number },
    private readonly request: typeof fetch = fetch,
  ) {
    super();
    this.capability = {
      id: "serper",
      configuration: "google-search-v3",
      access: "public_index",
      ...settings,
    };
  }

  /** Executes a single bounded result page; provider errors retain the coordinator's spending reservation. */
  async search(query: WebSearchQuery): Promise<WebSearchResult> {
    const response = await this.request("https://google.serper.dev/search", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
      headers: { "X-API-KEY": this.apiKey, "content-type": "application/json" },
      body: JSON.stringify({
        q: query.query,
        hl: query.language,
        gl: query.country ?? undefined,
        tbs: query.freshness === "month" ? "qdr:m" : undefined,
        num: query.limit,
        page: query.page,
      }),
    });
    const parsed = responseSchema.parse(
      await readSourceResponse(response, 1_000_000),
    );
    const page = parsed.organic.slice(0, query.limit);
    const seen = new Set<string>();
    const observations = page.flatMap((item, index) => {
      const url = sourceUrl(item.link);
      if (!url || seen.has(url)) {
        return [];
      }
      seen.add(url);
      return [
        {
          url,
          title: item.title ?? null,
          snippet: item.snippet ?? null,
          rank: item.position ?? index + 1,
        },
      ];
    });

    return {
      kind: "search",
      observations,
      checkedAt: new Date().toISOString(),
      completeness: "window",
      nextPage: page.length === query.limit ? query.page + 1 : null,
    };
  }
}
