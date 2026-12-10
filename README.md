# SeatSpot — phone chart engine

IRCTC chart (berth vacancy) engine for SeatSpot. It runs on your own phone, so IRCTC
never blocks it the way it blocks cloud servers.

The app is one HTML file. Open it in Chrome after setup: **http://localhost:4040**

## What it needs

- Termux from **F-Droid** (the Play Store build is old)
- Node.js — the installer adds it, one time
- Internet only for the IRCTC data. The app page and the engine work offline.

## Install on the phone (no zip needed)

Open Termux and paste one line. This downloads the files from the website:

```bash
curl -fsSL https://seatspot.seatspot.workers.dev/engine/setup-phone.sh | bash
```

Or install straight from this repo (works even if the website is down):

```bash
pkg install -y git
git clone https://github.com/satyamchourasiya019-cell/seatspot-phone.git ~/seatspot-phone
cd ~/seatspot-phone
bash install-local.sh
```

## After install

1. Chrome: `http://localhost:4040` → menu ⋮ → **Add to Home screen**
2. Settings → Apps → Termux → Battery → **Unrestricted**
3. Install **Termux:Boot** from F-Droid and open it once

Then you never touch Termux again:

- engine stops or Android kills it → it comes back in about 3 seconds
- phone restarts → it starts by itself (Termux:Boot)
- new version of the app → downloaded on the next start

Log: `tail -f ~/seatspot/engine.log`
Start it by hand: `~/seatspot/run-engine.sh`

## Files

| File | What it does |
| --- | --- |
| `install-local.sh` | installer for files already on the phone (this repo) |
| `setup-phone.sh` | same installer, but downloads everything from the website |
| `engine.mjs` | chart engine + app server on port 4040 |
| `irctcChart.js` | reads the official IRCTC chart |
| `seatspot.html` | the whole app in one file |
| `run-engine.sh` | keep-alive loop: restart, wake lock, self-update |
| `termux-boot.sh` | older boot hook (kept for reference) |
| `SETUP.txt` | the same steps as a plain text file |
| `version.txt` | app build number |

## Notes

- The engine listens on `127.0.0.1:4040` only. Nothing on your Wi-Fi can reach it.
- Data is the official IRCTC chart. If IRCTC has not prepared the chart yet, the app
  says so. It does not guess.
- IRCTC sometimes answers a chart request with no berth list. The app then shows
  "try again in a moment" instead of a wrong "0 vacant".
- App build in this repo: `8f254d08f0a9`
