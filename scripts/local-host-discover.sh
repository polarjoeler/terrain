#!/bin/bash
# Daily KE/NG neighbour discovery: reverse-IP the shared servers our visible local shops sit on and
# bank the new shops found there (published=false). See scripts/local-host-discover.mjs.
# HackerTarget's free API allows ~20 lookups a day, so one run a day uses it up; state (servers
# looked up, sites checked) lives in logs/local-host-state.json.
set -u
cd "$HOME/storepulse" || exit 1
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
node --env-file=.env.local scripts/heartbeat.mjs local-host-discover >/dev/null 2>&1 || true
echo "===== local-host-discover $(date '+%F %T') ====="
node --env-file=.env.local scripts/local-host-discover.mjs --markets KE,NG --lookups 18 \
  || echo "!! local-host-discover failed (continuing)"
echo "===== local-host-discover done $(date '+%F %T') ====="
