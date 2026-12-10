#!/data/data/com.termux/files/usr/bin/bash
# Keeps the SeatSpot chart engine alive on this phone with zero babysitting:
#   * restarts it when it stops (crash, Android kill, power save)
#   * re-downloads engine.mjs + irctcChart.js on every start, so updates need
#     no manual step on the phone
#   * holds a Termux wake lock so Android does not freeze it in the background
#
# Started by ~/.termux/boot/10-seatspot.sh (Termux:Boot) and by the ~/.bashrc
# hook that setup-phone.sh adds, so opening Termux repairs it too.
#
# Run it by hand any time:  ~/seatspot/run-engine.sh

set -u

DIR="${SEATSPOT_DIR:-$HOME/seatspot}"
SITE="${SEATSPOT_SITE:-https://seatspot.seatspot.workers.dev}"
PORT="${PORT:-4040}"
# Loopback only: the app on this phone reads http://localhost:4040. Nothing on
# the WiFi needs to reach this engine.
HOST="${HOST:-127.0.0.1}"
export PORT HOST

mkdir -p "$DIR"
cd "$DIR" || exit 1

if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock >/dev/null 2>&1
fi

echo "[seatspot] engine loop started $(date)" >> "$DIR/engine.log"

while true; do
  # Only swap in a new engine when both files download: a half-updated pair is
  # worse than yesterday's engine. Short timeouts keep a restart quick when the
  # phone is offline or the network is slow.
  if curl -fsSL --connect-timeout 5 --max-time 25 "$SITE/engine/engine.mjs" -o "$DIR/.engine.new" 2>/dev/null &&
    curl -fsSL --connect-timeout 5 --max-time 25 "$SITE/engine/irctcChart.js" -o "$DIR/.chart.new" 2>/dev/null; then
    mv "$DIR/.engine.new" "$DIR/engine.mjs"
    mv "$DIR/.chart.new" "$DIR/irctcChart.js"
  fi
  rm -f "$DIR/.engine.new" "$DIR/.chart.new"

  echo "[seatspot] starting engine $(date)" >> "$DIR/engine.log"
  node "$DIR/engine.mjs" >> "$DIR/engine.log" 2>&1
  echo "[seatspot] engine stopped $(date) — restarting in 3s" >> "$DIR/engine.log"
  sleep 3
done
