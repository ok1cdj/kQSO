// WebSocket → TCP relay for the ON4KST chat, so kQSO in a browser can reach it (the
// apps connect directly). One WebSocket = one TCP connection to the fixed target; bytes
// pass both ways unchanged as binary frames. The relay knows nothing of the protocol:
// the client logs in, answers CK| and asks /SHUSER itself.
//
// Content is never logged — the LOGINC line carries the user's password. Only
// connect / close, the client IP and byte counts.
//
// Environment:
//   PORT            listen port (default 8787)
//   HOST            listen address (default all; 127.0.0.1 behind Caddy on the same host)
//   ORIGINS         allowed Origin headers, comma separated (default https://kqso.ok1cdj.com)
//   PER_IP          connections per client IP (default 6)
//   MAX_CONN        connections in total (default 200)
//   IDLE_MS         close when ON4KST sends nothing this long (default 300000 = 5 min)
//   TRUST_PROXY=1   take the client IP from X-Forwarded-For (behind Caddy)
//   DEV=1           also allow http://localhost:* and serve test.html at /

import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { WebSocketServer } from 'ws'

const TARGET_HOST = 'www.on4kst.org'
const TARGET_PORT = 23001

const PORT = Number(process.env.PORT ?? 8787)
const HOST = process.env.HOST || undefined
const DEV = process.env.DEV === '1'
const ORIGINS = (process.env.ORIGINS ?? 'https://kqso.ok1cdj.com').split(',').map((s) => s.trim()).filter(Boolean)
const PER_IP = Number(process.env.PER_IP ?? 6)
const MAX_CONN = Number(process.env.MAX_CONN ?? 200)
const IDLE_MS = Number(process.env.IDLE_MS ?? 300_000)
const TRUST_PROXY = process.env.TRUST_PROXY === '1'

const perIp = new Map() // ip → open connections
let open = 0
let seq = 0

const log = (...a) => console.log(new Date().toISOString(), ...a)

function originAllowed(origin) {
  if (!origin) return false
  if (ORIGINS.includes(origin)) return true
  return DEV && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const fwd = req.headers['x-forwarded-for']
    if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim()
  }
  return req.socket.remoteAddress ?? '?'
}

const http = createServer(async (req, res) => {
  if (DEV && (req.url === '/' || req.url === '/test.html')) {
    try {
      const html = await readFile(new URL('./test.html', import.meta.url))
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
    } catch {
      res.writeHead(500).end()
    }
    return
  }
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' }).end(`ok ${open}\n`)
    return
  }
  res.writeHead(404).end()
})

const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 })

http.on('upgrade', (req, socket, head) => {
  const ip = clientIp(req)
  const reject = (code, why) => {
    log('reject', ip, why)
    socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`)
  }
  if (new URL(req.url ?? '/', 'http://x').pathname !== '/kst') return reject('404 Not Found', 'path')
  if (!originAllowed(req.headers.origin)) return reject('403 Forbidden', `origin ${req.headers.origin ?? '-'}`)
  if (open >= MAX_CONN) return reject('503 Service Unavailable', 'full')
  if ((perIp.get(ip) ?? 0) >= PER_IP) return reject('429 Too Many Requests', 'per-ip')
  wss.handleUpgrade(req, socket, head, (ws) => relay(ws, ip))
})

function relay(ws, ip) {
  const id = ++seq
  open++
  perIp.set(ip, (perIp.get(ip) ?? 0) + 1)
  let up = 0 // client → ON4KST bytes
  let down = 0
  let closed = false
  log('open', id, ip, `(${open} open)`)

  const tcp = connect({ host: TARGET_HOST, port: TARGET_PORT })
  tcp.setNoDelay(true)
  tcp.setTimeout(IDLE_MS)

  const close = (why) => {
    if (closed) return
    closed = true
    open--
    const n = (perIp.get(ip) ?? 1) - 1
    if (n > 0) perIp.set(ip, n)
    else perIp.delete(ip)
    tcp.destroy()
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(1000, why.slice(0, 100))
    log('close', id, ip, why, `up=${up} down=${down}`, `(${open} open)`)
  }

  tcp.on('data', (buf) => {
    down += buf.length
    if (ws.readyState === ws.OPEN) ws.send(buf, { binary: true })
  })
  tcp.on('timeout', () => close('idle'))
  tcp.on('error', (e) => close(`tcp ${e.code ?? 'error'}`))
  tcp.on('close', () => close('tcp closed'))

  ws.on('message', (data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    up += buf.length
    tcp.write(buf)
  })
  ws.on('close', () => close('ws closed'))
  ws.on('error', () => close('ws error'))
}

http.listen(PORT, HOST, () => {
  log(`kst relay on ${HOST ?? ''}:${PORT} → ${TARGET_HOST}:${TARGET_PORT}`, DEV ? '(DEV: test page at /)' : '', 'origins', ORIGINS.join(' '))
})
