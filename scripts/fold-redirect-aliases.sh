#!/bin/bash
# Daily: find spare domains that forward to a shop we already list and fold them into it
# (not_a_store + store_edits row; blanks filled on the shop). See scripts/fold-redirect-aliases.mjs.
# ~300 homepage fetches a run, one at a time (2.5s apart); verdicts cached 30 days in logs/redirect-alias-state.json.
set -u
cd "$HOME/storepulse" || exit 1
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
node --env-file=.env.local scripts/heartbeat.mjs fold-redirect-aliases >/dev/null 2>&1 || true
echo "===== fold-redirect-aliases $(date '+%F %T') ====="
node --env-file=.env.local scripts/fold-redirect-aliases.mjs --execute --limit 300 \
  || echo "!! fold-redirect-aliases failed (continuing)"
echo "===== fold-redirect-aliases done $(date '+%F %T') ====="
