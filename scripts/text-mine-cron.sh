#!/bin/bash
# text-mine — runs on Rex (always-on, ~85% idle CPU). Moved from Chad 2026-11-23: on Chad it stopped
# whenever the laptop slept and hadn't run since 10-25.
# Reads the banked homepage/contact copy already in the DB and extracts commercial attributes
# (business model, physical store, ships-international, founded year) with the LOCAL 7B model.
# ZERO network: it never touches the shared Shopify-edge IP budget, so it competes with nothing —
# the right job for Rex's idle CPU. Resumable (only rows with banked text and no text_mined_at). Low
# priority (Nice/LowPriorityIO in the plist) so it yields to everything else on the box.
#
# ZA/KE/NG FIRST, then the rest of the customer-visible markets (lib/markets.ts VISIBLE_MARKETS), then
# Japan. Each batch stays on one group until it's drained. Not the rest of the world: only a few thousand stores there have saved
# text, among more than 4 million that don't, and finding them takes longer than the 2-minute limit.
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
cd /Users/joel/storepulse || exit 1

LOCK=/tmp/tembo-text-mine.lock
if ! mkdir "$LOCK" 2>/dev/null; then
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +180 2>/dev/null)" ]; then
    rmdir "$LOCK" 2>/dev/null; mkdir "$LOCK" 2>/dev/null || exit 0
  else
    echo "another text-mine holds the lock — exiting"; exit 0
  fi
fi
trap 'rmdir "$LOCK" 2>/dev/null' EXIT

VISIBLE="ZA,KE,NG,EG,MA,GH,TZ,UG,DZ,TN,CI,SN,MU,MZ,CM,BW,AO,NA,RW,ZM,ET,ZW,LY,MW,SO,LS,SZ"
DEADLINE=$(( $(date +%s) + 7000 ))   # ~1h55m — finish before the next 2h fire
echo "===== text-mine $(date '+%F %T') ====="
NOTE=""; READ=0
SCOPE="ZA,KE,NG"
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  OUT=$(node --env-file=.env.local scripts/text-mine.mjs --country "$SCOPE" --limit 300 2>&1); RC=$?
  echo "$OUT" | grep -E "store\(s\)|mined|nothing to mine|[Ee]rror" | head -3
  READ=$(( READ + $(echo "$OUT" | sed -nE 's/^Done\. ([0-9]+) mined.*/\1/p' | tail -1 | grep . || echo 0) ))
  # A failed run would otherwise be retried back-to-back for the whole window. Stop and let the
  # next fire try again.
  if [ $RC -ne 0 ]; then
    WHY=$(echo "$OUT" | grep -E "^failed:" | tail -1); NOTE="${WHY:-failed: exit $RC}"
    echo "→ text-mine exited $RC ($NOTE); stopping this fire"; break
  fi
  # text-mine.mjs prints "nothing to mine" when a scope is empty. Without this the loop would repeat
  # the same search back-to-back for the full ~2h window.
  if echo "$OUT" | grep -q "nothing to mine"; then
    echo "→ ${SCOPE:0:8} drained"
    case "$SCOPE" in
      "ZA,KE,NG") SCOPE="$VISIBLE"; continue ;;
      "$VISIBLE") SCOPE="JP"; continue ;;
    esac
    NOTE="idle — queue empty"; break
  fi
done
# health-check alerts when "text-mine" goes stale, so only a run that read stores or found none left may
# write it. Anything else goes under "text-mine-failed", with the reason.
TASK="text-mine"
if [ "$READ" -gt 0 ]; then NOTE="done · $READ read${NOTE:+ · $NOTE}"
elif [ "$NOTE" != "idle — queue empty" ]; then TASK="text-mine-failed"; NOTE="${NOTE:-failed: no store could be read}"; fi
node --env-file=.env.local scripts/heartbeat.mjs "$TASK" "$NOTE" >/dev/null 2>&1 || true
echo "===== done $(date '+%F %T') ====="
