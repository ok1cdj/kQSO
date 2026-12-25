// Aircraft for the ON4KST stations: the best one on the path to each of them, for the hint
// in the station lists, their sort and filter and {AP} in the sked request. One for the
// whole app; the chat and the logging screen say which stations they list. The same service
// and setting as the aircraft on the map (ui/airscatter.ts), nothing is asked while no list
// is shown.
//
// The aircraft come once a minute in one request for all the stations. A terrain profile is
// asked for once per locator pair, the nearest stations first, at most PROFILES_PER_MIN a
// minute; a station without one yet has no hint.

import { aircraftNear, bandGhz, compareScatter, gcDistance, gridCenter, moveAircraft, predictScatter, qrvBands, viewStations } from '../core/index'
import type { Aircraft, KstStation, KstView, ScatterPath, StationAir } from '../core/index'
import type { KQSOPlatform } from '../platform/index'
import { AIR_ANTENNA_SETTING, AIR_MAX_KM, AIR_MIN_KM_SETTING, AIR_SETTING, DEFAULT_AIR_MIN_KM, airMinKm, airPath, antennaHeight, minutesFor, minutesTo } from './airscatter'
import type { AirClient } from './airscatter'
import { button, switchOn } from './dom'
import { t } from './i18n'

export const PROFILES_PER_MIN = 20
const TICK_MS = 30_000
const POLL_MS = 60_000
const SETTLE_MS = 300 // the station list comes in many frames
const RETRY_MS = 120_000 // a profile that failed is asked for again after this
const MAX_FAILS = 3 // in a row: the service is down, the rest waits for the next tick
const MAX_AGE_MS = 75_000 // older hints aren't shown (a tick is 30 s, a slow answer 15 s)
const SLICE_MS = 8 // the prediction lets typing and taps in after this long

export class StationAirController {
  private on = false
  private antenna = 0
  private minKm = DEFAULT_AIR_MIN_KM
  private from = ''
  private band = ''
  private wanted: readonly string[] = [] // locators, nearest first
  private wantedKey = ''
  /** Per `from to band antenna`; null = no terrain there. */
  private readonly paths = new Map<string, ScatterPath | null>()
  private readonly retryAt = new Map<string, number>() // failed profiles, performance.now
  private best = new Map<string, StationAir>()
  private bestAt = -Infinity
  private run = 0 // the newest prediction; an older one still going stops
  private snapshot: { time: number; at: number; planes: readonly Aircraft[] } | undefined
  private asked: number[] = [] // when the last profiles were asked for (performance.now)
  private pumping = false
  private polling = false
  private lastPoll = -Infinity
  private tickTimer: number | undefined
  private settleTimer: number | undefined
  private readonly listeners = new Set<() => void>()

  /** @param client undefined = this build has no service */
  constructor(
    private readonly platform: KQSOPlatform,
    private readonly client: AirClient | undefined,
  ) {}

  /** Reads the settings; call when a screen with a station list opens. */
  async open(): Promise<void> {
    if (!this.client) return
    this.antenna = antennaHeight(await this.platform.getSetting(AIR_ANTENNA_SETTING))
    this.minKm = airMinKm(await this.platform.getSetting(AIR_MIN_KM_SETTING))
    this.on = switchOn(await this.platform.getSetting(AIR_SETTING), false)
    if (!this.on) this.close()
    this.emit()
  }

  /** No list is shown any more: nothing is asked and computed. */
  close(): void {
    this.wanted = []
    this.wantedKey = ''
    this.forget()
    this.halt()
  }

  /** Switched on in Settings (and in this build). */
  get enabled(): boolean {
    return this.on
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  /** The listed stations' locators (any order); cheap to call on every render. */
  want(from: string, band: string, locs: readonly string[]): void {
    if (!this.on) return
    const f = from.toUpperCase()
    const key = `${f} ${band} ${[...new Set(locs)].sort().join(' ')}`
    if (key === this.wantedKey) return
    this.wantedKey = key
    if (f !== this.from || band !== this.band) this.forget()
    this.from = f
    this.band = band
    const me = f.length === 6 ? gridCenter(f) : undefined
    const near: { loc: string; km: number }[] = []
    if (me && bandGhz(band) !== undefined) {
      for (const loc of new Set(locs)) {
        const c = loc.length === 6 ? gridCenter(loc) : undefined
        const km = c ? gcDistance(me, c) : 0
        if (km >= this.minKm && km <= AIR_MAX_KM) near.push({ loc, km })
      }
    }
    this.wanted = near.sort((a, b) => a.km - b.km).map((x) => x.loc)
    if (this.wanted.length === 0) return this.halt()
    if (this.tickTimer === undefined) {
      this.tickTimer = window.setInterval(() => void this.tick(), TICK_MS)
      document.addEventListener('visibilitychange', this.onVisibility)
    }
    window.clearTimeout(this.settleTimer)
    this.settleTimer = window.setTimeout(() => void this.tick(), SETTLE_MS)
  }

  /** The best aircraft on the path to a locator; undefined = none, or not known. */
  get(loc: string): StationAir | undefined {
    return this.on && performance.now() - this.bestAt < MAX_AGE_MS ? this.best.get(loc) : undefined
  }

  private forget(): void {
    this.best = new Map()
    this.run++
  }

  /** In the background nothing is computed, and performance.now() may stand still while the
   *  device sleeps: what was known before is no good after that. */
  private readonly onVisibility = (): void => {
    if (document.hidden) {
      this.forget()
      this.snapshot = undefined
      this.lastPoll = -Infinity
      this.emit()
    } else void this.tick()
  }

  private halt(): void {
    window.clearInterval(this.tickTimer)
    window.clearTimeout(this.settleTimer)
    this.tickTimer = this.settleTimer = undefined
    document.removeEventListener('visibilitychange', this.onVisibility)
  }

  private emit(): void {
    for (const cb of [...this.listeners]) cb()
  }

  private async tick(): Promise<void> {
    if (document.hidden || this.wanted.length === 0) return
    // First with the aircraft known already: the service may take a while.
    if (this.snapshot) await this.predict()
    if (await this.poll()) await this.predict()
    await this.pump()
  }

  /** One request for everything within reach of the farthest station; true = new aircraft. */
  private async poll(): Promise<boolean> {
    const me = gridCenter(this.from)
    // A little early is fine: the timer isn't exact, and every other tick must poll.
    if (!me || this.polling || performance.now() - this.lastPoll < POLL_MS - 1000) return false
    this.polling = true
    this.lastPoll = performance.now()
    try {
      const air = await this.client!.planes(me, AIR_MAX_KM)
      if (document.hidden) return false
      this.snapshot = { time: air.time, at: performance.now(), planes: air.planes }
      return true
    } catch {
      // Goes on with the last ones; the prediction leaves out positions over 3 minutes old.
      return false
    } finally {
      this.polling = false
    }
  }

  private key(loc: string): string {
    return `${this.from} ${loc} ${this.band} ${this.antenna}`
  }

  /** The missing profiles, one after another, within the limit per minute. */
  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    let added = false
    let fails = 0
    try {
      for (;;) {
        const now = performance.now()
        const loc = this.wanted.find((l) => !this.paths.has(this.key(l)) && now >= (this.retryAt.get(this.key(l)) ?? -Infinity))
        this.asked = this.asked.filter((t) => now - t < 60_000)
        if (loc === undefined || document.hidden) break
        const { from, band, antenna } = this
        const known = this.client!.hasProfile(from, loc)
        if (!known && this.asked.length >= PROFILES_PER_MIN) break
        if (!known) this.asked.push(now)
        const key = this.key(loc)
        try {
          const terrain = await this.client!.profile(from, loc)
          this.paths.set(key, (terrain && airPath(from, loc, bandGhz(band)!, antenna, terrain)) ?? null)
          this.retryAt.delete(key)
          added = true
          fails = 0
        } catch {
          // One bad profile must not hold up the stations behind it.
          this.retryAt.set(key, performance.now() + RETRY_MS)
          if (++fails >= MAX_FAILS) break
        }
      }
    } finally {
      this.pumping = false
    }
    if (added) await this.predict()
  }

  /** All stations at one moment, in slices: a full contest chat is 150 paths and thousands
   *  of aircraft, too long for one go on a slow phone. */
  private async predict(): Promise<void> {
    const s = this.snapshot
    const run = ++this.run
    const best = new Map<string, StationAir>()
    const started = performance.now()
    if (s) {
      const time = s.time + (started - s.at) / 1000
      const moved = moveAircraft(s.planes, time)
      let slice = started
      for (const loc of this.wanted) {
        const path = this.paths.get(this.key(loc))
        if (!path) continue
        if (performance.now() - slice > SLICE_MS) {
          await new Promise((r) => setTimeout(r, 0))
          if (run !== this.run) return
          slice = performance.now()
        }
        const top = predictScatter(path, aircraftNear(path, moved), time).sort(compareScatter)[0]
        if (top?.window && top.potential > 0) best.set(loc, { potential: top.potential as StationAir['potential'], ...top.window })
      }
    }
    this.best = best
    this.bestAt = started
    this.emit()
  }
}

/** The station list as the view wants it, with the aircraft; tells `air` which stations to
 *  look after: the listed ones that are, or may be, QRV on the band, and `also`. */
export function airStations(
  air: StationAirController,
  list: readonly KstStation[],
  view: KstView,
  at: { grid: string; band: string; qrv: (call: string) => string | undefined; also?: string | undefined },
): KstStation[] {
  // Switched off meanwhile: a saved sort / filter by aircraft must not empty the list.
  if (!air.enabled) return viewStations(list, { ...view, sort: view.sort === 'air' ? 'km' : view.sort, onlyAir: false })
  const onBand = (s: KstStation): boolean => {
    const bands = qrvBands(at.qrv(s.call))
    return bands.length === 0 || bands.includes(at.band)
  }
  const listed = viewStations(list, { ...view, onlyAir: false }).filter(onBand)
  air.want(at.grid, at.band, [...listed.map((s) => s.loc), ...(at.also ? [at.also] : [])])
  return viewStations(list.map((s) => (onBand(s) ? { ...s, air: air.get(s.loc) } : s)), view)
}

/** "AS in 3 for 2 min" (+ "low" for an aircraft a little too low): a button that shows the path on the map. */
export function airHint(a: StationAir, cls: string, toMap: () => void): HTMLButtonElement {
  const min = minutesTo(a)
  const stay = minutesFor(a)
  const text = min === undefined ? t('air.hintNow', { stay }) : t('air.hint', { min, stay })
  const b = button(a.potential === 50 ? `${text} · ${t('air.low')}` : text, toMap, `air-hint ${cls}`)
  b.title = t('air.toMap')
  return b
}
