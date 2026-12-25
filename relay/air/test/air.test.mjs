// The service against a fake feed and made-up tiles, all on localhost.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { covered, normalize, parseBbox } from '../planes.mjs'
import { Terrain, distanceKm, locatorCenter, tileName } from '../terrain.mjs'

const ORIGIN = 'https://kqso.ok1cdj.com'
const BOX = 'bbox=5,45,25,55'
const NOW = 1_800_000_000 // the feed's clock, not ours
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const AC = { hex: '3c6400', flight: 'DLH1  ', lat: 50.12345, lon: 14.5, track: 91.26, gs: 450, alt_baro: 35000, alt_geom: 36000, seen_pos: 2.5 }

let dir
let fake
let hits = [] // what the feed was asked
let mode = 'ok'
const kids = []
let port = 18790

/** A tile whose height is f(row, col). */
function tile(f) {
  const b = Buffer.alloc(1201 * 1201 * 2)
  for (let r = 0; r < 1201; r++) for (let c = 0; c < 1201; c++) b.writeInt16BE(f(r, c), (r * 1201 + c) * 2)
  return b
}

async function start(env = {}) {
  const p = ++port
  const kid = spawn('node', [new URL('../server.mjs', import.meta.url).pathname], {
    env: {
      PATH: process.env.PATH, PORT: p, HOST: '127.0.0.1', TILES: dir, TRUST_PROXY: '1', POLL_MS: '60000',
      FEED_URL: `http://127.0.0.1:${fake.address().port}/v2/point/{lat}/{lon}/{radius}`, ...env,
    },
  })
  kids.push(kid)
  const s = { out: '', kid, port: p }
  kid.stdout.on('data', (d) => (s.out += d))
  kid.stderr.on('data', (d) => (s.out += d))
  for (let i = 0; i < 100 && !s.out.includes('air relay on'); i++) await sleep(20)
  s.get = (path, headers = {}, method = 'GET') =>
    fetch(`http://127.0.0.1:${p}${path}`, { method, headers: { origin: ORIGIN, 'x-forwarded-for': '1.1.1.1', ...headers } })
  return s
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'air-'))
  await writeFile(join(dir, 'N50E014.hgt'), tile((r, c) => (c === 600 ? 900 : 300))) // a ridge along 14.5° E
  await writeFile(join(dir, 'N50E015.hgt'), '') // sea
  await writeFile(join(dir, 'N50E017.hgt'), tile(() => -32768))
  fake = createServer((req, res) => {
    hits.push({ url: req.url, key: req.headers['x-api-key'] })
    if (mode === 'down') return res.writeHead(500).end()
    if (mode === 'quota') return res.writeHead(429, { 'retry-after': '3600' }).end()
    if (mode === 'empty') return res.end(JSON.stringify({ now: NOW * 1000, ac: [] }))
    if (mode === 'hang') return
    if (mode === 'junk') return res.end('<html>')
    setTimeout(() => res.end(JSON.stringify({ now: NOW * 1000, ac: [AC, { ...AC, hex: 'far', lat: 58 }, { ...AC, hex: 'gnd', alt_baro: 'ground' }] })), 50)
  })
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
})
after(async () => {
  for (const k of kids) k.kill()
  fake.close()
  await rm(dir, { recursive: true })
})
const reset = (m = 'ok') => {
  hits = []
  mode = m
}

test('aircraft: units, the position time, and what is left out', () => {
  assert.deepEqual(normalize(AC, NOW), { hex: '3c6400', call: 'DLH1', lat: 50.1235, lon: 14.5, track: 91.3, speedKmh: 833, heightM: 10973, time: NOW - 2.5 })
  assert.equal(normalize({ ...AC, alt_geom: undefined }, NOW).heightM, 10668) // pressure height when there is no other
  for (const bad of [{ alt_baro: 'ground' }, { alt_baro: undefined, alt_geom: undefined }, { track: undefined }, { gs: null }, { lat: 'x' }, { hex: 1 }, { lat: 91 }]) {
    assert.equal(normalize({ ...AC, ...bad }, NOW), undefined, JSON.stringify(bad))
  }
  assert.equal(normalize(null, NOW), undefined)
})

test('bbox', () => {
  assert.deepEqual(parseBbox('5,45,25,55'), { west: 5, south: 45, east: 25, north: 55 })
  for (const s of [null, '', '1,2,3', '5,45,25,55,1', '25,45,5,55', '5,55,25,45', 'a,b,c,d', '-30,45,25,55', '5,30,25,55', '5,45,25,NaN', '5,45,25,1e1', '5,80,25,95']) {
    assert.equal(parseBbox(s), undefined, String(s))
  }
  const areas = [{ lat: 50, lon: 15, radius: 250 }]
  assert.ok(covered(parseBbox('14,49,15,50'), areas))
  assert.ok(!covered(parseBbox('-10,36,0,40'), areas))
})

test('many clients, one request to the feed', async () => {
  reset()
  const s = await start({ FEED_KEY: 'k1' })
  const all = await Promise.all(Array.from({ length: 50 }, (_, i) => s.get(`/planes?${BOX}`, { 'x-forwarded-for': `10.0.0.${i}` })))
  for (const r of all) assert.equal(r.status, 200)
  const body = await all[0].json()
  assert.deepEqual(body.planes.map((p) => p.hex), ['3c6400'])
  assert.ok(Math.abs(body.time - NOW) < 3) // the feed's clock
  assert.deepEqual(body.areas, [{ lat: 50, lon: 15, radiusKm: 463 }])
  await s.get(`/planes?${BOX}`)
  assert.deepEqual(hits, [{ url: '/v2/point/50/15/250', key: 'k1' }])
  assert.equal(all[0].headers.get('cache-control'), 'no-store')
})

test('nobody asking = the feed is not asked; two areas = two requests, each aircraft once', async () => {
  reset()
  const s = await start({ AREAS: '50,15,250;48,8,200', POLL_MS: '100' })
  await sleep(400)
  assert.equal(hits.length, 0)
  const { planes } = await (await s.get(`/planes?${BOX}`)).json()
  assert.equal(planes.length, 1)
  assert.deepEqual(hits.map((h) => h.url).sort(), ['/v2/point/48/8/200', '/v2/point/50/15/250'])
})

test('feed down: the last aircraft for a while, then 503, then back', async () => {
  reset()
  const s = await start({ POLL_MS: '100', STALE_MS: '600' })
  assert.equal((await s.get(`/planes?${BOX}`)).status, 200)
  mode = 'down'
  await sleep(150)
  assert.equal((await s.get(`/planes?${BOX}`)).status, 200)
  await sleep(600)
  mode = 'junk'
  const r = await s.get(`/planes?${BOX}`)
  assert.equal(r.status, 503)
  assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN) // the app can read why
  mode = 'ok'
  await sleep(150)
  assert.equal((await s.get(`/planes?${BOX}`)).status, 200)
})

test('an empty feed is a failure; a hanging one does not hold up the last aircraft', async () => {
  reset()
  const s = await start({ POLL_MS: '100' })
  assert.equal((await s.get(`/planes?${BOX}`)).status, 200)
  await sleep(120)
  mode = 'empty'
  assert.equal((await (await s.get(`/planes?${BOX}`)).json()).planes.length, 1)
  await sleep(120)
  mode = 'hang'
  const t = performance.now()
  assert.equal((await (await s.get(`/planes?${BOX}`)).json()).planes.length, 1)
  assert.ok(performance.now() - t < 4000)
  const fresh = await start()
  mode = 'empty'
  assert.equal((await fresh.get(`/planes?${BOX}`)).status, 503)
})

test('one client cannot fill the queue for profiles', async () => {
  const s = await start()
  const ask = (i, ip) => s.get(`/profile?from=JO70A${String.fromCharCode(65 + (i % 24))}&to=JO70X${String.fromCharCode(65 + Math.floor(i / 24))}&step=0.25`, { 'x-forwarded-for': ip })
  const all = await Promise.all([...Array.from({ length: 40 }, (_, i) => ask(i, '1.2.3.4')), ask(41, '5.6.7.8')])
  const codes = all.map((r) => r.status)
  assert.equal(codes.pop(), 200)
  assert.ok(codes.filter((c) => c === 200).length >= 10 && codes.includes(503), codes.join())
  assert.equal((await ask(45, '1.2.3.4')).status, 200) // its places are free again
})

test('a damaged tile: named at start, not when somebody asks', async () => {
  const bad = await mkdtemp(join(tmpdir(), 'air-bad-'))
  await writeFile(join(bad, 'N50E014.hgt'), Buffer.alloc(1000))
  const s = await start({ TILES: bad })
  assert.match(s.out, /damaged terrain tile: N50E014/)
  const before = s.out.length
  assert.equal((await s.get('/profile?from=JO70AM&to=JO70BM')).status, 500)
  await sleep(50)
  assert.match(s.out.slice(before), /error:/)
  assert.doesNotMatch(s.out.slice(before), /N50|JO70/)
  await rm(bad, { recursive: true })
})

test('feed quota used up: no more requests until Retry-After', async () => {
  reset('quota')
  const s = await start({ POLL_MS: '50' })
  for (let i = 0; i < 5; i++) {
    assert.equal((await s.get(`/planes?${BOX}`)).status, 503)
    await sleep(70)
  }
  assert.equal(hits.length, 1)
})

test('bad queries get 400 and never reach the feed', async () => {
  reset()
  const s = await start()
  for (const q of ['', '?bbox=', '?bbox=1,2,3', '?bbox=-10,36,0,40', '?bbox=-60,30,60,80', '?bbox=%ZZ', '?bbox=5,45,25,55,']) {
    assert.equal((await s.get(`/planes${q}`)).status, 400, q)
  }
  for (const q of ['', '?from=JO70FD', '?from=JO70&to=JO80AA', '?from=JO70FD&to=JO70FD', '?from=JO70FD&to=RR99XX', '?from=JO70FD&to=JO70XD&step=0.01', '?from=../../etc&to=JO70XD']) {
    assert.equal((await s.get(`/profile${q}`)).status, 400, q)
  }
  assert.equal(hits.length, 0)
})

test('origins, methods and paths', async () => {
  reset()
  const s = await start()
  for (const origin of [ORIGIN, 'https://appassets.androidplatform.net', 'kqso://app']) {
    const r = await s.get(`/planes?${BOX}`, { origin })
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('access-control-allow-origin'), origin)
    assert.equal(r.headers.get('vary'), 'Origin')
  }
  for (const origin of ['https://evil.com', 'null', 'http://localhost:5173', 'https://kqso.ok1cdj.com.evil.com']) {
    const r = await s.get(`/planes?${BOX}`, { origin })
    assert.equal(r.status, 403, origin)
    assert.equal(r.headers.get('access-control-allow-origin'), null)
  }
  assert.equal((await s.get(`/planes?${BOX}`, {}, 'POST')).status, 405)
  for (const p of ['/', '/__proto__', '/constructor', '/planes/']) assert.equal((await s.get(p)).status, 404, p)
  const health = await fetch(`http://127.0.0.1:${s.port}/health`)
  assert.equal(await health.text(), 'ok\n')
  const dev = await start({ DEV: '1' })
  assert.equal((await dev.get(`/planes?${BOX}`, { origin: 'http://192.168.1.10:5173' })).status, 200)
  assert.equal((await dev.get(`/planes?${BOX}`, { origin: 'http://192.168.1.10.evil.com' })).status, 403)
})

test('malformed requests and resets do not end the service', async () => {
  const s = await start()
  const raw = (text, reset) =>
    new Promise((resolve) => {
      const c = connect(s.port, '127.0.0.1', () => {
        c.write(text)
        if (reset) c.resetAndDestroy()
      })
      c.on('error', () => {})
      c.on('close', resolve)
      c.resume()
    })
  for (const path of ['//', '/%', '/planes?%', '/profile??', '*', 'http://x:99999/']) await raw(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)
  await raw('rubbish\r\n\r\n')
  for (let i = 0; i < 50; i++) await raw('GET /planes HTTP/1.1\r\nHost: x\r\n\r\n', true)
  assert.equal(s.kid.exitCode, null)
  assert.equal((await s.get('/health')).status, 200)
})

test('limit per IP, IPv6 per /64, not for the others', async () => {
  const s = await start({ PER_MIN: '5' })
  const ask = async (ip) => (await s.get('/profile', { 'x-forwarded-for': ip })).status
  for (let i = 0; i < 5; i++) assert.equal(await ask(`9.9.9.9, 2001:db8:0:1::${i + 1}`), 400)
  assert.equal(await ask('2001:db8:0:1:ffff::1'), 429)
  assert.equal(await ask('2001:db8:0:2::1'), 400)
  assert.equal(await ask('9.9.9.9'), 400)
})

test('locators and tile names', () => {
  const c = locatorCenter('jo70fd')
  assert.ok(Math.abs(c.lat - 50.14583) < 1e-4 && Math.abs(c.lon - 14.45833) < 1e-4)
  assert.equal(locatorCenter('JO70'), undefined)
  assert.equal(tileName(50, 14), 'N50E014.hgt')
  assert.equal(tileName(-3, -12), 'S03W012.hgt')
})

test('profile: both ends, the ridge between the samples, sea', async () => {
  reset()
  const s = await start()
  const [from, to] = ['JO70AM', 'JO70XM'] // along 50.52° N across 14.5° E
  const r = await s.get(`/profile?from=${from}&to=${to}&step=1`)
  assert.equal(r.status, 200)
  const p = await r.json()
  const km = distanceKm(locatorCenter(from), locatorCenter(to))
  assert.ok(Math.abs(p.km - km) < 0.001)
  assert.equal(p.heights.length, Math.floor(km) + 1) // what airscatter.ts expects
  assert.deepEqual([p.heights[0], p.endHeight], [300, 0]) // 14.04° E on land, 15.96° E in the sea
  // One 60 m wide column 900 m high: seen, though no sample lies on it.
  const top = Math.max(...p.heights)
  assert.ok(top > 500, `ridge ${top}`)
  const ridgeKm = distanceKm(locatorCenter(from), { lat: 50.52, lon: 14.5 })
  assert.ok(Math.abs(p.heights.indexOf(top) - ridgeKm) <= 1)
  assert.equal(hits.length, 0)
})

test('no tile or a hole in it: 404, not a flat profile', async () => {
  const s = await start()
  assert.equal((await s.get('/profile?from=JO70AM&to=JO80XM')).status, 404) // N50E016 is missing
  assert.equal((await s.get('/profile?from=JO80NM&to=JO80XM')).status, 404) // N50E017 is all void
  assert.equal((await s.get('/profile?from=JO70AM&to=JO70XM')).status, 200)
})

test('the log says nothing about who asked for what', async () => {
  const s = await start()
  await s.get('/profile?from=JO70AM&to=JO70XM', { 'x-forwarded-for': '7.7.7.7' })
  await s.get('/planes?bbox=11,48,12,49', { origin: 'https://evil.com' })
  await sleep(50)
  assert.doesNotMatch(s.out, /JO70|7\.7\.7\.7|bbox|evil/)
})

test('interpolation joins neighbouring tiles', async () => {
  const t = new Terrain(dir)
  assert.equal(await t.height({ lat: 50.5, lon: 14.25 }), 300)
  assert.equal(Math.round(await t.height({ lat: 50.5, lon: 14.5 })), 900)
  await assert.rejects(t.height({ lat: 49.5, lon: 14.5 }))
})
