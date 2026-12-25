// Aircraft positions: one snapshot of the whole area for every client. The feed is asked
// only when somebody wants aircraft and at most once per interval, however many ask.
//
// Feed format: readsb / ADSBexchange v2 JSON ({ now, ac | aircraft: [...] }).

const MAX_BYTES = 20 * 1024 * 1024
const WAIT_MS = 2000 // for a slow feed, while the last aircraft are still good

const finite = (x) => typeof x === 'number' && Number.isFinite(x)

/** One aircraft as the clients get it, or undefined when it can't be used: on the ground,
 *  no height, position, track or speed. `now` = the feed's clock, unix seconds. */
export function normalize(ac, now) {
  // The geometric height: the pressure height is off by hundreds of metres in a deep low.
  const ft = finite(ac?.alt_geom) ? ac.alt_geom : ac?.alt_baro
  if (!ac || ac.alt_baro === 'ground' || !finite(ft)) return undefined
  if (typeof ac.hex !== 'string' || !finite(ac.lat) || !finite(ac.lon) || !finite(ac.track) || !finite(ac.gs)) return undefined
  if (Math.abs(ac.lat) > 90 || Math.abs(ac.lon) > 180) return undefined
  return {
    hex: ac.hex.slice(0, 8),
    call: typeof ac.flight === 'string' ? ac.flight.trim().slice(0, 8) : '',
    lat: Math.round(ac.lat * 1e4) / 1e4,
    lon: Math.round(ac.lon * 1e4) / 1e4,
    track: Math.round(ac.track * 10) / 10,
    speedKmh: Math.round(ac.gs * 1.852),
    heightM: Math.round(ft * 0.3048),
    time: Math.round((now - (finite(ac.seen_pos) ? Math.max(0, ac.seen_pos) : 0)) * 10) / 10,
  }
}

/** The body as text, up to MAX_BYTES. */
async function readBody(res) {
  const chunks = []
  let size = 0
  for await (const c of res.body ?? []) {
    size += c.length
    if (size > MAX_BYTES) throw new Error('answer too long')
    chunks.push(c)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export class PlaneFeed {
  /** @param o { url: template with {lat} {lon} {radius}, areas: [{lat, lon, radius (NM)}],
   *             pollMs, staleMs, timeoutMs, headers, log } */
  constructor(o) {
    this.o = o
    this.planes = []
    this.polls = 0 // requests to the feed
    this.offset = 0 // the feed's clock − ours, s
    this.goodAt = -Infinity // the snapshot's age and the intervals: monotonic ms
    this.triedAt = -Infinity
    this.pausedUntil = -Infinity
    this.polling = undefined
  }

  /** The feed's time now, unix seconds: positions are on this clock. */
  get time() {
    return Date.now() / 1000 + this.offset
  }

  /** The snapshot, refreshed when it is due; undefined when there is none recent enough. */
  async snapshot() {
    const now = performance.now()
    if (!this.polling && now - this.triedAt >= this.o.pollMs && now >= this.pausedUntil) {
      this.triedAt = now
      this.polling = this.poll().finally(() => (this.polling = undefined))
    }
    if (this.polling && now - this.goodAt <= this.o.staleMs) {
      let timer
      await Promise.race([this.polling, new Promise((r) => (timer = setTimeout(r, WAIT_MS)))])
      clearTimeout(timer)
    } else await this.polling
    return performance.now() - this.goodAt <= this.o.staleMs ? this.planes : undefined
  }

  async poll() {
    try {
      const byHex = new Map()
      let offset = this.offset
      let seen = 0
      for (const { list, now } of await Promise.all(this.o.areas.map((a) => this.fetchArea(a)))) {
        seen += list.length
        offset = now - Date.now() / 1000
        for (const raw of list) {
          const p = normalize(raw, now)
          const old = p && byHex.get(p.hex)
          if (p && (!old || old.time < p.time)) byHex.set(p.hex, p)
        }
      }
      // A feed that has just restarted: that isn't an empty sky either.
      if (seen === 0) throw new Error('no aircraft at all')
      // All areas or nothing: half a snapshot would look like an empty sky.
      this.planes = [...byHex.values()]
      this.offset = offset
      this.goodAt = performance.now()
    } catch (e) {
      this.o.log('feed failed:', e.message)
    }
  }

  async fetchArea({ lat, lon, radius }) {
    this.polls++
    const url = this.o.url.replace('{lat}', lat).replace('{lon}', lon).replace('{radius}', radius)
    const res = await fetch(url, { headers: this.o.headers, signal: AbortSignal.timeout(this.o.timeoutMs) })
    if (!res.ok) {
      await res.body?.cancel()
      if (res.status === 429) {
        const s = Number(res.headers.get('retry-after'))
        this.pausedUntil = performance.now() + (s > 0 ? Math.min(s, 86_400) : 300) * 1000
      }
      throw new Error(`HTTP ${res.status}`)
    }
    const json = JSON.parse(await readBody(res))
    const list = json?.ac ?? json?.aircraft
    if (!Array.isArray(list) || !finite(json.now)) throw new Error('unknown format')
    return { list, now: json.now > 1e11 ? json.now / 1000 : json.now } // ms (adsb.lol) or s (readsb)
  }
}

/** bbox=west,south,east,north in degrees; undefined when it is no such thing or too big. */
export function parseBbox(s, maxLon = 40, maxLat = 20) {
  const v = numbers(s, 4)
  if (!v) return undefined
  const [west, south, east, north] = v
  if (west < -180 || east > 180 || south < -90 || north > 90) return undefined
  if (west >= east || south >= north || east - west > maxLon || north - south > maxLat) return undefined
  return { west, south, east, north }
}

/** "50,15,250" → numbers, exactly n of them. */
export function numbers(s, n) {
  const parts = typeof s === 'string' ? s.split(',') : []
  if (parts.length !== n || !parts.every((p) => /^\s*-?\d{1,6}(\.\d{1,12})?\s*$/.test(p))) return undefined
  return parts.map(Number)
}

/** Whether the box touches one of the areas' circles (by their bounding boxes). */
export function covered(b, areas) {
  return areas.some(({ lat, lon, radius }) => {
    const dLat = radius / 60
    const dLon = dLat / Math.max(0.1, Math.cos((lat * Math.PI) / 180))
    return b.south <= lat + dLat && b.north >= lat - dLat && b.west <= lon + dLon && b.east >= lon - dLon
  })
}
