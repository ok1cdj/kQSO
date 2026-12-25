// Aircraft scatter on the VKV QSO map: for the path to the tapped locator it fetches the
// terrain profile and the aircraft from the kQSO service (relay/air), predicts which of
// them can reflect the signal (core/airscatter.ts) and draws them. Network only while the
// map is open and visible, a locator is tapped and the setting is on. Without the service
// the map works as before.

import { RADIO_EARTH_KM, SCATTER_LIMITS, compareScatter, gcDistance, gcMidpoint, gridCenter, pathPoints, predictScatter, scatterPath } from '../core/index'
import type { Aircraft, AircraftScatter, GeoPoint, PathPoint, ScatterPath, TerrainProfile } from '../core/index'

/** Setting: aircraft on the VKV map ('1' = on; default OFF — off means no network). */
export const AIR_SETTING = 'mapAir'
/** Setting: own antenna above the ground, m. */
export const AIR_ANTENNA_SETTING = 'antennaHeight'
/** Used for the other station, and for the own one until it is set. */
export const DEFAULT_ANTENNA_M = 10

const POLL_MS = 60_000 // as the service polls its feed
const MAX_KM = 1000 // the service's longest path
const STEP_KM = 0.5
/** Obstacles nearer than this count as this far. A locator is only good to 2–3 km, so the
 *  houses and trees by its centre aren't those by the station. */
const NEAR_FIELD_KM = 2
const TIMEOUT_MS = 15_000

/** Setting: ON4KST stations nearer than this get no aircraft, km. */
export const AIR_MIN_KM_SETTING = 'airMinKm'
/** Nearer it usually works without an aircraft (2 m); less for higher bands or a poor site. */
export const DEFAULT_AIR_MIN_KM = 400
/** Farther no aircraft is high enough. */
export const AIR_MAX_KM = 900

/** The saved nearest distance, whole km; anything unusable = the default. */
export function airMinKm(saved: string | null): number {
  const s = (saved ?? '').trim()
  return /^\d+$/.test(s) && Number(s) < AIR_MAX_KM ? Number(s) : DEFAULT_AIR_MIN_KM
}

/** The service's address: VITE_AIR_URL in the build; in dev the local container
 *  (relay/air, port 3011); '' = no aircraft in this build, and no setting for them. */
export function airUrl(): string {
  return import.meta.env.VITE_AIR_URL || (import.meta.env.DEV ? `http://${location.hostname}:3011` : '')
}

/** The saved antenna height, m; anything unusable = the default. */
export function antennaHeight(saved: string | null): number {
  const n = Number((saved ?? '').trim().replace(',', '.') || NaN)
  return n >= 1 && n <= 1000 ? n : DEFAULT_ANTENNA_M
}

/** The path between two 6-character locators over that ground. */
export function airPath(from: string, to: string, ghz: number, antenna: number, terrain: TerrainProfile): ScatterPath | undefined {
  const a = gridCenter(from)
  const b = gridCenter(to)
  if (!a || !b) return undefined
  return scatterPath({ a, b, antennaA: antenna, antennaB: DEFAULT_ANTENNA_M, ghz, terrain }, { earthKm: RADIO_EARTH_KM, nearFieldKm: NEAR_FIELD_KM })
}

/** AbortSignal.timeout() is missing in WebViews before Chrome 103 (Android 11). The timer
 *  also covers reading the answer; after that the abort does nothing. */
function fetchTimed(url: string): Promise<Response> {
  const ctl = new AbortController()
  setTimeout(() => ctl.abort(), TIMEOUT_MS)
  return fetch(url, { signal: ctl.signal })
}

/** Asks the service. Profiles don't change, so each is fetched once per session. */
export class AirClient {
  private readonly profiles = new Map<string, Promise<TerrainProfile | null>>()

  constructor(
    private readonly url: string,
    private readonly get: (url: string) => Promise<Response> = fetchTimed,
  ) {}

  /** The profile is here (or on its way): profile() won't ask the service. */
  hasProfile(from: string, to: string): boolean {
    return this.profiles.has(`${from} ${to}`)
  }

  /** The ground between two 6-character locators; null = the service has no terrain there.
   *  Throws when it can't be reached (asked again next time). */
  profile(from: string, to: string): Promise<TerrainProfile | null> {
    const key = `${from} ${to}`
    let p = this.profiles.get(key)
    if (!p) {
      p = this.fetchProfile(from, to)
      this.profiles.set(key, p)
      p.catch(() => this.profiles.delete(key))
    }
    return p
  }

  private async fetchProfile(from: string, to: string): Promise<TerrainProfile | null> {
    const res = await this.get(`${this.url}/profile?from=${from}&to=${to}&step=${STEP_KM}`)
    if (res.status === 404 || res.status === 400) return null
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const j = (await res.json()) as Partial<TerrainProfile> | null
    if (!j || !Array.isArray(j.heights) || typeof j.stepKm !== 'number' || typeof j.endHeight !== 'number') throw new Error('unknown answer')
    return { stepKm: j.stepKm, heights: j.heights as number[], endHeight: j.endHeight }
  }

  /** The aircraft within `km` of a point and the time on their clock (unix seconds). */
  async planes(mid: GeoPoint, km: number): Promise<{ time: number; planes: Aircraft[]; areas: AirArea[] | undefined }> {
    const dLat = km / 111
    const dLon = Math.min(19.9, dLat / Math.cos((mid.lat * Math.PI) / 180))
    const box = [Math.max(-180, mid.lon - dLon), Math.max(-90, mid.lat - dLat), Math.min(180, mid.lon + dLon), Math.min(90, mid.lat + dLat)]
    const res = await this.get(`${this.url}/planes?bbox=${box.map((x) => x.toFixed(2)).join(',')}`)
    if (res.status === 400) return { time: 0, planes: [], areas: [] } // nowhere near its area
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const j = (await res.json()) as { time?: unknown; planes?: unknown; areas?: unknown } | null
    if (typeof j?.time !== 'number' || !Array.isArray(j.planes)) throw new Error('unknown answer')
    return { time: j.time, planes: j.planes as Aircraft[], areas: Array.isArray(j.areas) ? (j.areas as AirArea[]) : undefined }
  }
}

/** A circle the service has aircraft from. */
export interface AirArea extends GeoPoint {
  readonly radiusKm: number
}

export interface AirTarget {
  readonly from: string
  readonly to: string
  readonly ghz: number
  /** Own antenna above the ground, m. */
  readonly antenna: number
}

/** Why there is no prediction, or 'ok'. */
export type AirStatus = 'loading' | 'locator' | 'far' | 'terrain' | 'area' | 'off' | 'ok'

export class AirScatterLayer {
  private target: AirTarget | undefined
  private path: ScatterPath | undefined
  private line: readonly PathPoint[] = []
  private noTerrain = false
  private failed = false
  private outside = false // the middle of the path is where the service has no aircraft
  private snapshot: { time: number; at: number; planes: readonly Aircraft[] } | undefined
  private found: readonly AircraftScatter[] = []
  private pollTimer: number | undefined
  private tickTimer: number | undefined
  private running = false

  /** @param tickMs how often the aircraft move on (each time is a redraw) */
  constructor(
    private readonly client: AirClient,
    private readonly tickMs: () => number,
    private readonly onChange: () => void,
  ) {}

  start(): void {
    this.running = true
    document.addEventListener('visibilitychange', this.onVisibility)
  }

  stop(): void {
    this.running = false
    this.target = undefined
    document.removeEventListener('visibilitychange', this.onVisibility)
    this.halt()
  }

  /** The path to predict for; undefined = none (no aircraft, no network). */
  setTarget(t: AirTarget | undefined): void {
    const old = this.target
    if (old && t && old.from === t.from && old.to === t.to && old.ghz === t.ghz && old.antenna === t.antenna) return
    this.target = t
    this.path = undefined
    this.line = []
    this.noTerrain = false
    this.failed = false
    this.outside = false
    this.snapshot = undefined
    this.found = []
    this.halt()
    if (t && this.usable(t) === 'ok') this.run()
  }

  get active(): boolean {
    return this.target !== undefined
  }

  get status(): AirStatus {
    if (!this.target) return 'off'
    const usable = this.usable(this.target)
    if (usable !== 'ok') return usable
    if (this.noTerrain) return 'terrain'
    if (this.outside) return 'area'
    // An old snapshot runs out by itself: the prediction leaves out old positions.
    const fresh = this.snapshot !== undefined && (performance.now() - this.snapshot.at) / 1000 < SCATTER_LIMITS.maxAgeS
    if (this.path && fresh) return 'ok'
    return this.failed ? 'off' : 'loading'
  }

  /** The time of the prediction on the aircraft's clock, unix seconds. */
  get time(): number | undefined {
    const s = this.snapshot
    return s && s.time + (performance.now() - s.at) / 1000
  }

  /** The useful aircraft (potential over 0), best first. */
  get best(): readonly AircraftScatter[] {
    return this.found.filter((x) => x.potential > 0)
  }

  private usable(t: AirTarget): AirStatus {
    const a = gridCenter(t.from)
    const b = gridCenter(t.to)
    // The centre of a 4-character locator is up to 70 km off: no guessing from that.
    if (!a || !b || t.from.length !== 6 || t.to.length !== 6) return 'locator'
    const km = gcDistance(a, b)
    return km < STEP_KM || km > MAX_KM ? 'far' : 'ok'
  }

  private readonly onVisibility = (): void => {
    if (document.hidden) this.halt()
    else if (this.target && this.usable(this.target) === 'ok') this.run()
  }

  private halt(): void {
    window.clearInterval(this.pollTimer)
    window.clearInterval(this.tickTimer)
    this.pollTimer = this.tickTimer = undefined
  }

  private run(): void {
    if (!this.running) return
    this.halt()
    this.pollTimer = window.setInterval(() => void this.poll(), POLL_MS)
    this.tickTimer = window.setInterval(() => {
      if (!this.path || !this.snapshot) return
      this.predict()
      this.onChange()
    }, this.tickMs())
    void this.poll()
  }

  /** The profile (once) and the aircraft, together: one redraw when both are here. */
  private async poll(): Promise<void> {
    const t = this.target
    if (!t) return
    const a = gridCenter(t.from)!
    const b = gridCenter(t.to)!
    try {
      const [terrain, air] = await Promise.all([this.client.profile(t.from, t.to), this.client.planes(gcMidpoint(a, b), gcDistance(a, b) / 2 + 60)])
      if (this.target !== t) return // another locator tapped meanwhile
      this.failed = false
      const mid = gcMidpoint(a, b)
      this.outside = air.areas !== undefined && !air.areas.some((c) => gcDistance(mid, c) <= c.radiusKm)
      if (!this.path) {
        this.path = terrain ? airPath(t.from, t.to, t.ghz, t.antenna, terrain) : undefined
        this.line = this.path ? pathPoints(this.path, Math.max(1, this.path.km / 200)) : []
        this.noTerrain = !this.path
        if (this.noTerrain) this.halt()
      }
      this.snapshot = { time: air.time, at: performance.now(), planes: air.planes }
      this.predict()
    } catch {
      if (this.target !== t) return
      this.failed = true
      this.predict()
    }
    this.onChange()
  }

  private predict(): void {
    const time = this.time
    this.found = this.path && this.snapshot && time !== undefined ? predictScatter(this.path, this.snapshot.planes, time).sort(compareScatter) : []
  }

  /** The path (thick where an aircraft can be seen from both ends) and the aircraft. The
   *  potential shows in the shape, the colour only repeats it. */
  draw(ctx: CanvasRenderingContext2D, px: (lat: number, lon: number) => { x: number; y: number }, c: { fg: string; bg: string; ghost: string; font: string; color: boolean }): void {
    const stroke = (pts: readonly PathPoint[], width: number, color: string): void => {
      ctx.beginPath()
      pts.forEach((p, i) => {
        const { x, y } = px(p.lat, p.lon)
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      })
      ctx.lineWidth = width
      ctx.strokeStyle = color
      ctx.stroke()
    }
    ctx.save()
    ctx.lineJoin = 'round'
    if (this.line.length > 1) {
      const seen = this.line.filter((p) => p.minHeight <= SCATTER_LIMITS.maxHeight)
      stroke(this.line, 5, c.bg)
      stroke(this.line, 1.5, c.fg)
      if (seen.length > 1) {
        stroke(seen, 8, c.bg)
        stroke(seen, 5, c.fg)
      }
    }
    // Worst first, so the useful ones end up on top.
    for (const s of [...this.found].reverse()) {
      const { x, y } = px(s.aircraft.lat, s.aircraft.lon)
      if (s.potential === 0) {
        ctx.fillStyle = c.ghost
        ctx.fillRect(x - 1.5, y - 1.5, 3, 3)
        continue
      }
      const color = c.color ? AIR_COLORS[s.potential] : c.fg
      ctx.save()
      ctx.translate(x, y)
      if (s.potential === 100) {
        // In the path now: a ring around it.
        ctx.beginPath()
        ctx.arc(0, 0, 13, 0, 2 * Math.PI)
        ctx.lineWidth = 5
        ctx.strokeStyle = c.bg
        ctx.stroke()
        ctx.lineWidth = 2.5
        ctx.strokeStyle = color
        ctx.stroke()
      }
      ctx.rotate((s.aircraft.track * Math.PI) / 180)
      ctx.beginPath()
      ctx.moveTo(0, -10)
      ctx.lineTo(7, 8)
      ctx.lineTo(0, 4)
      ctx.lineTo(-7, 8)
      ctx.closePath()
      ctx.lineWidth = 5
      ctx.strokeStyle = c.bg
      ctx.stroke()
      ctx.fillStyle = s.potential === 50 ? c.bg : color // too low = hollow
      ctx.fill()
      ctx.lineWidth = 2
      ctx.strokeStyle = color
      ctx.stroke()
      ctx.restore()
    }
    ctx.font = `bold 12px ${c.font}`
    ctx.textBaseline = 'middle'
    const placed: { x0: number; x1: number; y: number }[] = []
    for (const s of this.best.slice(0, 8)) {
      if (!s.aircraft.call) continue
      const { x, y } = px(s.aircraft.lat, s.aircraft.lon)
      const box = { x0: x + 16, x1: x + 16 + ctx.measureText(s.aircraft.call).width, y }
      // Best first; one that would cover another is only in the list.
      if (placed.some((b) => box.x0 < b.x1 && box.x1 > b.x0 && Math.abs(y - b.y) < 14)) continue
      placed.push(box)
      ctx.lineWidth = 3
      ctx.strokeStyle = c.bg
      ctx.strokeText(s.aircraft.call, x + 16, y)
      ctx.fillStyle = c.fg
      ctx.fillText(s.aircraft.call, x + 16, y)
    }
    ctx.restore()
  }
}

/** Colour screens; readable on both a white and a black map. */
const AIR_COLORS: Readonly<Record<100 | 75 | 50, string>> = { 100: '#d6248f', 75: '#e5352b', 50: '#d98200' }

/** Whole minutes until it is in the path; undefined = now, or never. */
export function minutesTo(w: { readonly start: number } | undefined): number | undefined {
  return w && w.start >= 0.5 ? Math.round(w.start) : undefined
}

/** Whole minutes it stays there, at least 1. */
export function minutesFor(w: { readonly stay: number }): number {
  return Math.max(1, Math.round(w.stay))
}
