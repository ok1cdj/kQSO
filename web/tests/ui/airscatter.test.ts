// Aircraft on the map: what is asked of the service and when, and what is said when there
// is nothing to show. The service is a fake; the prediction itself has its own tests.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AirClient, AirScatterLayer, airUrl, antennaHeight, minutesTo } from '../../src/ui/airscatter'
import { gcDistance, gridCenter } from '../../src/core/index'
import type { AirTarget } from '../../src/ui/airscatter'

const NOW = 1_800_000_000
const A = 'JO70FD'
const B = 'JN88ND'
const km = gcDistance(gridCenter(A)!, gridCenter(B)!)
const target = (over: Partial<AirTarget> = {}): AirTarget => ({ from: A, to: B, ghz: 0.144, antenna: 10, ...over })
const flat = { km, stepKm: 0.5, heights: new Array(Math.floor(km / 0.5) + 1).fill(300), endHeight: 300 }

let asked: string[]
let planesStatus: number
let areas: { lat: number; lon: number; radiusKm: number }[] | undefined
let profileStatus: number
let hidden: boolean
let onVisibility: () => void

const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status })
const get = (url: string): Promise<Response> => {
  asked.push(url)
  if (url.includes('/profile')) return Promise.resolve(answer(profileStatus, flat))
  const mid = { lat: (gridCenter(A)!.lat + gridCenter(B)!.lat) / 2, lon: (gridCenter(A)!.lon + gridCenter(B)!.lon) / 2 }
  const plane = { hex: 'abc', call: 'TEST1', ...mid, track: 0, speedKmh: 800, heightM: 11_000, time: NOW }
  return Promise.resolve(answer(planesStatus, { time: NOW, areas, planes: [plane, { ...plane, hex: 'low', heightM: 300 }] }))
}
const count = (what: string): number => asked.filter((u) => u.includes(what)).length
const flush = async (): Promise<void> => void (await vi.advanceTimersByTimeAsync(0))

beforeEach(() => {
  asked = []
  areas = undefined
  planesStatus = profileStatus = 200
  hidden = false
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date', 'performance'] })
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('document', {
    get hidden() {
      return hidden
    },
    addEventListener: (_: string, f: () => void) => (onVisibility = f),
    removeEventListener: () => undefined,
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function layer(): { air: AirScatterLayer; changed: ReturnType<typeof vi.fn> } {
  const changed = vi.fn()
  const air = new AirScatterLayer(new AirClient('http://air', get), () => 10_000, changed)
  air.start()
  return { air, changed }
}

describe('the layer', () => {
  it('asks for nothing until a locator is tapped, then predicts', async () => {
    const { air } = layer()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(asked).toEqual([])
    expect(air.active).toBe(false)
    air.setTarget(target())
    expect(air.status).toBe('loading')
    await flush()
    expect(air.status).toBe('ok')
    expect(air.best.map((x) => [x.aircraft.hex, x.potential])).toEqual([['abc', 100]])
    expect(minutesTo(air.best[0]!.window)).toBeUndefined() // now
    expect(asked[0]).toBe(`http://air/profile?from=${A}&to=${B}&step=0.5`)
    expect(asked[1]).toMatch(/^http:\/\/air\/planes\?bbox=[\d.]+,[\d.]+,[\d.]+,[\d.]+$/)
  })
  it('where the service has no aircraft: says so instead of an empty sky', async () => {
    const { air } = layer()
    const status = async (ghz: number): Promise<string> => {
      air.setTarget(target({ ghz }))
      await flush()
      return air.status
    }
    areas = [{ lat: 50, lon: 15, radiusKm: 463 }]
    expect(await status(0.144)).toBe('ok')
    areas = [{ lat: 48, lon: 2, radiusKm: 463 }]
    expect(await status(0.432)).toBe('area')
    planesStatus = 400
    expect(await status(1.296)).toBe('area')
  })
  it('one request a minute for aircraft, one profile, redraws between', async () => {
    const { air, changed } = layer()
    air.setTarget(target())
    await vi.advanceTimersByTimeAsync(125_000)
    expect(count('/planes')).toBe(3)
    expect(count('/profile')).toBe(1)
    expect(changed.mock.calls.length).toBeGreaterThan(10)
  })
  it('the same target again changes nothing; back to an earlier one keeps its profile', async () => {
    const { air } = layer()
    air.setTarget(target())
    air.setTarget(target())
    await flush()
    air.setTarget(target({ to: 'JN99AA' }))
    await flush()
    air.setTarget(target())
    await flush()
    expect(count('/profile')).toBe(2)
  })
  it('stops when the tap is closed, the map left or hidden; goes on when back', async () => {
    const { air } = layer()
    air.setTarget(target())
    await flush()
    hidden = true
    onVisibility()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(count('/planes')).toBe(1)
    hidden = false
    onVisibility()
    await flush()
    expect(count('/planes')).toBe(2)
    air.setTarget(undefined)
    await vi.advanceTimersByTimeAsync(300_000)
    air.setTarget(target())
    await flush()
    air.stop()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(count('/planes')).toBe(3)
  })
  it('service down: says so, tries again and recovers', async () => {
    const { air } = layer()
    planesStatus = 503
    air.setTarget(target())
    await flush()
    expect(air.status).toBe('off')
    expect(air.best).toEqual([])
    planesStatus = 200
    await vi.advanceTimersByTimeAsync(60_000)
    expect(air.status).toBe('ok')
  })
  it('goes on with the last aircraft for 3 minutes, not longer', async () => {
    const { air } = layer()
    air.setTarget(target())
    await flush()
    planesStatus = 503
    await vi.advanceTimersByTimeAsync(120_000)
    expect(air.status).toBe('ok')
    await vi.advanceTimersByTimeAsync(65_000)
    expect(air.status).toBe('off')
    expect(air.best).toEqual([])
  })
  it('no terrain: says so and stops asking', async () => {
    const { air } = layer()
    profileStatus = 404
    air.setTarget(target())
    await flush()
    expect(air.status).toBe('terrain')
    await vi.advanceTimersByTimeAsync(300_000)
    expect(count('/planes')).toBe(1)
  })
  it('no request for a 4-character locator or a path over 1000 km', async () => {
    const { air } = layer()
    air.setTarget(target({ from: 'JO70' }))
    expect(air.status).toBe('locator')
    air.setTarget(target({ to: 'IM98AA' }))
    expect(air.status).toBe('far')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(asked).toEqual([])
  })
})

describe('helpers', () => {
  it('antenna height', () => {
    expect([null, '', '15', ' 7,5 ', '0', '-3', 'abc', '9999'].map(antennaHeight)).toEqual([10, 10, 15, 7.5, 10, 10, 10, 10])
  })
  it('no service address in a plain build = the feature is off', () => {
    vi.stubEnv('DEV', false)
    vi.stubEnv('VITE_AIR_URL', '')
    expect(airUrl()).toBe('')
    vi.stubEnv('VITE_AIR_URL', 'https://air.example')
    expect(airUrl()).toBe('https://air.example')
    vi.unstubAllEnvs()
  })
})
