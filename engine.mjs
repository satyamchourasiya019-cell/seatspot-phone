/**
 * SeatSpot chart engine — standalone, no dependencies.
 *
 * Two jobs:
 *   1. Reads the official IRCTC reservation chart (worker/irctcChart.js) and
 *      answers GET /api/chart/analysis.
 *   2. Serves the SeatSpot app itself at http://localhost:4040, so the phone can
 *      open the app from this engine (same origin) instead of the HTTPS site.
 *      That is what makes charts work while the laptop is off: no cloud hop, no
 *      tunnel, and no HTTPS page trying to reach plain http://127.0.0.1 — which
 *      Chrome blocks on phones.
 *
 * IRCTC refuses datacenter IPs (Cloudflare 520, AWS/Vercel 403), so this has to
 * run on a normal home/mobile connection. Because it needs nothing but Node, it
 * runs anywhere that stays switched on: an Android phone with Termux, a
 * Raspberry Pi, a spare mini PC.
 *
 *   node engine.mjs            # listens on 0.0.0.0:4040, app at http://localhost:4040
 *   PORT=5050 node engine.mjs  # another port
 *   HOST=127.0.0.1 node engine.mjs  # this device only (what the phone setup uses)
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ChartEngineError, analyseChart, checkIrctc, fetchSchedule } from './irctcChart.js'

const PORT = Number(process.env.PORT) || 4040
const HOST = process.env.HOST || '0.0.0.0'
const STARTED_AT = new Date().toISOString()
const HERE = dirname(fileURLToPath(import.meta.url))
const APP_FILE = join(HERE, 'seatspot.html')
const CLOUD = (process.env.SEATSPOT_CLOUD || 'https://seatspot.seatspot.workers.dev').replace(/\/+$/, '')

// Chrome blocks a plain-http request from an HTTPS page unless the server opts
// in to Private Network Access, and this engine is the loopback target of the
// deployed app. Both headers are cheap and make that path work too.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Private-Network': 'true',
  'Access-Control-Max-Age': '600',
}

function send(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...CORS,
  })
  res.end(JSON.stringify(body))
}

function fail(res, status, code, message) {
  send(res, status, { error: { code, message } })
}

function readAppFile() {
  try {
    return readFileSync(APP_FILE, 'utf8')
  } catch {
    return null
  }
}

const buildOf = (html) => html?.match(/name="seatspot-build" content="([^"]+)"/)?.[1] ?? null

/** Latest shell build published by the deployed site, or null when offline. */
async function remoteBuild() {
  try {
    const response = await fetch(`${CLOUD}/engine/version.txt`, {
      signal: AbortSignal.timeout(8_000),
    })
    if (!response.ok) return null
    return (await response.text()).trim() || null
  } catch {
    return null
  }
}

async function downloadApp() {
  try {
    const response = await fetch(`${CLOUD}/engine/seatspot`, {
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) return null
    const html = await response.text()
    if (!html.includes('id="root"')) return null
    writeFileSync(APP_FILE, html)
    console.log(`[engine] app saved to ${APP_FILE} (build ${buildOf(html) ?? 'unknown'})`)
    return html
  } catch (error) {
    console.warn(`[engine] could not fetch the app shell: ${error?.message || error}`)
    return null
  }
}

/**
 * The app shell is a single self-contained HTML file, kept next to this script
 * so the phone only ever needs engine.mjs + irctcChart.js. On every start it is
 * compared with the published build and refreshed when the site has a newer one,
 * so a fix deployed today appears after a simple restart.
 */
async function ensureApp() {
  const local = readAppFile()
  const remote = await remoteBuild()

  if (!local) return (await downloadApp()) ?? null
  if (!remote || remote === buildOf(local)) return local

  console.log(`[engine] newer app available (${buildOf(local) ?? 'unknown'} → ${remote}), updating…`)
  return (await downloadApp()) ?? local
}

const appHtml = await ensureApp()

const NO_APP_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SeatSpot engine</title>
<style>body{font-family:system-ui,sans-serif;margin:0;padding:32px 20px;color:#0b1120;line-height:1.6}
code{background:#f1f5f9;padding:2px 6px;border-radius:6px}</style></head>
<body><h1>SeatSpot engine is running</h1>
<p>The chart engine is up, but its app shell could not be saved.</p>
<p>Connect this device to the internet once and restart it:</p>
<p><code>node engine.mjs</code></p>
<p>It downloads the app from ${CLOUD} and then serves it here.</p>
</body></html>`

/** Is the internet itself up? Used with checkIrctc() so a failure can be told apart. */
async function probeInternet() {
  const started = Date.now()
  const endpoints = ['https://www.google.com/generate_204', `${CLOUD}/engine/version.txt`]
  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(7_000) })
      if (response.ok || response.status === 204) {
        return {
          ok: true,
          ms: Date.now() - started,
          message: 'This device can reach the internet.',
        }
      }
    } catch {
      // Try the next endpoint before deciding there is no internet.
    }
  }
  return {
    ok: false,
    ms: Date.now() - started,
    message: 'This device could not reach the internet.',
    detail: 'No endpoint answered.',
  }
}

/** Anything the engine does not answer itself goes to the deployed Worker. */
async function proxyToCloud(req, res, url) {
  try {
    const upstream = await fetch(`${CLOUD}${url.pathname}${url.search}`, {
      method: req.method,
      headers: req.headers['content-type'] ? { 'Content-Type': req.headers['content-type'] } : {},
      signal: AbortSignal.timeout(30_000),
    })
    const body = Buffer.from(await upstream.arrayBuffer())
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS,
    })
    res.end(body)
  } catch (error) {
    console.warn(`[engine] proxy failed for ${url.pathname}: ${error?.message || error}`)
    fail(res, 502, 'CLOUD_UNREACHABLE', 'The online part of SeatSpot could not be reached.')
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${PORT}`)

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS)
    res.end()
    return
  }

  if (url.pathname === '/api/health') {
    return send(res, 200, { status: 'ok', engine: 'irctc-chart', app: Boolean(appHtml), startedAt: STARTED_AT })
  }

  // Self-check for the app: internet, IRCTC timetable and IRCTC chart system,
  // each with its own yes/no and reason. Nothing is cached, so it reports the
  // network as it is right now.
  if (url.pathname === '/api/diagnose') {
    const [check, internet] = await Promise.all([checkIrctc(), probeInternet()])
    console.log(
      `[engine] diagnose: internet=${internet.ok} timetable=${check.timetable.ok} chart=${check.chart.ok} (${check.ms}ms)`,
    )
    return send(res, 200, {
      mode: 'irctc',
      check: { ...check, internet, ok: internet.ok && check.timetable.ok && check.chart.ok },
    })
  }

  // The timetable has to come from IRCTC, not from the public page the Worker
  // falls back to: that page leaves some station codes empty (CSMT, for one),
  // and a chart cannot be read for a station without its code.
  if (url.pathname === '/api/railway/route') {
    const trainNumber = String(url.searchParams.get('trainNumber') ?? '').trim()
    if (!/^\d{4,5}$/.test(trainNumber)) {
      return fail(res, 400, 'INVALID_TRAIN', 'Please enter a valid train number.')
    }
    try {
      const schedule = await fetchSchedule(trainNumber)
      return send(res, 200, {
        mode: 'irctc',
        route: { trainName: schedule.trainName, stations: schedule.stations },
      })
    } catch (error) {
      console.warn(`[engine] IRCTC timetable failed for ${trainNumber}: ${error?.message || error}`)
      return proxyToCloud(req, res, url)
    }
  }

  if (url.pathname.startsWith('/api/') && url.pathname !== '/api/chart/analysis') {
    return proxyToCloud(req, res, url)
  }

  if (url.pathname !== '/api/chart/analysis') {
    // The app itself: any non-API GET returns the single-file shell.
    if (req.method !== 'GET') {
      return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET.')
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(appHtml ?? NO_APP_PAGE)
    return
  }

  if (req.method !== 'GET') {
    return fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use GET.')
  }

  const trainNumber = String(url.searchParams.get('trainNumber') ?? '').trim()
  const boardingStation = String(url.searchParams.get('boardingStation') ?? '').trim().toUpperCase()
  const journeyDate = String(url.searchParams.get('journeyDate') ?? '').trim()
  const refresh = url.searchParams.get('refresh') === '1'

  if (!/^\d{4,5}$/.test(trainNumber)) {
    return fail(res, 400, 'INVALID_TRAIN', 'Please enter a valid train number.')
  }
  if (!/^[A-Z]{2,6}$/.test(boardingStation)) {
    return fail(res, 400, 'INVALID_BOARDING_STATION', 'A boarding station code is needed to read the chart.')
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(journeyDate)) {
    return fail(res, 400, 'INVALID_DATE', 'A journey date (YYYY-MM-DD) is needed.')
  }

  const started = Date.now()
  try {
    const chart = await analyseChart({ trainNumber, boardingStation, journeyDate, refresh })
    console.log(
      `[engine] ${trainNumber} ${boardingStation} ${journeyDate}: ${chart.berths.length} berth windows in ${Date.now() - started}ms`,
    )
    return send(res, 200, { mode: 'irctc-official', chart })
  } catch (error) {
    if (error instanceof ChartEngineError) {
      console.error(`[engine] ${error.code}: ${error.message} ${error.detail || ''}`)
      return fail(res, error.status, error.code, error.message)
    }
    console.error('[engine] unexpected error:', error?.message || error)
    return fail(res, 502, 'CHART_ENGINE_ERROR', 'The official chart could not be read right now.')
  }
})

server.listen(PORT, HOST, () => {
  console.log(`SeatSpot engine ready`)
  console.log(`  App   → http://localhost:${PORT}`)
  console.log(`  Chart → http://localhost:${PORT}/api/chart/analysis?trainNumber=&boardingStation=&journeyDate=`)
  console.log(`  ${existsSync(APP_FILE) ? 'App shell: saved next to this engine.' : 'App shell: fetching on first start needs internet.'}`)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`\n[engine] ${signal} — shutting down`)
    server.close(() => process.exit(0))
  })
}
