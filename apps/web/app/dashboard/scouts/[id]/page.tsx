import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { buttonVariants } from "@repo/ui/components/button";
import { readManagedScout } from "@/server/api-client/scout-api";
import { DashboardShell } from "@/features/scouts/dashboard-shell";
import { EditScout } from "@/features/scouts/edit-scout";

export const metadata = { title: "Edit your scout · ScoutAlert" };

/** Loads owner-scoped state on the server; only a confirmed explicit save changes the scout. */
export default async function EditScoutPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ section?: string }>;
}) {
  const { id } = await params;
  const alertsOnly = (await searchParams).section === "alerts";
  const result = await readManagedScout(id);

  if (result.status === "signed_out") {
    redirect("/sign-in");
  }

  if (result.status === "missing") {
    notFound();
  }

  if (result.status === "ready") {
    return (
      <DashboardShell account={result.account} section="scouts">
        <EditScout
          key={`${result.scout.id}:${result.scout.version}:${alertsOnly}`}
          scout={result.scout}
          alertsOnly={alertsOnly}
        />
      </DashboardShell>
    );
  }

  return (
    <DashboardShell section="scouts">
      <div className="workspace-unavailable">
        <h1>We couldn’t load this scout.</h1>
        <p>
          Your saved details are safe. Return to your dashboard and try again.
        </p>
        <Link className={buttonVariants()} href="/dashboard">
          Back to dashboard
        </Link>
      </div>
    </DashboardShell>
  );
}
