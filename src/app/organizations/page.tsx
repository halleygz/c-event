import { redirect } from "next/navigation";
import { OrganizationPicker } from "@/components/account-controls";
import { WorkspaceHeader } from "@/components/workspace";
import { getAuth } from "@/server/auth";
import { pageRequestHeaders } from "@/server/page-access";

export default async function Organizations({ searchParams }: { searchParams: Promise<{ access?: string }> }) {
  const headers = await pageRequestHeaders();
  const auth = getAuth();
  const session = await auth.api.getSession({ headers, query: { disableCookieCache: true, disableRefresh: true } });
  if (!session) redirect("/sign-in");
  const organizations = await auth.api.listOrganizations({ headers });
  const { access } = await searchParams;
  return (
    <>
      <WorkspaceHeader switching={false} />
      <main id="main" className="narrow">
        <p className="eyebrow">Event selection</p>
        <h1>Select an organization</h1>
        <p className="muted">Signed in as {session.user.name}. Choose the event you want to work in.</p>
        {access === "unavailable" && <p className="warning" role="alert">
          You do not have active operational access in the selected organization. Choose another event or ask your event administrator for help.
        </p>}
        {organizations.length > 0 ? <OrganizationPicker organizations={organizations} activeId={session.session.activeOrganizationId ?? null} />
          : <p className="panel">You are not a member of any event. Ask an event administrator to add your account.</p>}
      </main>
    </>
  );
}
