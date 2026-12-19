import Link from "next/link";
import type { ReactNode } from "react";
import { Wordmark } from "@/app/components/logo";

// PUBLIC — the API and MCP docs. No login gate, no DB: everything on these pages is static.
export default function DocsLayout({ children }: { children: ReactNode }) {
  return (
    <main className="min-h-screen px-4 py-6 md:px-8">
      <div className="mx-auto max-w-5xl">
        <nav className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-6">
            <Link href="/" className="text-cream"><Wordmark /></Link>
            <Link href="/docs/api" className="text-sm text-cream/60 hover:text-cream">REST API</Link>
            <Link href="/docs/mcp" className="text-sm text-cream/60 hover:text-cream">MCP server</Link>
          </div>
          <Link href="/account" className="rounded-full bg-cyan px-4 py-2 text-sm font-medium text-cyan-deep transition hover:brightness-110">Get an API key</Link>
        </nav>
        {children}
        <footer className="mt-16 border-t border-cream/12 pt-6 text-sm text-cream/45">
          <span><Link href="/" className="text-cream/70 hover:text-cream">Terrain</Link> · ecommerce intelligence for Africa · API and MCP access are on the Partner plan</span>
        </footer>
      </div>
    </main>
  );
}
