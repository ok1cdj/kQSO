// Aircraft scatter: which aircraft can reflect a VHF and up signal between two stations,
// and when. Pure geometry: no I/O, no clock (the time is a parameter).
//
// Ported from AirScout-RS (https://github.com/HamRadioOnline/AirScout-RS @ b424423,
// GPL-3.0-only): as-geo/latlon.rs and propagation.rs, as-propagation/path.rs and engine.rs,
// as-aircraft/crossing.rs and motion.rs. AirScout-RS is a port of AirScout, Copyright (c)
// 2020 by DL2ALF (https://github.com/dl2alf/AirScout, GPL-3.0). The fixed behaviour of its
// docs/logic-fixes.md is followed, not the original's bugs. See NOTICE.
//
// Units: degrees for positions, bearings and tracks; km for distances; m for heights (above
// sea level unless said otherwise); radians for elevation angles; unix seconds for times.
//
// The sphere here has R = 6371 km, as in AirScout. locator.ts has 111.2 km per degree, the
// contest rule; the two differ by 0.01 %.

const EARTH_KM = 6371
/** Equivalent earth radius for the radio horizon (standard refraction, 4/3 earth). */
export const RADIO_EARTH_KM = (EARTH_KM * 4) / 3

export interface GeoPoint {
  readonly lat: number
  readonly lon: number
}

const rad = (deg: number): number => (deg / 180) * Math.PI
const deg = (r: number): number => (r / Math.PI) * 180
const clamp1 = (x: number): number => Math.min(1, Math.max(-1, x))
const mod = (x: number, m: number): number => ((x % m) + m) % m

function wrapLon(lon: number): number {
  return lon >= 180 ? lon - 360 : lon < -180 ? lon + 360 : lon
}

/** Angle between two directions, 0–180°. */
function headingGap(a: number, b: number): number {
  return Math.abs(mod(a - b + 540, 360) - 180)
}

// --- great circles ---------------------------------------------------------------------

/** Great-circle distance, km. */
export function gcDistance(p: GeoPoint, q: GeoPoint): number {
  const sLat = Math.sin(rad(p.lat - q.lat) / 2)
  const sLon = Math.sin(rad(p.lon - q.lon) / 2)
  const a = Math.min(1, sLat * sLat + sLon * sLon * Math.cos(rad(p.lat)) * Math.cos(rad(q.lat)))
  return EARTH_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

/** Initial bearing from p to q, 0–360° (unrounded). */
export function gcBearing(p: GeoPoint, q: GeoPoint): number {
  const dLon = rad(q.lon - p.lon)
  const y = Math.sin(dLon) * Math.cos(rad(q.lat))
  const x = Math.cos(rad(p.lat)) * Math.sin(rad(q.lat)) - Math.sin(rad(p.lat)) * Math.cos(rad(q.lat)) * Math.cos(dLon)
  return (deg(Math.atan2(y, x)) + 360) % 360
}

export function gcMidpoint(p: GeoPoint, q: GeoPoint): GeoPoint {
  const dLon = rad(q.lon - p.lon)
  const bx = Math.cos(rad(q.lat)) * Math.cos(dLon)
  const by = Math.cos(rad(q.lat)) * Math.sin(dLon)
  const cx = Math.cos(rad(p.lat)) + bx
  return {
    lat: deg(Math.atan2(Math.sin(rad(p.lat)) + Math.sin(rad(q.lat)), Math.sqrt(cx * cx + by * by))),
    lon: wrapLon(p.lon + deg(Math.atan2(by, cx))),
  }
}

/** The point `km` from p along the bearing. */
export function gcDestination(p: GeoPoint, bearing: number, km: number): GeoPoint {
  const d = km / EARTH_KM
  const lat = Math.asin(
    clamp1(Math.sin(rad(p.lat)) * Math.cos(d) + Math.cos(rad(p.lat)) * Math.sin(d) * Math.cos(rad(bearing))),
  )
  const lon =
    rad(p.lon) +
    Math.atan2(
      Math.sin(rad(bearing)) * Math.sin(d) * Math.cos(rad(p.lat)),
      Math.cos(d) - Math.sin(rad(p.lat)) * Math.sin(lat),
    )
  return { lat: deg(lat), lon: wrapLon(deg(lon)) }
}

/** Sine and cosine of the initial bearing, stable when it is close to north or south. */
function directionTo(p: GeoPoint, q: GeoPoint): [number, number] {
  const dLon = q.lon - p.lon
  const east = dLon % 180 === 0 ? 0 : Math.cos(rad(q.lat)) * Math.sin(rad(dLon))
  const north =
    Math.sin(rad(q.lat - p.lat)) + 2 * Math.sin(rad(p.lat)) * Math.cos(rad(q.lat)) * Math.sin(rad(dLon) / 2) ** 2
  const n = Math.hypot(east, north)
  return [east / n, north / n]
}

function trackVector(bearing: number): [number, number] {
  switch (mod(bearing, 360)) {
    case 0:
      return [0, 1]
    case 90:
      return [1, 0]
    case 180:
      return [0, -1]
    case 270:
      return [-1, 0]
    default:
      return [Math.sin(rad(bearing)), Math.cos(rad(bearing))]
  }
}

/** Where the great circles from p1 and p2 along their bearings meet; undefined when they
 *  coincide or don't meet ahead of both. */
export function gcIntersection(p1: GeoPoint, brg1: number, p2: GeoPoint, brg2: number): GeoPoint | undefined {
  const sLat = Math.sin(rad(p2.lat - p1.lat) / 2)
  const sLon = Math.sin(rad(p2.lon - p1.lon) / 2)
  const cos1 = Math.cos(rad(p1.lat))
  const cos2 = Math.cos(rad(p2.lat))
  const sin1 = Math.sin(rad(p1.lat))
  const sin2 = Math.sin(rad(p2.lat))
  const d12 = 2 * Math.asin(clamp1(Math.sqrt(sLat * sLat + cos1 * cos2 * sLon * sLon)))
  if (d12 === 0) return undefined
  const sinD = Math.sin(d12)
  const to2 = directionTo(p1, p2)
  const to1 = directionTo(p2, p1)
  // Sine and cosine of the angles at p1 and p2 between the baseline and each track.
  const t1 = trackVector(brg1)
  const t2 = trackVector(brg2)
  const sa = t1[0] * to2[1] - t1[1] * to2[0]
  const ca = t1[1] * to2[1] + t1[0] * to2[0]
  const sb = to1[0] * t2[1] - to1[1] * t2[0]
  const cb = to1[1] * t2[1] + to1[0] * t2[0]
  const collinear = (s: number): boolean => Math.abs(s) < 1e-12 || Math.abs(s * sinD) < 1e-14
  if (collinear(sa)) return collinear(sb) ? undefined : { lat: p2.lat, lon: wrapLon(p2.lon) }
  if (collinear(sb)) return { lat: p1.lat, lon: wrapLon(p1.lon) }

  let d13: number
  if (Math.min(Math.abs(to2[0]), Math.abs(to1[0])) < 1e-3) {
    // The acos bearings below lose precision near a meridian: use the components.
    if (sa * sb < 0) return undefined
    const sign = Math.sign(sa)
    d13 = Math.atan2(sign * sinD * sb, sign * (sa * cb + ca * sb * Math.cos(d12)))
  } else {
    const a = Math.acos(clamp1((sin2 - sin1 * Math.cos(d12)) / (sinD * cos1)))
    const b = Math.acos(clamp1((sin1 - sin2 * Math.cos(d12)) / (sinD * cos2)))
    const east = Math.sin(rad(p2.lon) - rad(p1.lon)) > 0
    const alpha1 = rad(brg1) - (east ? a : 2 * Math.PI - a)
    const alpha2 = (east ? 2 * Math.PI - b : b) - rad(brg2)
    const s1 = Math.sin(alpha1)
    const s2 = Math.sin(alpha2)
    if (s1 * s2 < 0) return undefined
    const cos3 = clamp1(-Math.cos(alpha1) * Math.cos(alpha2) + s1 * s2 * Math.cos(d12))
    d13 = Math.atan2(sinD * s1 * s2, Math.cos(alpha2) + Math.cos(alpha1) * cos3)
  }
  const lat = Math.asin(clamp1(sin1 * Math.cos(d13) + cos1 * Math.sin(d13) * Math.cos(rad(brg1))))
  const dLon = Math.atan2(Math.sin(rad(brg1)) * Math.sin(d13) * cos1, Math.cos(d13) - sin1 * Math.sin(lat))
  return { lat: deg(lat), lon: deg(((rad(p1.lon) + dLon + 3 * Math.PI) % (2 * Math.PI)) - Math.PI) }
}

type Vec = readonly [number, number, number]
const dot = (a: Vec, b: Vec): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const scale = (v: Vec, k: number): Vec => [v[0] * k, v[1] * k, v[2] * k]
const add = (a: Vec, b: Vec): Vec => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const cross = (a: Vec, b: Vec): Vec => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const unit = (v: Vec): Vec => scale(v, 1 / Math.sqrt(dot(v, v)))

function toVec(p: GeoPoint): Vec {
  const c = Math.cos(rad(p.lat))
  return [c * Math.cos(rad(p.lon)), c * Math.sin(rad(p.lon)), Math.sin(rad(p.lat))]
}

function toPoint(v: Vec): GeoPoint {
  return { lat: deg(Math.asin(clamp1(v[2]))), lon: wrapLon(deg(Math.atan2(v[1], v[0]))) }
}

/** Central angle × R of two unit vectors, km. */
function arcKm(a: Vec, b: Vec): number {
  const c = cross(a, b)
  return Math.atan2(Math.sqrt(dot(c, c)), dot(a, b)) * EARTH_KM
}

/** Dead reckoning: `km` along the great circle, with the track as it is at the new place. */
export function advance(p: GeoPoint, track: number, km: number): GeoPoint & { readonly track: number } {
  if (km === 0) return { lat: p.lat, lon: p.lon, track }
  const pos = toVec(p)
  const east: Vec = [-Math.sin(rad(p.lon)), Math.cos(rad(p.lon)), 0]
  const dir = unit(add(scale(east, Math.sin(rad(track))), scale(cross(pos, east), Math.cos(rad(track)))))
  const a = km / EARTH_KM
  const pos2 = unit(add(scale(pos, Math.cos(a)), scale(dir, Math.sin(a))))
  const dir2 = add(scale(dir, Math.cos(a)), scale(pos, -Math.sin(a)))
  const q = toPoint(pos2)
  const east2: Vec = [-Math.sin(rad(q.lon)), Math.cos(rad(q.lon)), 0]
  return { ...q, track: mod(deg(Math.atan2(dot(dir2, east2), dot(dir2, cross(pos2, east2)))), 360) }
}

// --- heights on the equivalent earth -----------------------------------------------------

/** Elevation angle under which `h` m sees an object `height` m high at `km`. NaN for the
 *  same point. */
export function elevationAngle(h: number, km: number, height: number, earthKm: number): number {
  const r1 = earthKm + h / 1000
  const r2 = earthKm + height / 1000
  const d = Math.sqrt(r2 * r2 + r1 * r1 - 2 * r2 * r1 * Math.cos(km / earthKm))
  return Math.asin((r2 * r2 - r1 * r1 - d * d) / 2 / d / r1)
}

/** Height, m, of the ray leaving `h` m at the elevation angle, after `km`. */
export function rayHeight(h: number, km: number, angle: number, earthKm: number): number {
  const beta = Math.PI / 2 + angle
  const gamma = Math.PI - km / earthKm - beta
  return (((earthKm + h / 1000) * Math.sin(beta)) / Math.sin(gamma) - earthKm) * 1000
}

/** First Fresnel zone radius, m, km1 and km2 from the two ends. */
export function fresnelRadius(ghz: number, km1: number, km2: number): number {
  const d = km1 + km2
  return d === 0 ? 0 : Math.sqrt(((300 / ghz) * km1 * km2) / d)
}

// --- the path ----------------------------------------------------------------------------

/** Ground heights along the path: sample i lies i × stepKm from station A. */
export interface TerrainProfile {
  readonly stepKm: number
  readonly heights: readonly number[]
  /** The ground at station B: the last sample may be up to a step short of it. */
  readonly endHeight: number
}

export interface PathInput {
  readonly a: GeoPoint
  readonly b: GeoPoint
  /** Antenna heights above the ground, m. */
  readonly antennaA: number
  readonly antennaB: number
  readonly ghz: number
  readonly terrain: TerrainProfile
}

export interface PathOptions {
  readonly earthKm?: number
  /** Part of the first Fresnel zone that has to be clear (AirScout's default 0.6). */
  readonly clearance?: number
  /** Obstacles nearer than this count as this far, km (AirScout's default 0.1). */
  readonly nearFieldKm?: number
}

/** A path with the lowest elevation angles that clear the terrain at both ends. */
export interface ScatterPath {
  readonly a: GeoPoint
  readonly b: GeoPoint
  /** Antennas above sea level, m. */
  readonly heightA: number
  readonly heightB: number
  readonly angleA: number
  readonly angleB: number
  readonly km: number
  readonly bearing: number
  readonly earthKm: number
}

/** Lowest elevation angles over the terrain from both ends (heights above sea level). */
export function horizonAngles(
  heights: readonly number[],
  stepKm: number,
  km: number,
  v: { heightA: number; heightB: number; ghz: number; earthKm: number; clearance: number; nearFieldKm: number },
): { angleA: number; angleB: number } {
  let angleA = -Infinity
  let angleB = -Infinity
  heights.forEach((ground, i) => {
    const fromA = i * stepKm
    const fromB = Math.max(0, km - fromA)
    const top = ground + fresnelRadius(v.ghz, fromA, fromB) * v.clearance
    const a = elevationAngle(v.heightA, Math.max(fromA, v.nearFieldKm), top, v.earthKm)
    const b = elevationAngle(v.heightB, Math.max(fromB, v.nearFieldKm), top, v.earthKm)
    if (a > angleA) angleA = a // a NaN (the antenna's own point) never wins
    if (b > angleB) angleB = b
  })
  return { angleA, angleB }
}

/** The path ready for predictions; undefined when it has no length or the profile doesn't
 *  cover it (then nothing can be said, not "no obstacles"). */
export function scatterPath(input: PathInput, opts: PathOptions = {}): ScatterPath | undefined {
  const { a, b, terrain } = input
  const { earthKm = RADIO_EARTH_KM, clearance = 0.6, nearFieldKm = 0.1 } = opts
  const km = gcDistance(a, b)
  const { heights, stepKm, endHeight } = terrain
  const ground = heights[0]
  if (!(km > 0) || !(stepKm > 0) || !(input.ghz > 0) || ground === undefined) return undefined
  if (!heights.every(Number.isFinite) || !Number.isFinite(endHeight)) return undefined
  // Up to one step short of B is a whole profile; the slack is for a server's rounding.
  if (Math.abs((heights.length - 1) * stepKm - km) > stepKm * 1.01) return undefined
  const heightA = ground + input.antennaA
  const heightB = endHeight + input.antennaB
  const angles = horizonAngles(heights, stepKm, km, { heightA, heightB, ghz: input.ghz, earthKm, clearance, nearFieldKm })
  if (!Number.isFinite(angles.angleA) || !Number.isFinite(angles.angleB)) return undefined
  return { a, b, heightA, heightB, ...angles, km, bearing: gcBearing(a, b), earthKm }
}

/** Lowest height, m, both stations see, kmA from A and kmB from B. */
export function minAircraftHeight(path: ScatterPath, kmA: number, kmB: number = path.km - kmA): number {
  return Math.max(
    rayHeight(path.heightA, kmA, path.angleA, path.earthKm),
    rayHeight(path.heightB, kmB, path.angleB, path.earthKm),
  )
}

export interface PathPoint extends GeoPoint {
  /** From station A. */
  readonly km: number
  /** Lowest height both stations see here, m. */
  readonly minHeight: number
}

/** Points along the path, both ends included, with the lowest usable aircraft height. */
export function pathPoints(path: ScatterPath, stepKm: number): PathPoint[] {
  const out: PathPoint[] = []
  const point = (km: number): PathPoint => ({
    ...gcDestination(path.a, path.bearing, km),
    km,
    minHeight: minAircraftHeight(path, km),
  })
  for (let i = 0; i * stepKm < path.km; i++) out.push(point(i * stepKm))
  out.push(point(path.km))
  return out
}

// --- aircraft ----------------------------------------------------------------------------

export interface Aircraft extends GeoPoint {
  /** ICAO 24-bit address. */
  readonly hex: string
  readonly call: string
  readonly track: number
  readonly speedKmh: number
  readonly heightM: number
  /** When it was there, unix seconds, on the same clock as `at`. */
  readonly time: number
}

/** 100 = in the path and high enough; 75 = heading for it and high enough; 50 = there or
 *  heading for it, but up to `heightMargin` too low; 0 = no use. */
export type Potential = 100 | 75 | 50 | 0

export interface ScatterLimits {
  /** How far from the path still counts as in it, km. */
  readonly nearKm: number
  /** Highest usable crossing: where more height is needed no aircraft flies, m. */
  readonly maxHeight: number
  /** How much too low still gets 50, m. */
  readonly heightMargin: number
  /** From the path's midpoint, km; undefined = half the path. */
  readonly radiusKm?: number
  /** Older positions are left out, s. */
  readonly maxAgeS: number
}

/** AirScout's limits (its golden tests), and 3 minutes of dead reckoning. */
export const SCATTER_LIMITS: ScatterLimits = { nearKm: 10, maxHeight: 12_200, heightMargin: 1000, maxAgeS: 180 }

export interface AircraftScatter {
  /** Moved to the time of the prediction. */
  readonly aircraft: Aircraft
  readonly potential: Potential
  /** Distance to the nearest point of the path, km. */
  readonly lateralKm: number
  readonly nearest: GeoPoint
  /** Above (+) or below (−) the lowest usable height where it counts (the nearest point
   *  when in the path, else the crossing), m; undefined when it neither is there nor crosses. */
  readonly heightDiff: number | undefined
  /** Where it will cross the path; undefined = it won't within half the path length. */
  readonly crossing: GeoPoint | undefined
  /** Minutes to the crossing, not rounded. */
  readonly minutes: number | undefined
  /** When it can be used, as long as it flies straight on; undefined = no use. */
  readonly window: ScatterWindow | undefined
}

/** The time an aircraft spends in the path (within `nearKm`) and high enough; for potential
 *  50 up to `heightMargin` too low. */
export interface ScatterWindow {
  /** Minutes until it starts, 0 = now. */
  readonly start: number
  /** Minutes it lasts from then (from now, when it has started); up to 60. */
  readonly stay: number
}

interface OnPath {
  readonly at: GeoPoint
  readonly kmA: number
  readonly kmB: number
  /** From the aircraft, km. */
  readonly km: number
}

function onSegment(path: ScatterPath, kmA: number, kmB: number): boolean {
  return Math.abs(kmA + kmB - path.km) <= path.km * 1e-9 + 1e-6
}

/** The path's point nearest to p: the foot of the perpendicular, or the nearer station. */
function nearestOnPath(path: ScatterPath, p: GeoPoint): OnPath {
  const a = toVec(path.a)
  const b = toVec(path.b)
  const n = unit(cross(a, b))
  const q = toVec(p)
  const foot = add(q, scale(n, -dot(q, n)))
  if (dot(foot, foot) > 1e-30) {
    const v = unit(foot)
    const kmA = arcKm(a, v)
    const kmB = arcKm(v, b)
    if (onSegment(path, kmA, kmB)) {
      const at = toPoint(v)
      return { at, kmA, kmB, km: gcDistance(p, at) }
    }
  }
  const toA = gcDistance(p, path.a)
  const toB = gcDistance(p, path.b)
  return toA <= toB ? { at: path.a, kmA: 0, kmB: path.km, km: toA } : { at: path.b, kmA: path.km, kmB: 0, km: toB }
}

/** Where the aircraft will cross the path, ahead of it and within half the path length. */
function crossingAhead(path: ScatterPath, p: GeoPoint, track: number): OnPath | undefined {
  let best: OnPath | undefined
  for (const t of [track, track - 180]) {
    const at = gcIntersection(path.a, path.bearing, p, t)
    if (!at) continue
    const c: OnPath = { at, kmA: gcDistance(path.a, at), kmB: gcDistance(path.b, at), km: gcDistance(p, at) }
    if (!onSegment(path, c.kmA, c.kmB) || c.km > path.km / 2) continue
    if (c.km > 1e-9 && headingGap(gcBearing(p, at), track) > 90) continue // behind it
    if (!best || c.km < best.km) best = c
  }
  return best
}

const WINDOW_STEP_MIN = 0.5 // a 20 km wide path takes a jet well over a minute
const WINDOW_MAX_MIN = 60

/** The window around `peak`, minutes from now, when `usable` holds: in steps to the first
 *  moment it doesn't, then halved to about a second. */
function windowAround(peak: number, usable: (min: number) => boolean): ScatterWindow | undefined {
  if (!usable(peak)) return undefined
  const edge = (dir: 1 | -1, limit: number): number => {
    let inside = peak
    while (inside !== limit) {
      const next = dir > 0 ? Math.min(limit, inside + WINDOW_STEP_MIN) : Math.max(limit, inside - WINDOW_STEP_MIN)
      if (!usable(next)) {
        let outside = next
        while (Math.abs(outside - inside) > 0.02) {
          const mid = (inside + outside) / 2
          if (usable(mid)) inside = mid
          else outside = mid
        }
        return inside
      }
      inside = next
    }
    return limit
  }
  const start = edge(-1, 0)
  return { start, stay: edge(1, peak + WINDOW_MAX_MIN) - start }
}

/** An aircraft moved on to a common moment, with its place as a unit vector. */
export interface MovedAircraft {
  readonly aircraft: Aircraft
  readonly pos: Vec
}

/** For many paths at one moment: the aircraft moved on once, not again for every path. */
export function moveAircraft(aircraft: readonly Aircraft[], at: number, limits: ScatterLimits = SCATTER_LIMITS): MovedAircraft[] {
  const out: MovedAircraft[] = []
  for (const src of aircraft) {
    const age = at - src.time
    if (!(age >= 0 && age <= limits.maxAgeS)) continue
    const now: Aircraft = { ...src, ...advance(src, src.track, (src.speedKmh * age) / 3600), time: at }
    out.push({ aircraft: now, pos: toVec(now) })
  }
  return out
}

/** Those predictScatter() may use on this path: the same circle, a little larger, by one
 *  dot product each. */
export function aircraftNear(path: ScatterPath, moved: readonly MovedAircraft[], limits: ScatterLimits = SCATTER_LIMITS): Aircraft[] {
  const mid = toVec(gcMidpoint(path.a, path.b))
  const least = Math.cos(Math.min(Math.PI, ((limits.radiusKm ?? path.km / 2) + 1) / EARTH_KM))
  const out: Aircraft[] = []
  for (const m of moved) if (dot(mid, m.pos) >= least) out.push(m.aircraft)
  return out
}

/** Every aircraft around the path at the time `at` (unix seconds), also those with
 *  potential 0, in the order given. Positions after `at` are left out: when the clocks can
 *  differ, the caller passes the data source's time. */
export function predictScatter(
  path: ScatterPath,
  aircraft: readonly Aircraft[],
  at: number,
  limits: ScatterLimits = SCATTER_LIMITS,
): AircraftScatter[] {
  const mid = gcMidpoint(path.a, path.b)
  const radius = limits.radiusKm ?? path.km / 2
  const out: AircraftScatter[] = []
  for (const src of aircraft) {
    const age = at - src.time
    if (!(age >= 0 && age <= limits.maxAgeS)) continue
    const now: Aircraft = { ...src, ...advance(src, src.track, (src.speedKmh * age) / 3600), time: at }
    if (!(gcDistance(mid, now) <= radius)) continue

    const near = nearestOnPath(path, now)
    let ahead = crossingAhead(path, now, now.track)
    const along = Math.min(headingGap(now.track, path.bearing), headingGap(now.track, path.bearing + 180)) < 1e-9
    if (!ahead && near.km <= 1e-9 && !along) ahead = { ...near, km: 0 } // right on the path

    const margin = (p: OnPath): number => now.heightM - minAircraftHeight(path, p.kmA, p.kmB)
    let potential: Potential = 0
    let heightDiff: number | undefined
    if (near.km <= limits.nearKm) {
      heightDiff = margin(near)
      if (heightDiff > 0) potential = 100
      else if (now.heightM - heightDiff <= limits.maxHeight && heightDiff > -limits.heightMargin) potential = 50
    } else if (ahead && now.heightM - margin(ahead) <= limits.maxHeight) {
      heightDiff = margin(ahead)
      potential = heightDiff > 0 ? 75 : heightDiff > -limits.heightMargin ? 50 : 0
    }
    const crossing = now.speedKmh > 0 ? ahead : undefined
    const minutes = crossing && (crossing.km / now.speedKmh) * 60
    // The same tests as above, for a later moment.
    const least = potential === 50 ? -limits.heightMargin : 0
    const usable = (min: number): boolean => {
      const p = min === 0 ? now : advance(now, now.track, (now.speedKmh * min) / 60)
      const on = nearestOnPath(path, p)
      return on.km <= limits.nearKm && gcDistance(mid, p) <= radius && margin(on) > least
    }
    const peak = near.km <= limits.nearKm ? 0 : minutes
    const window = potential > 0 && now.speedKmh > 0 && peak !== undefined ? windowAround(peak, usable) : undefined
    out.push({
      aircraft: now,
      potential,
      lateralKm: near.km,
      nearest: near.at,
      heightDiff,
      crossing: crossing?.at,
      minutes,
      window: window && { start: window.start, stay: Math.min(window.stay, WINDOW_MAX_MIN) },
    })
  }
  return out
}

/** Best first: potential, then the start of the window, the longer one of two that start
 *  together (all that are there now), then the time to the crossing (none = last) and the
 *  distance. */
export function compareScatter(x: AircraftScatter, y: AircraftScatter): number {
  return (
    y.potential - x.potential ||
    (x.window?.start ?? 1e6) - (y.window?.start ?? 1e6) ||
    (y.window?.stay ?? 0) - (x.window?.stay ?? 0) ||
    (x.minutes === undefined ? 1 : 0) - (y.minutes === undefined ? 1 : 0) ||
    (x.minutes ?? 0) - (y.minutes ?? 0) ||
    x.lateralKm - y.lateralKm
  )
}
