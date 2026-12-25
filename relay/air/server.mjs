// Data for the aircraft scatter prediction in kQSO: aircraft positions from one shared
// ADS-B snapshot and terrain profiles. The prediction itself runs in the app
// (web/src/core/airscatter.ts). Separate from relay/kst on purpose: this one can fail or be
// off without touching the chat.
//
//   GET /planes?bbox=west,south,east,north        aircraft in the box
//   GET /profile?from=JO70FD&to=JN88ND&step=0.5   ground heights along the path
//   GET /health
//
// Logged: once a minute the counts, and the feed's failures. Never what was asked for (the
// locators say who is talking to whom), nor the IPs.
//
// Environment:
//   PORT, HOST      listen port (default 8788) and address (default all)
//   ORIGINS         allowed Origin headers, comma separated (default: web, Android, iOS)
//   TRUST_PROXY=1   take the client IP from X-Forwarded-For (behind Caddy on the same host)
//   PER_MIN         requests per client IP per minute, IPv6 per /64 (default 120)
//   FEED_URL        {lat} {lon} {radius} are replaced (default adsb.lol)
//   FEED_KEY        sent as x-api-key
//   FEED_AGENT      User-Agent for the feed
//   AREAS           circles "lat,lon,radius NM", separated by ; (default 50,15,250). Each one
//                   is a request per poll.
//   POLL_MS         at most one poll of the feed per this (default 60000)
//   STALE_MS        no aircraft rather than older ones than this (default 110000: with the
//                   app's 60 s between requests still under its 180 s for one position)
//   TILES           folder with the terrain tiles (default /tiles)
//   DEV=1           also allow http://localhost:* and LAN origins

import { createServer } from 'node:http'
import { isIPv6 } from 'node:net'
import { PlaneFeed, covered, numbers, parseBbox } from './planes.mjs'
import { NoTerrain, Terrain, distanceKm, locatorCenter } from './terrain.mjs'

const env = process.env
const PORT = Number(env.PORT ?? 8788)
const HOST = env.HOST || undefined
const DEV = env.DEV === '1'
const ORIGINS = (env.ORIGINS ?? 'https://kqso.ok1cdj.com,https://appassets.androidplatform.net,kqso://app')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
const TRUST_PROXY = env.TRUST_PROXY === '1'
const PER_MIN = Number(env.PER_MIN ?? 120)
const MAX_KM = 1000
const STEPS = [0.25, 0.5, 1]
const MAX_WAITING = 50 // profiles in the queue
const MAX_WAITING_IP = 10 // of them for one client (kQSO asks for one or two at a time)
const MAX_PROFILES = 500 // finished ones kept

const log = (...a) => console.log(new Date().toISOString(), ...a)

const areas = (env.AREAS ?? '50,15,250').split(';').map((s) => {
  const v = numbers(s, 3)
  if (!v || Math.abs(v[0]) > 85 || Math.abs(v[1]) > 180 || !(v[2] > 0 && v[2] <= 250)) {
    console.error(`AREAS: "${s}" is not lat,lon,radius (up to 250 NM)`)
    process.exit(1)
  }
  return { lat: v[0], lon: v[1], radius: v[2] }
})

const feed = new PlaneFeed({
  url: env.FEED_URL || 'https://api.adsb.lol/v2/point/{lat}/{lon}/{radius}',
  areas,
  pollMs: Number(env.POLL_MS ?? 60_000),
  staleMs: Number(env.STALE_MS ?? 110_000),
  timeoutMs: 10_000,
  headers: { 'user-agent': env.FEED_AGENT || 'air-relay', ...(env.FEED_KEY ? { 'x-api-key': env.FEED_KEY } : {}) },
  log,
})
const terrain = new Terrain(env.TILES || '/tiles')

// --- who may ask (originAllowed, clientIp and ipKey as in relay/kst/server.mjs) -----------

const DEV_ORIGIN =
  /^http:\/\/(localhost|\[::1\]|127\.0\.0\.1|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|[a-z0-9-]+\.local)(:\d+)?$/

function originAllowed(origin) {
  if (!origin) return false
  if (ORIGINS.includes(origin)) return true
  return DEV && DEV_ORIGIN.test(origin)
}

function clientIp(req) {
  if (TRUST_PROXY) {
    // The last entry is the one Caddy added; earlier ones could be forged.
    const fwd = req.headers['x-forwarded-for']
    if (typeof fwd === 'string' && fwd) return fwd.split(',').at(-1).trim()
  }
  return req.socket.remoteAddress ?? '?'
}

/** Key for the per-IP limit: an IPv6 customer has at least a /64, so that counts as one. */
function ipKey(ip) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (mapped) return mapped[1]
  if (!isIPv6(ip)) return ip
  const [head, tail] = new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1).split('::')
  const groups = head ? head.split(':') : []
  if (tail !== undefined) {
    const end = tail ? tail.split(':') : []
    while (groups.length + end.length < 8) groups.push('0')
    groups.push(...end)
  }
  return `${groups.slice(0, 4).join(':')}::/64`
}

let perIp = new Map() // ipKey → requests in this minute
let count = { planes: 0, profiles: 0, rejected: 0 }

function overLimit(req) {
  const key = ipKey(clientIp(req))
  const n = (perIp.get(key) ?? 0) + 1
  perIp.set(key, n)
  return n > PER_MIN
}

let loggedPolls = 0
setInterval(() => {
  if (perIp.size > 0) {
    log(`clients=${perIp.size} planes=${count.planes} profiles=${count.profiles} rejected=${count.rejected} polls=${feed.polls - loggedPolls} aircraft=${feed.planes.length}`)
  }
  loggedPolls = feed.polls
  perIp = new Map()
  count = { planes: 0, profiles: 0, rejected: 0 }
}, 60_000).unref()

// --- answers --------------------------------------------------------------------------------

/** An answer other than 200, for the handlers to throw. */
class Refuse extends Error {
  constructor(status, message, headers = {}) {
    super(message)
    this.status = status
    this.headers = headers
  }
}

const circles = areas.map((a) => ({ lat: a.lat, lon: a.lon, radiusKm: Math.round(a.radius * 1.852) }))

async function planes(query) {
  const bbox = parseBbox(query.get('bbox'))
  if (!bbox) throw new Refuse(400, 'bbox=west,south,east,north, up to 40 x 20 degrees')
  if (!covered(bbox, areas)) throw new Refuse(400, 'outside the covered area')
  const list = await feed.snapshot()
  if (!list) throw new Refuse(503, 'no aircraft data', { 'retry-after': '60' })
  count.planes++
  const inside = list.filter((p) => p.lat >= bbox.south && p.lat <= bbox.north && p.lon >= bbox.west && p.lon <= bbox.east)
  // time: the positions' clock; the app's own may be off. areas: outside them "no aircraft"
  // means nothing.
  return { body: JSON.stringify({ time: Math.round(feed.time * 10) / 10, areas: circles, planes: inside }), cache: 'no-store' }
}

const profiles = new Map() // key → JSON, least recently used first
const working = new Map() // key → promise
let queue = Promise.resolve() // one at a time, so memory and CPU stay bounded

const waiting = new Map() // ipKey → its requests waiting for a profile

async function profile(query, client) {
  const [from, to] = [query.get('from')?.toUpperCase(), query.get('to')?.toUpperCase()]
  const [a, b] = [locatorCenter(from), locatorCenter(to)]
  if (!a || !b) throw new Refuse(400, 'from and to: 6-character locators')
  const step = Number(query.get('step') ?? 0.5)
  if (!STEPS.includes(step)) throw new Refuse(400, `step: ${STEPS.join(', ')} km`)
  const km = distanceKm(a, b)
  if (km < step || km > MAX_KM) throw new Refuse(400, `the path must have up to ${MAX_KM} km`)

  const key = `${from} ${to} ${step}`
  let body = profiles.get(key)
  if (body) profiles.delete(key)
  else {
    const mine = waiting.get(client) ?? 0
    if (mine >= MAX_WAITING_IP) throw new Refuse(503, 'busy', { 'retry-after': '10' })
    let job = working.get(key)
    if (!job) {
      if (working.size >= MAX_WAITING) throw new Refuse(503, 'busy', { 'retry-after': '10' })
      job = queue.then(async () => JSON.stringify(await terrain.profile(a, b, step)))
      working.set(key, job)
      const done = () => working.delete(key)
      queue = job.then(done, done)
    }
    waiting.set(client, mine + 1)
    try {
      body = await job
    } catch (e) {
      if (e instanceof NoTerrain) throw new Refuse(404, 'no terrain data on the path')
      throw e
    } finally {
      const left = waiting.get(client) - 1
      if (left > 0) waiting.set(client, left)
      else waiting.delete(client)
    }
  }
  profiles.set(key, body)
  if (profiles.size > MAX_PROFILES) profiles.delete(profiles.keys().next().value)
  count.profiles++
  return { body, cache: 'private, max-age=604800' }
}

const routes = { '/planes': planes, '/profile': profile }

const http = createServer(async (req, res) => {
  // No new URL() on what comes from outside: it throws on paths like //
  const [path, ...rest] = (req.url ?? '').split('?')
  if (path === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n')
    return
  }
  const origin = req.headers.origin
  const cors = originAllowed(origin) ? { 'access-control-allow-origin': origin, 'access-control-max-age': '86400' } : {}
  const send = (status, body, headers = {}) =>
    res.writeHead(status, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff', vary: 'Origin', ...cors, ...headers }).end(body)
  try {
    if (overLimit(req)) throw new Refuse(429, 'too many requests', { 'retry-after': '60' })
    if (!cors['access-control-allow-origin']) throw new Refuse(403, 'origin')
    const route = Object.hasOwn(routes, path) ? routes[path] : undefined
    if (!route) throw new Refuse(404, 'not found')
    if (req.method !== 'GET') throw new Refuse(405, 'GET only', { allow: 'GET' })
    const { body, cache } = await route(new URLSearchParams(rest.join('?')), ipKey(clientIp(req)))
    send(200, body, { 'cache-control': cache })
  } catch (e) {
    count.rejected++
    // No message: a damaged tile's name would tell where the path went. Those are listed at start.
    if (!(e instanceof Refuse)) log('error:', e.code ?? e.name)
    if (e instanceof Refuse) send(e.status, JSON.stringify({ error: e.message }), { 'cache-control': 'no-store', ...e.headers })
    else send(500, '{"error":"internal"}', { 'cache-control': 'no-store' })
  }
})
http.maxConnections = 500
http.requestTimeout = 15_000

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    log(sig)
    http.close()
    setTimeout(() => process.exit(0), 500).unref()
  })
}

for (const name of await terrain.damaged()) log('damaged terrain tile:', name)

http.listen(PORT, HOST, () => {
  log(`air relay on ${HOST ?? ''}:${PORT}, areas ${areas.map((a) => `${a.lat},${a.lon},${a.radius}`).join('; ')}`, DEV ? '(DEV)' : '', 'origins', ORIGINS.join(' '))
})
