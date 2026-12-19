"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import type { ApiKeyInfo } from "@/lib/api-keys";
import { createApiKeyAction, revokeApiKeyAction } from "./actions";
import { Section, inputCls } from "./account-settings";

type Api =
  | { allowed: true; keys: ApiKeyInfo[] }
  | { allowed: false; reason: string; upgrade: boolean; keys: ApiKeyInfo[] };

const fmt = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

export function ApiKeysPanel({ api }: { api: Api }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<{ key: string; name: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const create = () => start(async () => {
    setErr(null);
    const r = await createApiKeyAction(name);
    if (r.ok) { setFresh({ key: r.key, name: r.info.name }); setCopied(false); setName(""); router.refresh(); }
    else setErr(r.error);
  });
  const revoke = (k: ApiKeyInfo) => {
    if (!confirm(`Revoke "${k.name}" (${k.prefix}…)? Anything using it stops working immediately. This can't be undone.`)) return;
    start(async () => {
      setErr(null);
      const r = await revokeApiKeyAction(k.id);
      if (r.ok) router.refresh(); else setErr(r.error);
    });
  };
  const copy = async () => {
    if (!fresh) return;
    await navigator.clipboard.writeText(fresh.key).catch(() => {});
    setCopied(true);
  };

  return (
    <Section title="API keys" desc="Query Terrain from your own code or from an AI assistant (Claude, Cursor, ChatGPT) over the API and MCP.">
      <div className="space-y-4">
        {!api.allowed && (
          <div className="rounded-xl border border-cream/10 bg-cream/[0.02] p-4 text-sm text-cream/70">
            <p>{api.reason}</p>
            {api.upgrade && (
              <Link href="/billing" className="mt-2 inline-block text-sm text-mint underline-offset-2 hover:underline">See plans →</Link>
            )}
          </div>
        )}

        {fresh && (
          <div className="rounded-xl border border-mint/30 bg-mint/[0.06] p-4">
            <div className="text-sm font-medium text-cream">Your new key “{fresh.name}”</div>
            <p className="mt-1 text-xs text-cream/55">Copy it now — for your security we only store a fingerprint, so it can&apos;t be shown again.</p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded-lg border border-cream/15 bg-ink/40 px-3 py-2 font-mono text-xs text-cream">{fresh.key}</code>
              <button onClick={copy} className="rounded-full bg-mint px-4 py-2 text-sm font-semibold text-ink transition hover:brightness-105">
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
            <button onClick={() => setFresh(null)} className="mt-3 text-xs text-cream/45 hover:text-cream">I&apos;ve saved it — hide</button>
          </div>
        )}

        {api.keys.length > 0 && (
          <ul className="divide-y divide-cream/10">
            {api.keys.map((k) => (
              <li key={k.id} className="flex items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <div className="truncate text-sm text-cream">{k.name}</div>
                  <div className="truncate text-xs text-cream/40">
                    <span className="font-mono">{k.prefix}…</span> · created {fmt(k.createdAt)} · {k.lastUsedAt ? `last used ${fmt(k.lastUsedAt)}` : "never used"}
                  </div>
                </div>
                <button onClick={() => revoke(k)} disabled={pending} className="shrink-0 text-xs text-cream/45 transition hover:text-orange disabled:opacity-50">Revoke</button>
              </li>
            ))}
          </ul>
        )}

        {api.allowed && (
          <div className="rounded-xl border border-cream/10 bg-cream/[0.02] p-4">
            <div className="mb-3 text-sm font-medium text-cream/80">Create a key</div>
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-[200px] flex-1">
                <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} maxLength={60}
                  placeholder="What's it for? e.g. CRM sync, Claude" onKeyDown={(e) => e.key === "Enter" && !pending && create()} />
              </div>
              <button onClick={create} disabled={pending}
                className="rounded-full bg-mint px-5 py-2.5 text-sm font-semibold text-ink transition hover:brightness-105 disabled:opacity-50">
                {pending ? "Creating…" : "Create key"}
              </button>
            </div>
            <p className="mt-2 text-xs text-cream/35">
              Keys act as you: same plan, same monthly export allowance. Send it as <span className="font-mono">Authorization: Bearer …</span>.
              Check a key with <span className="font-mono">GET https://heyterrain.com/api/v1/me</span>.{" "}
              <a href="/docs/api" className="text-cyan hover:underline">API docs</a> · <a href="/docs/mcp" className="text-cyan hover:underline">MCP setup</a>
            </p>
            <p className="mt-2 text-xs text-cream/35">
              AI assistants (Claude, Cursor, VS Code) connect over MCP at <span className="font-mono">https://heyterrain.com/api/mcp</span> with the same key. In Claude Code:{" "}
              <span className="font-mono break-all">claude mcp add --transport http terrain https://heyterrain.com/api/mcp --header &quot;Authorization: Bearer YOUR_KEY&quot;</span>
            </p>
          </div>
        )}

        {err && <p className="text-xs text-orange">{err}</p>}
      </div>
    </Section>
  );
}
