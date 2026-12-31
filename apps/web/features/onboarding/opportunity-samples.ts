/** Keep the dashboard route and guest exploration in sync across server and client builds. */
export const opportunitySamplesEnabled = process.env.NODE_ENV !== "production";
export const opportunitySamplesLabel = "See sample opportunities";
export const opportunitySamplesDisclaimer =
  "Fictional examples · No live search results";
