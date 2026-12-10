#!/data/data/com.termux/files/usr/bin/bash
# Offline install of the SeatSpot chart engine on this phone.
# Everything it needs is in this folder, so it works without downloading.
#
#   bash install-local.sh
#
# What it does, once:
#   1. installs Node.js if it is missing (this one step needs internet)
#   2. copies the engine into ~/seatspot
#   3. makes the engine start by itself after a reboot (Termux:Boot) and again
#      whenever Termux is opened (so a kill heals itself)
#   4. starts it now and waits until http://localhost:4040 answers
#
# Safe to re-run: it copies the files again and restarts the engine.

set -u

SRC="$(cd "$(dirname "$0")" && pwd)"
DIR="${SEATSPOT_DIR:-$HOME/seatspot}"
PORT="${PORT:-4040}"

case "${PREFIX:-}" in
  */com.termux/files/usr) ;;
  *)
    echo "This script is for Termux."
    echo "Install Termux from F-Droid, open it, and run this file there."
    exit 1
    ;;
esac

if ! command -v node >/dev/null 2>&1; then
  echo "[1/4] installing Node.js (one time, ~40 MB, needs internet)…"
  pkg update -y >/dev/null 2>&1 || true
  if ! pkg install -y nodejs; then
    echo "Node.js install failed. Run:  pkg install nodejs   then run this file again."
    exit 1
  fi
fi

echo "[2/4] copying the engine to $DIR…"
mkdir -p "$DIR"
for file in engine.mjs irctcChart.js seatspot.html run-engine.sh; do
  if [ ! -f "$SRC/$file" ]; then
    echo "missing file in this folder: $file"
    exit 1
  fi
  cp -f "$SRC/$file" "$DIR/$file"
done
chmod +x "$DIR/run-engine.sh"

echo "[3/4] enabling auto-start…"
mkdir -p "$HOME/.termux/boot"
cat > "$HOME/.termux/boot/10-seatspot.sh" <<BOOT
#!$PREFIX/bin/sh
termux-wake-lock 2>/dev/null
nohup "$DIR/run-engine.sh" >> "$DIR/engine.log" 2>&1 &
BOOT
chmod +x "$HOME/.termux/boot/10-seatspot.sh"

MARK="# seatspot-engine-autostart"
if ! grep -qF "$MARK" "$HOME/.bashrc" 2>/dev/null; then
  {
    echo ""
    echo "$MARK"
    echo "if ! pgrep -f run-engine.sh >/dev/null 2>&1; then nohup '$DIR/run-engine.sh' >> '$DIR/engine.log' 2>&1 & fi"
  } >> "$HOME/.bashrc"
fi

echo "[4/4] starting the engine…"
if pgrep -f run-engine.sh >/dev/null 2>&1; then
  # The files were just replaced, so stop the old engine; the loop starts the new one.
  pkill -f "$DIR/engine.mjs" 2>/dev/null
  sleep 1
else
  nohup "$DIR/run-engine.sh" >> "$DIR/engine.log" 2>&1 &
fi

health() {
  node -e "fetch('http://127.0.0.1:$PORT/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1
}

ready=0
tries=0
while [ "$tries" -lt 45 ]; do
  if health; then
    ready=1
    break
  fi
  tries=$((tries + 1))
  sleep 1
done

echo ""
if [ "$ready" = "1" ]; then
  echo "Done — engine is running."
else
  echo "Engine was started but has not answered yet. Check:  tail -30 $DIR/engine.log"
  echo "If Node is slow on the first run, wait a minute and open http://localhost:$PORT again."
fi

cat <<DONE

Open this in Chrome:  http://localhost:$PORT
  → menu ⋮  →  "Add to Home screen"   (it then opens like an app, full screen)

Two one-time Android steps so it never stops again:
  1. Settings → Apps → Termux → Battery → "Unrestricted"
     (otherwise Android freezes background work)
  2. Install "Termux:Boot" from F-Droid, then open it once
     (so the engine comes back by itself after a phone restart)

After that you never touch Termux again:
  * restart / Android kill / airplane mode  →  it comes back on its own
  * new versions of SeatSpot  →  downloaded automatically on each start
  * log  →  tail -f $DIR/engine.log
DONE
