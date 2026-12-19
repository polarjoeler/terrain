/** OAuth consent: "<app> wants to read your Terrain data". Reached from a connector UI (claude.ai,
 *  ChatGPT, Claude Code…) during setup. Signs the user in with the normal magic link first if needed,
 *  then asks once. The decision posts to /api/oauth/authorize, which re-checks everything. */

import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { Wordmark } from "@/app/components/logo";
import { currentUser, isAdmin } from "@/lib/auth";
import { getSubscriber } from "@/lib/subscriptions";
import { apiEntitlement } from "@/lib/api-keys";
import { parseAuthorize } from "@/lib/oauth";

export const dynamic = "force-dynamic";
export const metadata = { title: "Connect an app — Terrain", robots: { index: false } };

function Card({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center px-6 py-16">
      <Link href="/" className="mb-10 text-cream"><Wordmark size="text-2xl" tone="cream" /></Link>
      <div className="w-full max-w-md rounded-[2rem] bg-paper p-8 text-ink md:p-10">{children}</div>
    </main>
  );
}

export default async function Authorize({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) if (typeof v === "string") params.set(k, v);

  const h = await headers();
  const origin = `${h.get("x-forwarded-proto") ?? "https"}://${h.get("x-forwarded-host") ?? h.get("host")}`;
  const parsed = await parseAuthorize(params, origin);
  if (!parsed.ok && "redirect" in parsed) redirect(parsed.redirect);
  if (!parsed.ok) {
    return <Card><h1 className="font-display text-3xl">Can&apos;t connect</h1><p className="mt-3 text-sm text-ink/60">{parsed.show}</p></Card>;
  }
  const { client, redirectUri } = parsed.req;

  const email = await currentUser();
  if (!email) redirect(`/login?next=${encodeURIComponent(`/oauth/authorize?${params.toString()}`)}`);

  const sub = isAdmin(email) ? null : await getSubscriber(email).catch(() => null);
  const ent = apiEntitlement(sub, isAdmin(email));
  const returnHost = new URL(redirectUri).host;
  const hidden = [...params.entries()].map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />);

  return (
    <Card>
      <h1 className="font-display text-3xl leading-tight">Connect {client.clientName} to Terrain?</h1>
      {ent.allowed ? (
        <>
          <p className="mt-4 text-sm text-ink/70">
            <strong>{client.clientName}</strong> will be able to search and read Terrain&apos;s store data as <strong>{email}</strong>:
            counts, store details, apps, payments and filters.
          </p>
          <ul className="mt-4 space-y-1.5 text-sm text-ink/60">
            <li>• Read-only. It can&apos;t change anything in your account.</li>
            <li>• Contact details it asks for count against your monthly allowance.</li>
            <li>• Disconnect it any time under Account → Connected apps.</li>
          </ul>
          <p className="mt-4 text-xs text-ink/45">You&apos;ll be sent back to <span className="font-mono">{returnHost}</span>. Only continue if you started this from there.</p>
          <form method="POST" action="/api/oauth/authorize" className="mt-6 flex gap-3">
            {hidden}
            <button name="decision" value="allow" className="flex-1 rounded-full bg-orange px-5 py-3 text-sm font-medium text-cream transition hover:brightness-95">Allow</button>
            <button name="decision" value="deny" className="flex-1 rounded-full border border-ink/15 px-5 py-3 text-sm font-medium text-ink/70 transition hover:bg-ink/5">Cancel</button>
          </form>
        </>
      ) : (
        <>
          <p className="mt-4 text-sm text-ink/70">{ent.reason}</p>
          {ent.upgrade && <Link href="/billing" className="mt-5 inline-block rounded-full bg-orange px-5 py-3 text-sm font-medium text-cream hover:brightness-95">See plans</Link>}
          <form method="POST" action="/api/oauth/authorize" className="mt-3">
            {hidden}
            <button name="decision" value="deny" className="text-sm text-ink/55 underline underline-offset-2 hover:text-ink">Go back to {returnHost}</button>
          </form>
        </>
      )}
      <form method="POST" action="/api/auth/signout" className="mt-6 text-xs text-ink/40">
        Signed in as {email}. <button className="underline underline-offset-2 hover:text-ink">Not you? Sign out</button>
      </form>
    </Card>
  );
}
