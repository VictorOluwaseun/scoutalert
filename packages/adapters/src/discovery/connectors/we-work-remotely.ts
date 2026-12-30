/** Only job detail URLs use the board's posting template. Category pages and the home page are separate sources. */
export function isWeWorkRemotelyJob(url: string): boolean {
  return /^https:\/\/(?:www\.)?weworkremotely\.com\/remote-jobs\/[^/?#]+\/?(?:\?[^#]*)?$/iu.test(
    url,
  );
}

/** Removes standalone display counters only. Absolute dates, application instructions and job requirements remain evidence. */
export function listingText(text: string): string {
  return text
    .split("\n")
    .filter(
      (line) =>
        !/^(?:(?:\* )?Posted (?:on )?\d+ (?:minute|hour|day|week|month)s? ago|Jobs posted: [\d,]+|[\d,]+ Remote jobs posted)$/iu.test(
          line.trim(),
        ),
    )
    .join("\n");
}

/** Rotating sponsored click IDs are unrelated to applying. Preserve every other destination and its query parameters. */
export function isListingAd(link: { url: string }): boolean {
  return /^https:\/\/(?:www\.)?weworkremotely\.com\/listing_ads\/\d+\/click(?:\?|$)/iu.test(
    link.url,
  );
}
