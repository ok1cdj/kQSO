// Aircraft for the chat's stations: which profiles are asked for, in what order and how
// fast, that the aircraft are one shared request, and what happens when it is off or down.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AIR_MAX_KM, AirClient, DEFAULT_AIR_MIN_KM, airMinKm } from '../../src/ui/airscatter'
import { PROFILES_PER_MIN, StationAirController, airHint, airStations } from '../../src/ui/station-air'
import { KST_VIEW_DEFAULT, gcDistance, gridCenter } from '../../src/core/index'
import { t } from '../../src/ui/i18n'
import type { KstStation } from '../../src/core/index'
import type { KQSOPlatform } from '../../src/platform/index'

const NOW = 1_800_000_000
const ME = 'JO70FD'
const km = (loc: string): number => gcDistance(gridCenter(ME)!, gridCenter(loc)!)
let settings: Record<string, string>
let asked: string[]
let down: boolean
let noTerrain: boolean
let hidden: boolean
let bad: string // its profile always fails
let visibility: Set<() => void>

const get = (url: string): Promise<Response> => {
  asked.push(url)
  if (down) return Promise.reject(new Error('down'))
  const q = new URL(url).searchParams
  if (url.includes('/profile')) {
    if (q.get('to') === bad) return Promise.resolve(new Response('{}', { status: 500 }))
    if (noTerrain) return Promise.resolve(new Response('{}', { status: 404 }))
    const d = km(q.get('to')!)
    return Promise.resolve(new Response(JSON.stringify({ stepKm: 0.5, heights: new Array(Math.floor(d / 0.5) + 1).fill(300), endHeight: 300 })))
  }
  // One aircraft in the middle of the path to JN97LM.
  const a = gridCenter(ME)!
  const b = gridCenter('JN97LM')!
  const plane = { hex: 'abc', call: 'T1', lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2, track: 40, speedKmh: 800, heightM: 11_000, time: NOW }
  return Promise.resolve(new Response(JSON.stringify({ time: NOW, planes: [plane] })))
}
const profiles = (): string[] => asked.filter((u) => u.includes('/profile')).map((u) => new URL(u).searchParams.get('to')!)
const planes = (): number => asked.filter((u) => u.includes('/planes')).length

beforeEach(() => {
  settings = { mapAir: '1' }
  asked = []
  down = noTerrain = hidden = false
  bad = ''
  visibility = new Set()
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date', 'performance'] })
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('document', {
    get hidden() {
      return hidden
    },
    addEventListener: (_: string, cb: () => void) => visibility.add(cb),
    removeEventListener: (_: string, cb: () => void) => visibility.delete(cb),
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function make(): Promise<StationAirController> {
  const platform = { getSetting: (k: string) => Promise.resolve(settings[k] ?? null) } as unknown as KQSOPlatform
  const c = new StationAirController(platform, new AirClient('http://air', get))
  await c.open()
  return c
}
/** Different locators 400–900 km away. */
const many = (n: number): string[] =>
  ['JN', 'JO']
    .flatMap((f) => ['4', '5', '6', '8', '9'].flatMap((x) => ['0', '1', '7', '8', '9'].flatMap((y) => ['AA', 'FF', 'KK', 'PP', 'XX'].map((s) => `${f}${x}${y}${s}`))))
    .filter((l) => km(l) >= DEFAULT_AIR_MIN_KM && km(l) <= AIR_MAX_KM)
    .slice(0, n)

describe('aircraft for the stations', () => {
  it('off in Settings, or no service in the build: no network at all', async () => {
    settings = {}
    const c = await make()
    c.want(ME, '2m', ['JN97LM'])
    const none = new StationAirController({ getSetting: () => Promise.resolve('1') } as unknown as KQSOPlatform, undefined)
    await none.open()
    none.want(ME, '2m', ['JN97LM'])
    await vi.advanceTimersByTimeAsync(300_000)
    expect(asked).toEqual([])
    expect([c.enabled, none.enabled]).toEqual([false, false])
  })
  it('one aircraft request a minute for all, one profile per locator, only 400–900 km and 6 characters', async () => {
    const c = await make()
    c.want(ME, '2m', ['JN97LM', 'JN97LM', 'JO70AA', 'JN88ND', 'IM98AA', 'JN99', '', 'KN07AA'])
    await vi.advanceTimersByTimeAsync(125_000)
    expect(profiles().sort()).toEqual(['JN97LM', 'KN07AA'])
    expect(planes()).toBe(3)
    const hit = c.get('JN97LM')
    expect(hit === undefined || hit.potential > 0).toBe(true)
  })
  it('the nearest distance from Settings', async () => {
    settings['airMinKm'] = '250'
    const c = await make()
    c.want(ME, '70cm', ['JO70AA', 'JN88ND', 'JN97LM']) // 25, 273 and 440 km
    await vi.advanceTimersByTimeAsync(1000)
    expect(profiles()).toEqual(['JN88ND', 'JN97LM'])
    expect([null, '', '250', ' 0 ', '900', '-5', 'x', '12.5'].map(airMinKm)).toEqual([400, 400, 250, 0, 400, 400, 400, 400])
  })
  it('the best aircraft with when and how long; moves on by itself', async () => {
    const c = await make()
    const changed = vi.fn()
    c.subscribe(changed)
    c.want(ME, '2m', ['JN97LM', 'JO31AA'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(c.get('JN97LM')).toMatchObject({ potential: 100, start: 0 })
    expect(c.get('JN97LM')!.stay).toBeGreaterThan(0.5)
    expect(c.get('JO31AA')).toBeUndefined()
    const calls = changed.mock.calls.length
    c.want(ME, '2m', ['JO31AA', 'JN97LM']) // the same stations again: a chat frame came
    await vi.advanceTimersByTimeAsync(5000)
    expect(changed.mock.calls.length).toBe(calls)
  })
  it('nearest first, at most 20 a minute, the rest later', async () => {
    const c = await make()
    const locs = many(50)
    expect(locs.length).toBe(50)
    c.want(ME, '2m', locs)
    await vi.advanceTimersByTimeAsync(1000)
    const near = [...locs].sort((a, b) => km(a) - km(b))
    expect(profiles()).toEqual(near.slice(0, PROFILES_PER_MIN))
    await vi.advanceTimersByTimeAsync(55_000)
    expect(profiles()).toHaveLength(PROFILES_PER_MIN)
    await vi.advanceTimersByTimeAsync(150_000)
    expect(profiles()).toEqual(near)
  })
  it('another band: the same profiles, no more requests for them', async () => {
    const c = await make()
    c.want(ME, '2m', ['JN97LM'])
    await vi.advanceTimersByTimeAsync(1000)
    c.want(ME, '70cm', ['JN97LM'])
    expect(c.get('JN97LM')).toBeUndefined() // not the other band's
    await vi.advanceTimersByTimeAsync(1000)
    expect(c.get('JN97LM')).toBeDefined()
    expect(profiles()).toHaveLength(1)
  })
  it('closed or hidden: silent; no terrain: not asked again; down: no hint, then back', async () => {
    const c = await make()
    noTerrain = true
    c.want(ME, '2m', ['JN97LM'])
    await vi.advanceTimersByTimeAsync(130_000)
    expect(profiles()).toHaveLength(1)
    expect(c.get('JN97LM')).toBeUndefined()
    noTerrain = false
    down = true
    c.want(ME, '2m', ['KN07AA'])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(profiles().length).toBeLessThanOrEqual(5)
    expect(c.get('KN07AA')).toBeUndefined()
    down = false
    hidden = true
    let n = asked.length
    await vi.advanceTimersByTimeAsync(300_000)
    expect(asked.length).toBe(n)
    hidden = false
    await vi.advanceTimersByTimeAsync(61_000)
    expect(asked.length).toBeGreaterThan(n)
    c.close()
    n = asked.length
    await vi.advanceTimersByTimeAsync(300_000)
    expect(asked.length).toBe(n)
    expect(visibility.size).toBe(0)
  })
  it('one profile that keeps failing does not hold up the farther stations', async () => {
    bad = 'JN97LM'
    const c = await make()
    c.want(ME, '2m', ['JN97LM', 'KN07AA'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(profiles()).toEqual(['JN97LM', 'KN07AA'])
    bad = ''
    await vi.advanceTimersByTimeAsync(150_000)
    expect(profiles()).toEqual(['JN97LM', 'KN07AA', 'JN97LM'])
  })
  it('service down: a few tries per tick, not one for every station', async () => {
    down = true
    const c = await make()
    c.want(ME, '2m', many(50))
    await vi.advanceTimersByTimeAsync(1000)
    expect(profiles()).toHaveLength(3)
  })
  it('no old hints after the background or a closed list; new ones at once', async () => {
    const c = await make()
    c.want(ME, '2m', ['JN97LM'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(c.get('JN97LM')).toBeDefined()
    const turn = (h: boolean): void => {
      hidden = h
      for (const cb of [...visibility]) cb()
    }
    turn(true)
    expect(c.get('JN97LM')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    turn(false)
    expect(c.get('JN97LM')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(10)
    expect(c.get('JN97LM')).toBeDefined() // from a new request
    expect(planes()).toBe(2)
    c.close()
    expect(c.get('JN97LM')).toBeUndefined()
  })
})

describe('the list', () => {
  const st = (call: string, loc: string): KstStation => ({ call, name: '', loc, away: false, isNew: false, km: Math.ceil(km(loc)), az: 0, worked: false, lastTs: undefined }) as unknown as KstStation
  const at = (qrv: Record<string, string> = {}) => ({ grid: ME, band: '2m', qrv: (c: string) => qrv[c] })
  it('leaves out stations known to be on other bands only', async () => {
    const c = await make()
    const list = [st('OK2A', 'JN97LM'), st('OK2B', 'KN07AA')]
    airStations(c, list, KST_VIEW_DEFAULT, at({ OK2A: 'E' }))
    await vi.advanceTimersByTimeAsync(1000)
    expect(profiles()).toEqual(['KN07AA'])
    airStations(c, list, KST_VIEW_DEFAULT, at({ OK2A: 'CE' }))
    await vi.advanceTimersByTimeAsync(1000)
    const shown = airStations(c, list, { ...KST_VIEW_DEFAULT, onlyAir: true }, at())
    expect(shown.find((s) => s.call === 'OK2A')?.air?.potential).toBe(100)
    expect(shown.every((s) => s.air)).toBe(true)
  })
  it('switched off: a saved aircraft filter and sort show the list by km', async () => {
    settings = {}
    const c = await make()
    const shown = airStations(c, [st('FAR', 'KN07AA'), st('NEAR', 'JN97LM')], { ...KST_VIEW_DEFAULT, sort: 'air', onlyAir: true }, at())
    expect(shown.map((s) => s.km)).toEqual([...shown.map((s) => s.km)].sort((a, b) => a! - b!))
    expect(shown).toHaveLength(2)
  })
})

describe('the hint', () => {
  it('when and for how long, with a note when it is too low', () => {
    const made = { textContent: '', className: '', type: '', title: '', addEventListener: () => undefined }
    vi.stubGlobal('document', { createElement: () => ({ ...made }) })
    const text = (potential: 100 | 75 | 50, start: number): string | null => airHint({ potential, start, stay: 2 }, '', () => undefined).textContent
    expect([text(100, 0), text(75, 3), text(50, 3)]).toEqual([t('air.hintNow', { stay: 2 }), t('air.hint', { min: 3, stay: 2 }), `${t('air.hint', { min: 3, stay: 2 })} · ${t('air.low')}`])
  })
})
