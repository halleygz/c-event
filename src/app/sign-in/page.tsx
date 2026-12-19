import { redirect } from "next/navigation";
import { SignInForm } from "@/components/account-controls";
import { Brand } from "@/components/workspace";
import { getAuth } from "@/server/auth";
import { pageRequestHeaders } from "@/server/page-access";

export default async function SignIn() {
  const session = await getAuth().api.getSession({ headers: await pageRequestHeaders(),
    query: { disableCookieCache: true, disableRefresh: true } });
  if (session) redirect("/operator");
  return (
    <main id="main" className="auth-main">
      <Brand />
      <section className="auth-card panel" aria-labelledby="sign-in-heading">
        <p className="eyebrow">Event staff portal</p>
        <h1 id="sign-in-heading">Sign in</h1>
        <p className="muted">Use the email and password provided by your event administrator.</p>
        <SignInForm />
      </section>
    </main>
  );
}
