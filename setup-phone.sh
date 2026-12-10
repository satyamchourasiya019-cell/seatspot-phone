#!/data/data/com.termux/files/usr/bin/bash
# One-command phone setup (Termux from F-Droid / GitHub):
#
#   curl -fsSL https://seatspot.seatspot.workers.dev/engine/setup-phone.sh | bash
#
# What it does, once:
#   1. installs Node.js if it is missing
#   2. downloads the engine + its supervisor into ~/seatspot
#   3. makes the engine start by itself after a reboot (Termux:Boot) and again
#      whenever Termux is opened (so a kill heals itself)
#   4. starts it now and waits until http://localhost:4040 answers
#
# Safe to re-run: it just updates the files and restarts nothing that is already
# healthy.

set -u

SITE="${SEATSPOT_SITE:-https://seatspot.seatspot.workers.dev}"
DIR="${SEATSPOT_DIR:-$HOME/seatspot}"
PORT="${PORT:-4040}"

case "${PREFIX:-}" in
  */com.termux/files/usr) ;;
  *)
    echo "This script is for Termux. Install Termux from F-Droid (the Play Store build is old),"
    echo "open it, and run the same command there."
    exit 1
    ;;
esac

if ! command -v curl >/dev/null 2>&1; then
  echo "[setup] installing curl…"
  pkg install -y curl >/dev/null 2>&1 || true
fi

if ! command -v node >/dev/null 2>&1; then
  echo "[setup 1/4] installing Node.js (one time, ~40 MB)…"
  pkg update -y >/dev/null 2>&1 || true
  if ! pkg install -y nodejs; then
    echo "[setup] Node.js install failed. Run: pkg install nodejs   (then re-run this script)"
    exit 1
  fi
fi

echo "[setup 2/4] downloading the engine…"
mkdir -p "$DIR"
for file in engine.mjs irctcChart.js run-engine.sh; do
  if ! curl -fsSL --max-time 90 "$SITE/engine/$file" -o "$DIR/$file"; then
    echo "[setup] download failed: $file (check the internet and re-run)"
    exit 1
  fi
done
chmod +x "$DIR/run-engine.sh"

echo "[setup 3/4] enabling auto-start…"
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

echo "[setup 4/4] starting the engine…"
if pgrep -f run-engine.sh >/dev/null 2>&1; then
  echo "[setup] already running."
else
  nohup "$DIR/run-engine.sh" >> "$DIR/engine.log" 2>&1 &
fi

ready=0
tries=0
while [ "$tries" -lt 45 ]; do
  if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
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
