#!/bin/bash
# Store groups — rebuild who-runs-which-stores (store_groups / store_group_members) from data we
# already hold, then the homepage-text brand stockists. DB-only: no crawling, no Shopify-edge budget.
#   Driven by ~/Library/LaunchAgents/com.tembo.store-groups.plist (daily).
set -u
cd "$HOME/storepulse" || exit 1
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"

node --env-file=.env.local scripts/heartbeat.mjs store-groups "rebuilding" >/dev/null 2>&1 || true
echo "===== store-groups $(date '+%F %T') ====="

node --env-file=.env.local scripts/build-store-groups.mjs --countries ZA,KE,NG || echo "!! build-store-groups failed"

# Brand stockists from banked homepage text (store_brand_mentions). Also DB-only, ~3 min for ZA/KE/NG.
# Its first run creates the table; see scripts/mine-brand-mentions.mjs.
node --env-file=.env.local scripts/mine-brand-mentions.mjs --country ZA,KE,NG || echo "!! mine-brand-mentions failed"

node --env-file=.env.local scripts/heartbeat.mjs store-groups "idle — done" >/dev/null 2>&1 || true
echo "===== store-groups done $(date '+%T') ====="
