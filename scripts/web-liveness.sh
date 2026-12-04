#!/bin/bash
# Opens the homepage of visible non-Shopify leads (scripts/web-liveness.mjs). Rex, every 6h, 1,200 a run:
# ~59k leads, so a full pass takes about 12 days (longer for YouCan: one server holds ~5,000 of them and gets at most
# 40 visits a run). No Shopify budget is spent.
#
# Its own job because it was first put inside liveness.sh, whose launchd job was not loaded anywhere: merged
# 2026-12-03, never ran. The heartbeat below is what health-check watches.
set -u
cd "$HOME/storepulse" || exit 1
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
command -v node >/dev/null || { echo "FATAL node not on PATH" >&2; exit 127; }

echo "===== web-liveness $(date '+%F %T') ====="
node --env-file=.env.local scripts/web-liveness.mjs --limit 1200
rc=$?
# Only a run that finished counts as alive: one that stopped on its own outage check should show up as stale.
[ "$rc" -eq 0 ] && { node --env-file=.env.local scripts/heartbeat.mjs web-liveness "idle — done" >/dev/null 2>&1 || true; }
echo "===== web-liveness done $(date '+%F %T') rc=$rc ====="
exit $rc
