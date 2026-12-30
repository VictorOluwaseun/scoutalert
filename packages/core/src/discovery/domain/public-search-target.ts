/** Splits standalone design role abbreviations while leaving URLs, paths and other slashes intact for validation. */
export function normalizeDesignRole(target: string): string {
  return target.replace(
    /(?:^|[\s(\[])(?:ui[ \t]*\/[ \t]*ux|ux[ \t]*\/[ \t]*ui)(?=$|[\s)\],;]|[.!?](?:\s|$))/giu,
    (role) => role.replace(/[ \t]*\/[ \t]*/u, " "),
  );
}

/** Keep both design specialties, leaving the job and confirmed remote qualifiers to the web query template. */
export function designJobTerms(target: string, remote: boolean): string {
  if (!/\b(?:ui ux|ux ui)\b/iu.test(target)) {
    return target;
  }
  const role = target.replace(/\s+(?:roles?|jobs?)$/iu, "");
  return remote ? role.replace(/^remote\s+/iu, "") : role;
}

/** Returns searchable words from a confirmed target, or null when the input contains private identifiers or paths. */
export function publicSearchTarget(value: string): string | null {
  const target = normalizeDesignRole(value);
  const compact = target.trim().replace(/\s+/gu, " ");
  if (compact.length > 160 || /[@/:]|\d{6,}|[\r\n]/u.test(target)) {
    return null;
  }
  const words = compact
    .replace(/[^\p{L}\p{N} +#.-]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(words) ? words : null;
}
