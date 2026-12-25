// Terrain profiles from 1° × 1° tiles in the SRTM3 .hgt layout: 1201 × 1201 big-endian
// int16 metres, north-west corner first, edges shared with the neighbours. tools/tiles.sh
// makes them from Copernicus GLO-90. An empty file = the whole square is sea; a missing
// one = not installed, and then there is no profile (never a flat one).

import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

const N = 1201
const BYTES = N * N * 2
const VOID = -32768
const EARTH_KM = 6371 // as in web/src/core/airscatter.ts
const FINE_KM = 0.09 // the tiles' resolution
const RAD = Math.PI / 180

/** Centre of a 6-character locator. A 4-character one is ±50 km: no profile from that. */
export function locatorCenter(s) {
  const g = typeof s === 'string' ? s.toUpperCase() : ''
  if (!/^[A-R]{2}\d{2}[A-X]{2}$/.test(g)) return undefined
  const c = (i) => g.charCodeAt(i) - 65
  return {
    lat: c(1) * 10 - 90 + Number(g[3]) + (c(5) + 0.5) / 24,
    lon: c(0) * 20 - 180 + Number(g[2]) * 2 + (c(4) + 0.5) / 12,
  }
}

export function distanceKm(p, q) {
  const s1 = Math.sin(((q.lat - p.lat) * RAD) / 2)
  const s2 = Math.sin(((q.lon - p.lon) * RAD) / 2)
  const a = Math.min(1, s1 * s1 + s2 * s2 * Math.cos(p.lat * RAD) * Math.cos(q.lat * RAD))
  return EARTH_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

export function tileName(lat, lon) {
  const pad = (n, w) => String(Math.abs(n)).padStart(w, '0')
  return `${lat < 0 ? 'S' : 'N'}${pad(lat, 2)}${lon < 0 ? 'W' : 'E'}${pad(lon, 3)}.hgt`
}

export class NoTerrain extends Error {}

export class Terrain {
  /** @param keep tiles in memory, 2.9 MB each */
  constructor(dir, keep = 16) {
    this.dir = dir
    this.keep = keep
    this.tiles = new Map() // name → Buffer, least recently used first
  }

  /** Names of the installed tiles with a wrong size (a copy that was cut short). */
  async damaged() {
    const names = (await readdir(this.dir).catch(() => [])).filter((n) => n.endsWith('.hgt'))
    const sizes = await Promise.all(names.map((n) => stat(join(this.dir, n)).then((s) => s.size)))
    return names.filter((_, i) => sizes[i] !== 0 && sizes[i] !== BYTES)
  }

  async tile(lat, lon) {
    const name = tileName(lat, lon)
    let buf = this.tiles.get(name)
    if (buf) this.tiles.delete(name)
    else {
      try {
        buf = await readFile(join(this.dir, name))
      } catch (e) {
        if (e.code === 'ENOENT') throw new NoTerrain(name)
        throw e
      }
      if (buf.length !== 0 && buf.length !== BYTES) throw new Error(`${name}: ${buf.length} bytes`)
    }
    this.tiles.set(name, buf)
    if (this.tiles.size > this.keep) this.tiles.delete(this.tiles.keys().next().value)
    return buf
  }

  /** Height, m, interpolated between the four points around. */
  async height(p) {
    const lat0 = Math.min(89, Math.floor(p.lat))
    const lon0 = Math.min(179, Math.floor(p.lon))
    const buf = await this.tile(lat0, lon0)
    if (buf.length === 0) return 0
    const y = (1 - (p.lat - lat0)) * (N - 1)
    const x = (p.lon - lon0) * (N - 1)
    const row = Math.min(N - 2, Math.floor(y))
    const col = Math.min(N - 2, Math.floor(x))
    const at = (r, c) => {
      const h = buf.readInt16BE((r * N + c) * 2)
      if (h === VOID) throw new NoTerrain('void')
      return h
    }
    const [fy, fx] = [y - row, x - col]
    return (
      (at(row, col) * (1 - fx) + at(row, col + 1) * fx) * (1 - fy) +
      (at(row + 1, col) * (1 - fx) + at(row + 1, col + 1) * fx) * fy
    )
  }

  /** Heights every stepKm from a. The first is the ground at a, endHeight the ground at b;
   *  the others are the highest ground within half a step, so that a ridge between two
   *  samples is not missed. */
  async profile(a, b, stepKm) {
    const km = distanceKm(a, b)
    const angle = km / EARTH_KM
    const at = (d) => {
      // Spherical interpolation from a to b.
      const f = d / km
      const k1 = Math.sin((1 - f) * angle) / Math.sin(angle)
      const k2 = Math.sin(f * angle) / Math.sin(angle)
      const v = (p) => [Math.cos(p.lat * RAD) * Math.cos(p.lon * RAD), Math.cos(p.lat * RAD) * Math.sin(p.lon * RAD), Math.sin(p.lat * RAD)]
      const [p, q] = [v(a), v(b)]
      const [x, y, z] = [0, 1, 2].map((i) => k1 * p[i] + k2 * q[i])
      return { lat: Math.atan2(z, Math.hypot(x, y)) / RAD, lon: Math.atan2(y, x) / RAD }
    }
    const heights = [Math.round(await this.height(a))]
    const parts = Math.max(1, Math.ceil(stepKm / 2 / FINE_KM))
    for (let i = 1; i * stepKm <= km; i++) {
      let top = -Infinity
      for (let j = -parts; j <= parts; j++) {
        const d = i * stepKm + (j / parts) * (stepKm / 2)
        if (d <= km) top = Math.max(top, await this.height(at(d)))
      }
      heights.push(Math.round(top))
    }
    return { km: Math.round(km * 1000) / 1000, stepKm, heights, endHeight: Math.round(await this.height(b)) }
  }
}
