import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Icon } from "@repo/ui/components/icon";
import { DashboardShell } from "@/features/scouts/dashboard-shell";
import { OpportunityPreview } from "@/features/onboarding/components/opportunity-preview";
import { opportunitySamplesEnabled } from "@/features/onboarding/opportunity-samples";
import { readScoutDashboard } from "@/server/api-client/scout-api";
import type { Category } from "@/features/onboarding/types";

export const metadata = { title: "Sample opportunities · ScoutAlert" };

/** Keep this route outside the dashboard loading boundary so production can return 404 before streaming. */
export default async function ExamplesPage({
  searchParams,
}: {
  searchParams: Promise<{ category?: string }>;
}) {
  if (!opportunitySamplesEnabled) {
    notFound();
  }

  const result = await readScoutDashboard();

  if (result.status === "signed_out") {
    redirect("/sign-in");
  }

  if (result.status !== "ready") {
    redirect("/dashboard");
  }

  const query = await searchParams;
  const category: Category =
    query.category === "contracts" || query.category === "services"
      ? query.category
      : "employment";

  return (
    <DashboardShell account={result.page.account} examples>
      <div className="workspace-examples scout-page">
        <Link className="workspace-back" href="/dashboard">
          <Icon name="arrowLeft" size={19} />
          Back to my dashboard
        </Link>
        <OpportunityPreview draft={{ category }} guest={false} />
      </div>
    </DashboardShell>
  );
}
