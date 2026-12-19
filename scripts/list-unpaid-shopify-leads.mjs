#!/usr/bin/env node
/**
 * Print the domains of live Shopify leads in the given markets that have no payment providers yet,
 * one per line — the scope list for the browser checkout probe (scripts/browser-probe.sh), so its
 * Chrome time goes to focus-market leads rather than the whole worldwide cache.
 *
 *   node --env-file=.env.local scripts/list-unpaid-shopify-leads.mjs ZA KE NG > /tmp/list.txt
 *
 * A lead here = published, not tagged not_a_store, not dead/migrated (Mission Control's definition);
 * "no payments" = payments empty and not already known to have no checkout.
 */
import postgres from "postgres";

const countries = process.argv.slice(2).map((c) => c.trim().toUpperCase()).filter(Boolean);
if (!countries.length) { console.error("usage: list-unpaid-shopify-leads.mjs ZA KE NG"); process.exit(1); }

const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1,
  connection: { statement_timeout: 120000 } });
try {
  const rows = await sql`SELECT domain FROM imported_stores
    WHERE published AND country = ANY(${countries}) AND lower(platform) = 'shopify'
      AND activity_tier IS DISTINCT FROM 'not_a_store'
      AND coalesce(live_status, '') NOT IN ('dead', 'migrated')
      AND coalesce(payments, '') = '' AND payments_source IS DISTINCT FROM 'no_checkout'`;
  process.stdout.write(rows.map((r) => r.domain).join("\n") + (rows.length ? "\n" : ""));
  console.error(`${rows.length.toLocaleString()} unpaid Shopify leads in ${countries.join(", ")}`);
} finally { await sql.end(); }
