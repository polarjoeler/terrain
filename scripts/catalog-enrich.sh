#!/bin/bash
# Catalog-enrich lane: derives a real launch date (earliest product) + product_count from each
# store's products.json. Fanned across the Webshare proxy fleet so it is NOT capped by the single
# residential-IP Shopify-edge budget (~1,200/day direct). ORDER BY self-prioritises ZA/KE/NG then
# undated rows, with 35% of each run reserved for global undated Shopify (newest finds first).
# catalog_checked_at marks attempts (terminal + success), so each run only tops up newly-landed rows.
# Also drives catalogue fingerprints — Shopify and Woo, both into store_catalog_fp — then the
# weekly clone sweep over them (store_catalog_fp → catalog_matches).
set -u
cd "$HOME/storepulse" || exit 1
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
export STORE_PROBE_PROXY_FILE="$HOME/shopify-radar/proxies.txt"
# Wall-clock cap per step (macOS has no `timeout`): a stuck step is killed and the lane moves on,
# instead of one hang freezing every later step and every later run (woo-catalog-fp hung 3.6 days, 14→18 Nov).
cap() { local secs="$1"; shift; perl -e 'alarm shift; exec @ARGV or die "exec: $!"' "$secs" "$@"; }
node --env-file=.env.local scripts/heartbeat.mjs catalog-enrich >/dev/null 2>&1 || true
echo "===== catalog-enrich $(date '+%F %T') ====="
# 5,000 a run at concurrency 16 (was 1,500 at 4). Measured 2026-11-30 over the fleet: ~25% of
# products.json reads succeed whether 2 or 16 run at once, so the refusals are not our pace and 16 is
# ~6x faster for the same hit rate. The body is gzipped now (lib/proxy-fetch), ~92% fewer bytes, so
# 3x the stores still moves far less Webshare bandwidth than before. 35% of each run is reserved for
# stores outside ZA/KE/NG (--global-share in catalog-enrich.mjs).
cap 10800 node --env-file=.env.local scripts/catalog-enrich.mjs --limit 5000 --concurrency 16 || echo "!! catalog-enrich failed (continuing)"
# Catalogue fingerprints (ZA/KE/NG): backfill, then the monthly refresh. Polite by design — a store
# that 429s is parked for a few days, never retried in-run (see --fp in catalog-enrich.mjs). Stops early
# when nearly every store refuses (futileGuard); the rest wait for the next run.
cap 3600 node --env-file=.env.local scripts/catalog-enrich.mjs --fp --limit 500 || echo "!! catalog fingerprints failed (continuing)"
# Woo fingerprints into the same table, via the public Store API — Woo is excluded from
# catalog-enrich on purpose (products.json is Shopify-only). Self-hosted origins, so this goes
# direct: it spends no Webshare bandwidth and no Shopify-edge budget. About 38% answer; a 404 is
# permanent (old Woo or REST disabled) and parks the store for 120 days instead of re-probing it.
cap 3600 node --env-file=.env.local scripts/woo-catalog-fp.mjs --limit 500 || echo "!! woo fingerprints failed (continuing)"
# Weekly clone sweep over the fingerprints — DB-light (one scan), the scoring runs in memory here.
MARK="$HOME/storepulse/logs/.clone-sweep-last"
if [ ! -f "$MARK" ] || [ -n "$(find "$MARK" -mmin +1380 2>/dev/null)" ]; then
  cap 3600 node --env-file=.env.local scripts/clone-sweep.mjs && touch "$MARK" || echo "!! clone-sweep failed (continuing)"
fi
echo "===== catalog-enrich done $(date '+%F %T') ====="
