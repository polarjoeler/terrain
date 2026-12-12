#!/bin/bash
# Launch dating for other-CMS stores (Bumpa, Squarespace, Wix, WordPress plugins, self-hosted carts):
# see scripts/other-cms-date.mjs for the signal per platform. Hosted platforms go through the proxy
# fleet at 2 at a time each; self-hosted stores are their own servers. Attempts are remembered in
# logs/other-cms-date-state.json, so each run only tops up stores not yet tried (or due a retry).
set -u
cd "$HOME/storepulse" || exit 1
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
source "$(dirname "$0")/lib/markets.sh"
node --env-file=.env.local scripts/heartbeat.mjs other-cms-date >/dev/null 2>&1 || true
echo "===== other-cms-date $(date '+%F %T') ====="
STORE_PROBE_PROXY_FILE="${STORE_PROBE_PROXY_FILE:-$HOME/shopify-radar/proxies.txt}" \
  node --env-file=.env.local scripts/other-cms-date.mjs --markets "$MARKETS" --limit 600 --concurrency 8 \
  || echo "!! other-cms-date failed (continuing)"
echo "===== other-cms-date done $(date '+%F %T') ====="
