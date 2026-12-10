#!/data/data/com.termux/files/usr/bin/sh
# Keeps the SeatSpot chart engine running after the phone reboots.
#
# One-time setup (Termux + the Termux:Boot add-on from F-Droid):
#   mkdir -p ~/.termux/boot
#   cp ~/seatspot/termux-boot.sh ~/.termux/boot/seatspot.sh
#   chmod +x ~/.termux/boot/seatspot.sh
#
# The engine listens on 127.0.0.1:4040, which is the address the SeatSpot app on
# this phone looks for, so no tunnel or public URL is involved.

termux-wake-lock
cd "$HOME/seatspot" || exit 1

# The engine serves the whole app at http://localhost:4040, so no tunnel, no
# cloud and no laptop are involved. Open that address on this phone.

while true; do
  node engine.mjs >> "$HOME/seatspot/engine.log" 2>&1
  sleep 5
done
