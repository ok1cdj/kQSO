import { describe, it, expect } from 'vitest'
import {
  RADIO_EARTH_KM,
  SCATTER_LIMITS,
  advance,
  aircraftNear,
  compareScatter,
  elevationAngle,
  fresnelRadius,
  gcBearing,
  gcDestination,
  gcDistance,
  gcIntersection,
  gcMidpoint,
  horizonAngles,
  minAircraftHeight,
  moveAircraft,
  pathPoints,
  predictScatter,
  rayHeight,
  scatterPath,
} from '../src/core/airscatter'
import type { Aircraft, GeoPoint, PathInput, ScatterPath } from '../src/core/airscatter'
import goldenJson from './fixtures/airscatter-golden.json'

type Row = (number | null)[]
type PointRow = (number | [number, number] | null)[]
interface GoldenPlane {
  hex: string
  call: string
  time: number
  lat: number
  lon: number
  alt: number
  track: number
  speed: number
}
interface GoldenResult {
  hex: string
  lat: number
  lon: number
  potential: number
  int_point: { lat: number; lon: number } | null
  int_qrb: number
  alt_diff: number
}
interface NearestCase {
  args: { path?: number[]; paths?: number[][]; planes: GoldenPlane[]; max_radius?: number }
  result: { result?: GoldenResult[]; result1?: GoldenResult[]; result2?: GoldenResult[] }
}
const golden = goldenJson as unknown as {
  elevationAngle: Row[]
  rayHeight: Row[]
  fresnelRadius: Row[]
  distance: Row[]
  bearing: Row[]
  midpoint: PointRow[]
  destination: PointRow[]
  intersection: PointRow[]
  angles: number[][]
  minHeights: (number | [number, number][])[][]
  profiles: { path: [number, number, number, number]; stepKm: number; heights: number[] }[]
  nearest: NearestCase[]
}

const KTS = 1.852
const FT = 1 / 3.28084
const pt = (lat: number, lon: number): GeoPoint => ({ lat, lon })

function close(got: number, want: number | null, tol: number, ctx: unknown): void {
  if (want === null) expect(got, JSON.stringify(ctx)).toBeNaN()
  else expect(Math.abs(got - want), `${got} ≠ ${want} ${JSON.stringify(ctx)}`).toBeLessThanOrEqual(tol * Math.max(1, Math.abs(want)))
}
function closePoint(got: GeoPoint | undefined, want: unknown, tol: number, ctx: unknown): void {
  if (want === null) return expect(got, JSON.stringify(ctx)).toBeUndefined()
  const [lat, lon] = want as [number, number]
  expect(got, JSON.stringify(ctx)).toBeDefined()
  // asin is ill-conditioned at the poles: the reference itself is 1.2e-6° (13 cm) off there.
  close(got!.lat, lat, Math.abs(lat) > 90 - 1e-5 ? 2e-8 : tol, ctx)
  const dLon = Math.abs(got!.lon - lon) % 360 // −180 = 180
  // At a pole every longitude is the same point.
  if (Math.abs(lat) < 90 - 1e-5) expect(Math.min(dLon, 360 - dLon), JSON.stringify(ctx)).toBeLessThanOrEqual(tol * 180)
}

describe('golden: formulas and great circles', () => {
  const formula = (name: 'elevationAngle' | 'rayHeight' | 'fresnelRadius' | 'distance' | 'bearing', f: (...a: number[]) => number): void =>
    it(`${name} (${golden[name].length})`, () => {
      for (const r of golden[name]) close(f(...(r.slice(0, -1) as number[])), r.at(-1)!, 1e-9, r)
    })
  formula('elevationAngle', elevationAngle as (...a: number[]) => number)
  formula('rayHeight', rayHeight as (...a: number[]) => number)
  formula('fresnelRadius', fresnelRadius as (...a: number[]) => number)
  formula('distance', (a, b, c, d) => gcDistance(pt(a!, b!), pt(c!, d!)))
  formula('bearing', (a, b, c, d) => gcBearing(pt(a!, b!), pt(c!, d!)))

  it(`midpoint (${golden.midpoint.length})`, () => {
    for (const r of golden.midpoint) {
      const [a, b, c, d] = r as number[]
      closePoint(gcMidpoint(pt(a!, b!), pt(c!, d!)), r[4], 1e-9, r)
    }
  })
  it(`destination (${golden.destination.length})`, () => {
    for (const r of golden.destination) {
      const [a, b, c, d] = r as number[]
      closePoint(gcDestination(pt(a!, b!), c!, d!), r[4], 1e-9, r)
    }
  })
  it(`intersection (${golden.intersection.length})`, () => {
    for (const r of golden.intersection) {
      const [a, b, brg1, c, d, brg2] = r as number[]
      closePoint(gcIntersection(pt(a!, b!), brg1!, pt(c!, d!), brg2!), r[6], 1e-8, r)
    }
  })
})

/** A path from a golden row: [profile, h1, h2, GHz, earth radius, Fresnel part, near field m]. */
function goldenPath(r: readonly number[]): ScatterPath {
  const [id, heightA, heightB, ghz, earthKm, clearance, nf] = r as [number, number, number, number, number, number, number]
  const p = golden.profiles[id]!
  const [a, b] = [pt(p.path[0], p.path[1]), pt(p.path[2], p.path[3])]
  const km = gcDistance(a, b)
  const angles = horizonAngles(p.heights, p.stepKm, km, { heightA, heightB, ghz, earthKm, clearance, nearFieldKm: nf / 1000 })
  return { a, b, heightA, heightB, ...angles, km, bearing: gcBearing(a, b), earthKm }
}

describe('golden: paths over terrain', () => {
  /** The lowest double is C#'s "none" (a path of no length), −Infinity here. */
  const expectAngle = (got: number, want: number, ctx: unknown): void =>
    want === -Number.MAX_VALUE ? expect(got).toBe(-Infinity) : close(got, want, 1e-9, ctx)
  it(`lowest elevation angles (${golden.angles.length})`, () => {
    for (const r of golden.angles) {
      const p = goldenPath(r)
      expectAngle(p.angleA, r[7]!, r)
      expectAngle(p.angleB, r[8]!, r)
    }
  })
  it(`lowest aircraft height along the path (${golden.minHeights.length} paths)`, () => {
    for (const r of golden.minHeights) {
      const p = goldenPath(r as number[])
      for (const [km, h] of r[7] as [number, number][]) close(minAircraftHeight(p, km), h, 1e-8, [r.slice(0, 7), km])
    }
  })
})

describe('golden: nearest planes', () => {
  const T0 = 1_700_000_000
  const path = (v: readonly number[]): ScatterPath => {
    const [a, b] = [pt(v[0]!, v[1]!), pt(v[3]!, v[4]!)]
    return {
      a,
      b,
      heightA: v[2]!,
      heightB: v[5]!,
      angleA: Math.max(v[6]!, v[8]!), // the local obstruction, which kQSO doesn't have
      angleB: v[7]!,
      km: gcDistance(a, b),
      bearing: gcBearing(a, b),
      earthKm: 6371 * 1.33,
    }
  }
  const check = (p: ScatterPath, planes: readonly GoldenPlane[], at: number, radius: number, want: readonly GoldenResult[]): void => {
    const list = planes.map((x): Aircraft => ({ hex: x.hex, call: x.call, lat: x.lat, lon: x.lon, track: x.track, speedKmh: x.speed * KTS, heightM: x.alt * FT, time: T0 + x.time }))
    const got = predictScatter(p, list, at, { ...SCATTER_LIMITS, ...(radius === 0 ? {} : { radiusKm: radius < 0 ? Infinity : radius }) })
    expect(got.map((g) => [g.aircraft.hex, g.potential])).toEqual(want.map((w) => [w.hex, w.potential]))
    got.forEach((g, i) => {
      const w = want[i]!
      closePoint(g.aircraft, [w.lat, w.lon], 1e-8, w.hex)
      close(g.lateralKm, w.int_qrb, 1e-6, w.hex)
      closePoint(g.nearest, w.int_point && [w.int_point.lat, w.int_point.lon], 1e-7, w.hex)
      if (w.alt_diff !== 0) close(g.heightDiff!, w.alt_diff, 1e-6, w.hex)
      else expect(g.heightDiff, w.hex).toBeUndefined()
    })
  }
  golden.nearest.forEach((c, i) =>
    it(`case ${i}`, () => {
      if (c.args.path) check(path(c.args.path), c.args.planes, T0, c.args.max_radius!, c.result.result!)
      else {
        check(path(c.args.paths![0]!), c.args.planes, T0, 0, c.result.result1!)
        check(path(c.args.paths![1]!), c.args.planes, T0 + 30, 0, c.result.result2!)
      }
    }),
  )
})

// By hand: the equator from 0° to 4° E over the sea, 444.78 km (1° = π·6371/180 = 111.195 km).
const DEG_KM = (Math.PI * 6371) / 180
const equator = (over: Partial<PathInput> = {}, clearance = 0): ScatterPath | undefined =>
  scatterPath(
    {
      a: pt(0, 0),
      b: pt(0, 4),
      antennaA: 10,
      antennaB: 10,
      ghz: 0.144,
      terrain: { stepKm: 1, heights: new Array<number>(445).fill(0), endHeight: 0 },
      ...over,
    },
    { clearance },
  )
const plane = (over: Partial<Aircraft> = {}): Aircraft => ({ hex: 'A', call: 'TEST1', lat: 1, lon: 2, track: 180, speedKmh: 900, heightM: 10_000, time: 1000, ...over })
const one = (p: Partial<Aircraft>, at = 1000): ReturnType<typeof predictScatter>[number] | undefined => predictScatter(equator()!, [plane(p)], at)[0]

describe('by hand', () => {
  it('sea path: height at the middle = the horizon from both ends', () => {
    // 10 m sees 13.0 km far, the rest is behind the horizon: (222.39 − 13.03)² / 2R.
    const horizon = Math.sqrt(2 * RADIO_EARTH_KM * 0.01)
    const want = ((2 * DEG_KM - horizon) ** 2 / (2 * RADIO_EARTH_KM)) * 1000
    expect(minAircraftHeight(equator()!, 2 * DEG_KM) / want).toBeCloseTo(1, 2)
  })
  it('a hill near A raises the lowest height, the Fresnel zone too', () => {
    const heights = new Array<number>(445).fill(0)
    heights[5] = 300
    const mid = 2 * DEG_KM
    const flat = minAircraftHeight(equator()!, mid)
    const hill = minAircraftHeight(equator({ terrain: { stepKm: 1, heights, endHeight: 0 } })!, mid)
    // The ray clears 290 m more over 5 km: 58 m/km, over the middle's 222 km some 12.9 km.
    expect(hill).toBeGreaterThan(flat + 9000)
    expect(minAircraftHeight(equator({}, 0.6)!, mid)).toBeGreaterThan(flat)
  })
  it('path points: both ends, the lowest height in the middle of a symmetric path', () => {
    const pts = pathPoints(equator()!, 10)
    expect(pts).toHaveLength(46)
    expect(pts[0]!.km).toBe(0)
    expect(pts.at(-1)!.lon).toBeCloseTo(4, 9)
    const lowest = pts.reduce((x, y) => (y.minHeight < x.minHeight ? y : x))
    expect(Math.abs(lowest.km - 2 * DEG_KM)).toBeLessThan(6)
  })
  it('heading for the path: 75, the crossing and the minutes', () => {
    const r = one({})!
    expect(r.potential).toBe(75)
    expect(r.lateralKm).toBeCloseTo(DEG_KM, 6)
    expect(r.crossing!.lat).toBeCloseTo(0, 6)
    expect(r.crossing!.lon).toBeCloseTo(2, 6)
    expect(r.minutes).toBeCloseTo((DEG_KM / 900) * 60, 6) // 7.4
  })
  it('in the path 100, a little low 50, too low 0, on both branches', () => {
    const min = minAircraftHeight(equator()!, 2 * DEG_KM)
    const at = (lat: number, dh: number): number => one({ lat, heightM: min + dh })!.potential
    expect([at(0.05, 100), at(0.05, -100), at(0.05, -1100)]).toEqual([100, 50, 0])
    expect([at(1, 100), at(1, -100), at(1, -1100)]).toEqual([75, 50, 0])
  })
  it('flying away: no crossing, no potential', () => {
    const r = one({ track: 0 })!
    expect(r.potential).toBe(0)
    expect(r.crossing).toBeUndefined()
    expect(r.minutes).toBeUndefined()
    expect(r.heightDiff).toBeUndefined()
  })
  it('crossing the great circle behind a station is no crossing', () => {
    const limits = { ...SCATTER_LIMITS, radiusKm: 1000 }
    for (const lon of [-0.5, 4.5]) {
      const [r] = predictScatter(equator()!, [plane({ lon })], 1000, limits)
      expect(r!.potential).toBe(0)
      expect(r!.crossing).toBeUndefined()
      expect(r!.nearest.lon).toBeCloseTo(lon < 0 ? 0 : 4, 9) // the station, not the extension
    }
  })
  it('moves the aircraft to the time asked', () => {
    const r = one({}, 1060)! // 15 km further south
    expect(r.aircraft.lat).toBeCloseTo(1 - 15 / DEG_KM, 6)
    expect(r.minutes).toBeCloseTo((DEG_KM / 900) * 60 - 1, 6)
    expect(r.aircraft.time).toBe(1060)
  })
  it('leaves out old and future positions and aircraft far from the middle', () => {
    expect(one({}, 1000 + SCATTER_LIMITS.maxAgeS)).toBeDefined()
    expect(one({}, 1001 + SCATTER_LIMITS.maxAgeS)).toBeUndefined()
    expect(one({}, 999)).toBeUndefined()
    expect(one({ lat: 2.1 })).toBeUndefined()
  })
  it('a stationary target has no time to the crossing', () => {
    const r = one({ speedKmh: 0 })!
    expect(r.crossing).toBeUndefined()
    expect(r.minutes).toBeUndefined()
  })
  it('does not change its input', () => {
    const p = Object.freeze(plane())
    predictScatter(equator()!, [p], 1060)
    expect(p.lat).toBe(1)
  })
  it('dead reckoning keeps to the great circle: there and back', () => {
    const there = advance(pt(50, 14), 60, 500)
    expect(gcDistance(pt(50, 14), there)).toBeCloseTo(500, 6)
    const back = advance(there, there.track + 180, 500)
    expect(back.lat).toBeCloseTo(50, 9)
    expect(back.lon).toBeCloseTo(14, 9)
  })
  it('no usable profile = no path, not a clear one', () => {
    const t = (heights: number[], stepKm = 1): PathInput['terrain'] => ({ stepKm, heights, endHeight: 0 })
    expect(equator({ terrain: t([]) })).toBeUndefined()
    expect(equator({ terrain: t(new Array<number>(300).fill(0)) })).toBeUndefined() // too short
    expect(equator({ terrain: t([0, NaN, ...new Array<number>(443).fill(0)]) })).toBeUndefined()
    expect(equator({ b: pt(0, 0) })).toBeUndefined()
  })
  it('the window: 20 km across the path around the crossing', () => {
    const w = one({})!.window!
    expect(w.start).toBeCloseTo(((DEG_KM - 10) / 900) * 60, 1)
    expect(w.stay).toBeCloseTo((20 / 900) * 60, 1) // 1.3 min
    const now = one({ lat: 0.05 })!.window! // 5.6 km before the path, flying south
    expect(now.start).toBe(0)
    expect(now.stay).toBeCloseTo(((0.05 * DEG_KM + 10) / 900) * 60, 1)
  })
  it('the window is when the prediction itself says 100', () => {
    const p = equator()!
    // Crossing at angles, along the path, checked second by second.
    for (const over of [{}, { lon: 1, track: 150 }, { lat: 0.05, lon: 1.5, track: 88 }, { lat: 0.8, lon: 3, track: 230 }, { lat: 0.02, lon: 2.3, track: 95 }]) {
      const ac = plane(over)
      const w = predictScatter(p, [ac], 1000)[0]!.window!
      const is100 = (min: number): boolean => predictScatter(p, [ac], 1000 + min * 60, { ...SCATTER_LIMITS, maxAgeS: 1e6 })[0]?.potential === 100
      const hits: number[] = []
      for (let m = 0; m < 45; m += 1 / 12) if (is100(m)) hits.push(m)
      expect(Math.abs(w.start - hits[0]!)).toBeLessThan(0.15)
      expect(Math.abs(w.start + w.stay - hits.at(-1)!)).toBeLessThan(0.15)
    }
  })
  it('no window without a use, or for a stationary target', () => {
    expect(one({ track: 0 })!.window).toBeUndefined()
    expect(one({ lat: 0.05, speedKmh: 0 })!.window).toBeUndefined()
    expect(one({ lat: 0.05, heightM: minAircraftHeight(equator()!, 2 * DEG_KM) - 100 })!.window!.start).toBe(0) // 50 has one
  })
  it('two that are there now: the one that stays longer first', () => {
    const list = predictScatter(equator()!, [plane({ hex: 'across', lat: 0.02 }), plane({ hex: 'along', lat: 0.02, track: 90 })], 1000)
    expect(list.sort(compareScatter).map((x) => x.aircraft.hex)).toEqual(['along', 'across'])
  })
  it('sorts by potential, then the time to the crossing', () => {
    const p = equator()!
    const list = predictScatter(p, [plane({ hex: 'away', track: 0 }), plane({ hex: 'later', lat: 1.5 }), plane({ hex: 'soon', lat: 0.5 }), plane({ hex: 'in', lat: 0.02 })], 1000)
    expect(list.sort(compareScatter).map((x) => x.aircraft.hex)).toEqual(['in', 'soon', 'later', 'away'])
  })
  it('moved once and picked by the circle: the same prediction', () => {
    const p = equator()!
    const all: Aircraft[] = []
    for (let i = 0; i < 2000; i++) all.push(plane({ hex: String(i), lat: ((i * 37) % 1200) / 100 - 6, lon: ((i * 91) % 1600) / 100 - 6, track: (i * 53) % 360, time: 1000 - (i % 200) }))
    const whole = predictScatter(p, all, 1000)
    const near = aircraftNear(p, moveAircraft(all, 1000))
    expect(near.length).toBeLessThan(all.length / 2)
    expect(whole.length).toBeGreaterThan(20)
    expect(predictScatter(p, near, 1000)).toEqual(whole)
  })
})
