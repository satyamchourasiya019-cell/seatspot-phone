/**
 * SeatSpot's own IRCTC chart-vacancy engine.
 *
 * This module reads the official IRCTC reservation chart directly:
 *
 *   1. GET  {base}/eticketing/protected/mapps1/trnscheduleenquiry/{trainNo}
 *      -> route stations in order (stationCode, stationName, stnSerialNumber)
 *
 *   2. POST {base}/online-charts/api/trainComposition
 *      body { trainNo, jDate, boardingStation }
 *      -> coach composition (cdd), chart one/two dates, remote charting station
 *
 *   3. POST {base}/online-charts/api/vacantBerth   (one call per class)
 *      body { trainNo, boardingStation, remoteStation, trainSourceStation,
 *             jDate, cls, chartType }
 *      -> vbd: [{ coachName, berthCode, berthNumber, from, to }]
 *         i.e. every berth that is free between the two stations IRCTC lists.
 *
 * Nothing here is pre-calculated by anybody else: the berth windows below are
 * IRCTC's own chart rows, and SeatSpot maps them onto the route and decides
 * which berths are free for a journey segment. Berths or classes that IRCTC
 * does not answer for are reported as unknown, never as vacant.
 */

const IRCTC_BASE = 'https://www.irctc.co.in'
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const SCHEDULE_TTL_MS = 24 * 60 * 60 * 1000
/** A chart this fresh is answered without touching IRCTC at all. */
const CHART_TTL_MS = 60_000
/** A chart this fresh is answered immediately and refreshed in the background. */
const CHART_STALE_MS = 15 * 60 * 1000

const scheduleCache = new Map()
const chartCache = new Map()
/** One IRCTC read per train/date/boarding, however many callers ask at once. */
const inflight = new Map()

export class ChartEngineError extends Error {
  constructor(message, code = 'CHART_ENGINE_ERROR', status = 502, detail = '') {
    super(message)
    this.name = 'ChartEngineError'
    this.code = code
    this.status = status
    this.detail = detail
  }
}

function headers(extra = {}) {
  return {
    'user-agent': USER_AGENT,
    accept: 'application/json, text/plain, */*',
    'accept-language': 'en-IN,en;q=0.9',
    origin: IRCTC_BASE,
    referer: `${IRCTC_BASE}/online-charts/`,
    greq: String(Date.now()),
    bmirak: 'webbm',
    ...extra,
  }
}

/**
 * Fetch with short attempts and a few retries: IRCTC sometimes accepts a chart
 * request and then never answers (one edge node hangs), so landing on a working
 * node is faster than one long wait.
 */
async function requestJson(url, init = {}, { attempts = 6, timeoutMs = 6000 } = {}) {
  let lastError = null

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(url, { ...init, headers: headers(init.headers || {}), signal: controller.signal })
      const text = await response.text()

      if (!response.ok) {
        if (response.status === 403 || response.status === 401) {
          throw new ChartEngineError(
            'IRCTC refused the chart request from this server. It only answers requests from ordinary (non-cloud) networks.',
            'CHART_SOURCE_BLOCKED',
            503,
            `HTTP ${response.status}`,
          )
        }
        if (response.status >= 500 && attempt < attempts) {
          lastError = new ChartEngineError(`IRCTC answered ${response.status}.`, 'CHART_SOURCE_ERROR', 503)
          continue
        }
        throw new ChartEngineError(
          `IRCTC answered ${response.status} for the chart request.`,
          'CHART_SOURCE_ERROR',
          503,
          `HTTP ${response.status}`,
        )
      }

      try {
        return JSON.parse(text)
      } catch {
        throw new ChartEngineError(
          'IRCTC sent a page instead of chart data (the network may be blocked or challenged).',
          'CHART_SOURCE_BLOCKED',
          503,
        )
      }
    } catch (error) {
      if (error instanceof ChartEngineError) {
        if (error.code !== 'CHART_SOURCE_ERROR') throw error
        lastError = error
        continue
      }
      // Keep the real cause (ENOTFOUND, ECONNRESET, certificate, …) in the log:
      // "could not be reached" alone cannot tell a DNS problem from a blocked
      // network, and the phone log is the only place that evidence exists.
      const cause = error?.cause
      const causeText =
        [cause?.code, cause?.message].filter(Boolean).join(': ') ||
        String(error?.message || error?.name || 'unknown network error')
      lastError =
        error?.name === 'AbortError'
          ? new ChartEngineError(
              'IRCTC did not answer the chart request in time.',
              'CHART_SOURCE_TIMEOUT',
              504,
              causeText,
            )
          : new ChartEngineError(
              'IRCTC could not be reached for the chart request.',
              'CHART_SOURCE_UNREACHABLE',
              503,
              causeText,
            )
      if (attempt === attempts) throw lastError
    } finally {
      clearTimeout(timer)
    }
  }

  throw lastError ?? new ChartEngineError('The chart request failed.', 'CHART_SOURCE_ERROR', 502)
}

function titleCase(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
    .trim()
}

export async function fetchSchedule(trainNumber) {
  const key = String(trainNumber)
  const cached = scheduleCache.get(key)
  if (cached && Date.now() - cached.at < SCHEDULE_TTL_MS) return cached.value

  const raw = await requestJson(
    `${IRCTC_BASE}/eticketing/protected/mapps1/trnscheduleenquiry/${encodeURIComponent(key)}`,
  )

  const list = Array.isArray(raw?.stationList) ? raw.stationList : []
  if (list.length === 0) {
    throw new ChartEngineError(
      `IRCTC sent no timetable for train ${key}.`,
      'CHART_TRAIN_NOT_FOUND',
      404,
    )
  }

  const stations = [...list]
    .sort((a, b) => Number(a.stnSerialNumber || 0) - Number(b.stnSerialNumber || 0))
    .map((station, index) => ({
      code: String(station.stationCode || '').toUpperCase(),
      name: titleCase(station.stationName),
      index,
      arrivalTime: station.arrivalTime || '--',
      departureTime: station.departureTime || '--',
      dayCount: Number(station.dayCount) || 1,
    }))

  const value = {
    trainNumber: String(raw.trainNumber || key),
    trainName: titleCase(raw.trainName || ''),
    origin: stations[0]?.code ?? '',
    destination: stations[stations.length - 1]?.code ?? '',
    stations,
  }
  scheduleCache.set(key, { at: Date.now(), value })
  return value
}

async function fetchComposition({ trainNumber, jDate, boardingStation }) {
  const raw = await requestJson(`${IRCTC_BASE}/online-charts/api/trainComposition`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ trainNo: trainNumber, jDate, boardingStation }),
  })

  const valid = raw && typeof raw === 'object' && (Array.isArray(raw.cdd) || raw.chartOneDate !== undefined || raw.error !== undefined)
  if (!valid) {
    throw new ChartEngineError('IRCTC sent an unexpected chart response.', 'CHART_SOURCE_ERROR', 502)
  }
  return raw
}

async function fetchVacantBerths({ trainNumber, boardingStation, remoteStation, trainSourceStation, jDate, classCode, chartType }) {
  const raw = await requestJson(`${IRCTC_BASE}/online-charts/api/vacantBerth`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      trainNo: trainNumber,
      boardingStation,
      remoteStation,
      trainSourceStation,
      jDate,
      cls: classCode,
      chartType,
    }),
  })

  if (!raw || typeof raw !== 'object') {
    throw new ChartEngineError('IRCTC sent an unexpected berth response.', 'CHART_SOURCE_ERROR', 502)
  }
  if (raw.error) {
    throw new ChartEngineError(`IRCTC refused the berth list: ${raw.error}`, 'CHART_BERTH_UNAVAILABLE', 503)
  }
  return Array.isArray(raw.vbd) ? raw.vbd : []
}

function chartVersionOf(raw) {
  if (raw.chartTwoDate) return 2
  if (raw.chartOneDate) return 1
  return 0
}

function toIsoTimestamp(value) {
  if (!value) return null
  const text = String(value).trim()
  const parsed = new Date(text.includes('T') ? text : text.replace(' ', 'T'))
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

/**
 * Reads the official chart and returns the route, coach composition and every
 * berth window IRCTC lists for this boarding station.
 */
async function readChart({ trainNumber, journeyDate, boardingStation }) {
  const train = String(trainNumber)
  const boarding = String(boardingStation || '').toUpperCase()
  const jDate = String(journeyDate || '')

  if (!/^\d{4,5}$/.test(train)) throw new ChartEngineError('Enter a valid train number.', 'INVALID_TRAIN', 400)
  if (!/^[A-Z]{2,6}$/.test(boarding)) throw new ChartEngineError('A boarding station code is needed.', 'INVALID_BOARDING', 400)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(jDate)) throw new ChartEngineError('A journey date (YYYY-MM-DD) is needed.', 'INVALID_DATE', 400)

  const cacheKey = `${train}:${jDate}:${boarding}`

  const [schedule, composition] = await Promise.all([
    fetchSchedule(train),
    fetchComposition({ trainNumber: train, jDate, boardingStation: boarding }),
  ])

  const chartVersion = chartVersionOf(composition)
  const chartPrepared = chartVersion > 0

  const coaches = (Array.isArray(composition.cdd) ? composition.cdd : [])
    .map((coach) => ({
      coach: String(coach.coachName || '').toUpperCase(),
      travelClass: String(coach.classCode || '').toUpperCase(),
      position: Number(coach.positionFromEngine) || 0,
      vacantBerths: Number(coach.vacantBerths) || 0,
    }))
    .filter((coach) => coach.coach)
    .sort((a, b) => a.position - b.position)

  const classes = []
  for (const coach of coaches) {
    if (coach.travelClass && !classes.includes(coach.travelClass)) classes.push(coach.travelClass)
  }

  const berths = []
  const unknownClasses = []

  if (chartPrepared) {
    const remoteStation = String(composition.remote || boarding).toUpperCase()
    const trainSourceStation = String(composition.from || boarding).toUpperCase()
    const queue = [...classes]

    const loadClass = async (classCode) => {
      try {
        const rows = await fetchVacantBerths({
          trainNumber: train,
          boardingStation: boarding,
          remoteStation,
          trainSourceStation,
          jDate,
          classCode,
          chartType: chartVersion,
        })
        for (const row of rows) {
          const coach = String(row.coachName || '').toUpperCase()
          const number = row.berthNumber ?? row.berthNo
          if (!coach || number === undefined || number === null) continue
          berths.push({
            coach,
            berthNumber: String(number),
            // IRCTC returns its own berth code (L, M, U, R, S …). It is stored
            // verbatim so nothing is guessed about the berth layout.
            berthType: String(row.berthCode || '').trim().toUpperCase(),
            from: String(row.from || '').toUpperCase(),
            to: String(row.to || '').toUpperCase(),
          })
        }
      } catch (error) {
        // A class IRCTC did not answer for stays unknown; it is never reported
        // as vacant.
        unknownClasses.push(classCode)
        console.error('[SeatSpot] berth class unavailable:', classCode, error?.code || error?.message)
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(3, queue.length) }, async () => {
        while (queue.length > 0) {
          const next = queue.shift()
          if (next) await loadClass(next)
        }
      }),
    )
  }

  // Every class failed to answer, so IRCTC never sent a berth list for this
  // chart. Reporting "0 vacant berths" here would be a claim we cannot support.
  if (berths.length === 0 && classes.length > 0 && unknownClasses.length >= classes.length) {
    throw new ChartEngineError(
      'IRCTC has the chart but did not send its berth list this time. Try again in a moment.',
      'CHART_BERTH_UNAVAILABLE',
      503,
    )
  }

  const summaryByClass = {}
  for (const coach of coaches) {
    const key = coach.travelClass
    if (!key) continue
    summaryByClass[key] = (summaryByClass[key] || 0) + coach.vacantBerths
  }

  const value = {
    provider: 'irctc',
    trainNumber: train,
    trainName: titleCase(composition.trainName || schedule.trainName),
    boardingStation: boarding,
    sourceStation: String(composition.from || schedule.origin).toUpperCase(),
    destinationStation: String(composition.to || schedule.destination).toUpperCase(),
    chartingStation: composition.remote ? String(composition.remote).toUpperCase() : null,
    chartPrepared,
    chartVersion,
    firstChartTime: toIsoTimestamp(composition.chartOneDate),
    updatedChartTime: toIsoTimestamp(composition.chartTwoDate),
    totalVacantBerths: berths.length,
    summaryByClass,
    classes,
    unknownClasses,
    coaches,
    berths,
    stations: schedule.stations,
    fetchedAt: new Date().toISOString(),
    analysedAt: new Date().toISOString(),
  }

  if (chartCache.size > 120) chartCache.clear()
  chartCache.set(cacheKey, { at: Date.now(), value })
  return value
}

/**
 * Self-check: can THIS device reach IRCTC at all?
 *
 * Two independent probes, both with only two short attempts so the answer comes
 * in seconds and never hides behind the normal six-try retry loop:
 *   1. the timetable service
 *   2. the chart service (a real composition request for today)
 * A failure is returned, not thrown: the app shows which part failed and why.
 */
function irctcDateIso(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

async function probeStep(run) {
  const started = Date.now()
  try {
    const result = await run()
    const value = typeof result === 'string' ? { message: result } : result
    return { ok: true, ms: Date.now() - started, ...value }
  } catch (error) {
    return {
      ok: false,
      ms: Date.now() - started,
      message: error?.message || 'IRCTC did not answer.',
      code: error?.code || 'CHART_SOURCE_UNREACHABLE',
      detail: error?.detail || '',
    }
  }
}

export async function checkIrctc({ trainNumber = '12615', boardingStation = 'MAS' } = {}) {
  const started = Date.now()
  const train = String(trainNumber)
  const boarding = String(boardingStation).toUpperCase()

  const timetable = await probeStep(async () => {
    const raw = await requestJson(
      `${IRCTC_BASE}/eticketing/protected/mapps1/trnscheduleenquiry/${encodeURIComponent(train)}`,
      {},
      { attempts: 2, timeoutMs: 7000 },
    )
    const stops = Array.isArray(raw?.stationList) ? raw.stationList.length : 0
    if (stops === 0) {
      throw new ChartEngineError(
        `IRCTC answered, but sent no timetable for train ${train}.`,
        'CHART_TRAIN_NOT_FOUND',
        404,
      )
    }
    return { message: `IRCTC sent the timetable (${stops} stops for train ${train}).` }
  })

  const chart = await probeStep(async () => {
    const raw = await requestJson(
      `${IRCTC_BASE}/online-charts/api/trainComposition`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ trainNo: train, jDate: irctcDateIso(new Date()), boardingStation: boarding }),
      },
      { attempts: 2, timeoutMs: 7000 },
    )
    if (!raw || typeof raw !== 'object') {
      throw new ChartEngineError('IRCTC sent an empty chart response.', 'CHART_SOURCE_ERROR', 502)
    }
    if (raw.error) {
      return { ok: true, chartPrepared: false, message: `IRCTC chart system answered: ${raw.error}.` }
    }
    const chartPrepared = chartVersionOf(raw) > 0
    return {
      ok: true,
      chartPrepared,
      message: chartPrepared
        ? 'IRCTC chart system answered and a chart exists for this train.'
        : 'IRCTC chart system answered. No chart is prepared for this train yet.',
    }
  })

  return {
    at: new Date().toISOString(),
    ms: Date.now() - started,
    trainNumber: train,
    irctcReachable: timetable.ok && chart.ok,
    timetable,
    chart,
  }
}

/**
 * Chart entry point.
 *
 *  - fresh cache      → answered instantly, IRCTC is not called
 *  - recent cache     → answered instantly, a background read keeps it current
 *  - otherwise        → read once; concurrent identical requests share that read
 *  - `refresh=1`      → always revalidates, so the user can force the newest chart
 */
export async function analyseChart({ trainNumber, journeyDate, boardingStation, refresh = false }) {
  const train = String(trainNumber)
  const boarding = String(boardingStation || '').toUpperCase()
  const jDate = String(journeyDate || '')
  const cacheKey = `${train}:${jDate}:${boarding}`
  const cached = chartCache.get(cacheKey)
  const age = cached ? Date.now() - cached.at : Infinity

  if (!refresh && cached && age < CHART_TTL_MS) return cached.value

  if (!refresh && cached && age < CHART_STALE_MS) {
    void refreshInBackground({ trainNumber: train, journeyDate: jDate, boardingStation: boarding })
    return cached.value
  }

  return requestChart({ trainNumber: train, journeyDate: jDate, boardingStation: boarding })
}

/** Shares one in-flight IRCTC read between all callers for the same chart. */
function requestChart(input) {
  const key = `${input.trainNumber}:${input.journeyDate}:${input.boardingStation}`
  const pending = inflight.get(key)
  if (pending) return pending

  const request = readChart(input).finally(() => inflight.delete(key))
  inflight.set(key, request)
  return request
}

function refreshInBackground(input) {
  const key = `${input.trainNumber}:${input.journeyDate}:${input.boardingStation}`
  if (inflight.has(key)) return

  const request = readChart(input)
    .catch((error) => {
      console.error('[SeatSpot] background chart refresh failed:', error?.code || error?.message)
    })
    .finally(() => inflight.delete(key))
  inflight.set(key, request)
}
