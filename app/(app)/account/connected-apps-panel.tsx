"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { ConnectedApp } from "@/lib/oauth";
import { revokeConnectedAppAction } from "./actions";
import { Section } from "./account-settings";

const fmt = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** Apps connected by signing in (OAuth): claude.ai, ChatGPT and other MCP connectors. Shown only when
 *  there is at least one, so the page stays quiet for everyone else. */
export function ConnectedAppsPanel({ apps }: { apps: ConnectedApp[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [err, setErr] = useState<string | null>(null);
  if (!apps.length) return null;

  const disconnect = (a: ConnectedApp) => {
    if (!confirm(`Disconnect ${a.name}? It stops working immediately; you can connect it again later.`)) return;
    start(async () => {
      setErr(null);
      const r = await revokeConnectedAppAction(a.id);
      if (r.ok) router.refresh(); else setErr(r.error);
    });
  };

  return (
    <Section title="Connected apps" desc="Apps you signed in to Terrain from. They read store data as you, within your plan.">
      <ul className="divide-y divide-cream/10">
        {apps.map((a) => (
          <li key={a.id} className="flex items-center justify-between gap-3 py-3">
            <div className="min-w-0">
              <div className="truncate text-sm text-cream">{a.name}</div>
              <div className="truncate text-xs text-cream/40">
                {a.redirectHost ? <><span className="font-mono">{a.redirectHost}</span> · </> : null}
                connected {fmt(a.createdAt)} · {a.lastUsedAt ? `last used ${fmt(a.lastUsedAt)}` : "not used yet"}
              </div>
            </div>
            <button onClick={() => disconnect(a)} disabled={pending} className="shrink-0 text-xs text-cream/45 transition hover:text-orange disabled:opacity-50">Disconnect</button>
          </li>
        ))}
      </ul>
      {err && <p className="mt-2 text-sm text-orange">{err}</p>}
    </Section>
  );
}
