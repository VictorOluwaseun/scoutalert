import Link from "next/link";
import {
  opportunitySamplesEnabled,
  opportunitySamplesLabel,
} from "../opportunity-samples";
import type { Category } from "../types";

/** Opens the sample list for the current scout's category where previews are available. */
export function OpportunitySamplesLink({
  category = "employment",
  className,
}: {
  category?: Category;
  className: string;
}) {
  if (!opportunitySamplesEnabled) {
    return null;
  }

  return (
    <Link
      className={className}
      href={`/dashboard/examples?category=${category}`}
    >
      {opportunitySamplesLabel}
    </Link>
  );
}
