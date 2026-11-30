#!/bin/bash
# Shopify deep-enrich — runs on LUCY over the Rain line (the 2nd residential IP = a 2nd independent
# Shopify-edge rate budget). This is the lane that makes Rain pay for itself: Rex's deep-enrich is
# NON-Shopify only, and the payment/checkout lane already scales via the Webshare proxy fleet, so the
# Shopify homepage pass (theme / apps / subscription_tools — the "app coverage" gap) runs NOWHERE else.
# DIRECT residential fetch (deliberately NO Webshare — datacenter IPs get 429'd harder on Shopify edge),
# paced to the ~1,200/day single-IP ceiling (~1% throttle). Backlog ~103k Shopify stores; clears steadily.
#   ONE COPY PER PUBLIC IP — a second copy on a machine sharing an IP just re-creates contention.
#   · Lucy (Rain IP): com.tembo.deep-enrich-shopify.plist, newest-first (the default).
#   · Rex (home IP, from 2026-12-01): com.tembo.deep-enrich-shopify-rex.plist with DEEP_ORDER=priority,
#     biggest stores first, so the two lanes work the backlog from opposite ends. Rex's home IP also
#     carries the Shopify contact crawl (com.tembo.contact-enrich-shopify), cut to 1,300/day so the
#     IP's total Shopify volume stays where it was. Never run both lanes' copies on the same IP.
set -u
cd "$HOME/storepulse" || exit 1
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
unset STORE_PROBE_PROXY_FILE   # force DIRECT off the Rain IP — that IS the point of this lane

node --env-file=.env.local scripts/heartbeat.mjs deep-enrich-shopify "Shopify homepages (Rain)" >/dev/null 2>&1 || true
echo "===== deep-enrich-shopify $(date '+%F %T') ====="
node --env-file=.env.local scripts/deep-enrich.mjs --platform shopify --order "${DEEP_ORDER:-newest}" --limit "${DEEP_LIMIT:-1200}" --concurrency 2 || echo "!! deep-enrich-shopify failed"
node --env-file=.env.local scripts/heartbeat.mjs deep-enrich-shopify "idle — done" >/dev/null 2>&1 || true
echo "===== deep-enrich-shopify done $(date '+%T') ====="
