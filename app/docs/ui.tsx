/** Small building blocks shared by the /docs pages. Server components; no client JS. */

import Link from "next/link";
import type { ReactNode } from "react";

export function Code({ children, label }: { children: string; label?: string }) {
  return (
    <figure className="mt-3 overflow-hidden rounded-xl border border-cream/12 bg-black/30">
      {label && <figcaption className="border-b border-cream/10 px-4 py-1.5 text-[11px] uppercase tracking-[0.14em] text-cream/40">{label}</figcaption>}
      <pre className="overflow-x-auto px-4 py-3 font-mono text-[13px] leading-relaxed text-cream/85"><code>{children}</code></pre>
    </figure>
  );
}

export const C = ({ children }: { children: ReactNode }) => (
  <code className="rounded bg-cream/[0.07] px-1.5 py-0.5 font-mono text-[0.88em] text-cream/90">{children}</code>
);

export function H2({ id, children }: { id: string; children: ReactNode }) {
  return (
    <h2 id={id} className="mt-14 scroll-mt-6 font-display text-2xl tracking-tight text-cream md:text-3xl">
      <a href={`#${id}`} className="hover:text-cyan">{children}</a>
    </h2>
  );
}

export const P = ({ children }: { children: ReactNode }) => <p className="mt-3 max-w-3xl leading-relaxed text-cream/70">{children}</p>;

export function Table({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <div className="mt-4 overflow-x-auto rounded-xl border border-cream/12">
      <table className="w-full text-left text-sm">
        <thead className="bg-cream/[0.04] text-xs uppercase tracking-[0.12em] text-cream/45">
          <tr>{head.map((h) => <th key={h} className="px-4 py-2 font-medium">{h}</th>)}</tr>
        </thead>
        <tbody className="divide-y divide-cream/8">
          {rows.map((r, i) => (
            <tr key={i} className="align-top">{r.map((c, j) => <td key={j} className="px-4 py-2 text-cream/75">{c}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Toc({ items }: { items: [string, string][] }) {
  return (
    <nav className="mt-8 flex flex-wrap gap-x-5 gap-y-2 text-sm text-cream/50">
      {items.map(([id, label]) => <a key={id} href={`#${id}`} className="hover:text-cream">{label}</a>)}
    </nav>
  );
}

export const DocLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <Link href={href} className="text-cyan underline decoration-cyan/30 underline-offset-2 hover:decoration-cyan">{children}</Link>
);
