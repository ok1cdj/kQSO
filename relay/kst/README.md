# ON4KST relay (WebSocket → TCP)

kQSO in a browser cannot open TCP, so the web version reaches the ON4KST chat
(`www.on4kst.org:23001`) through this relay. The Android / iOS apps connect directly.

- One WebSocket on `/kst` = one TCP connection to the fixed target. There's no target
  parameter, so it can't be used as an open proxy.
- Bytes pass through unchanged. The client logs in (`LOGINC`), answers `CK|` and asks
  for `/SHUSER`.
- **Content is never logged**, because `LOGINC` carries the password. Only open/close,
  the IP and byte counts are logged.
- Origin allow-list, connections per IP and in total, and an idle timeout. See the
  header of `server.mjs` for the environment variables.

## Test locally (PoC)

```sh
cd relay/kst
npm install
DEV=1 node server.mjs      # http://localhost:8787/ — test page, up to 4 logins
```

The test page (`test.html`, served only with `DEV=1`) shows, per login:
- the station list built from the pushed frames (`UA0` / `UA5` / `UM3` / `US4` / `UR6`);
  port 23001 has no list command, so there's no polling;
- the list size next to the `UE` frame (that number counts registered users, not online);
- new stations highlighted;
- the messages, with sending (`@CALL text` → `/CQ CALL text`);
- copyable text outputs.

## Deploy (VPS, Caddy on the host)

1. DNS: an `A` record (and `AAAA` if any) `kst.kqso.ok1cdj.com` → the VPS.
2. On the VPS, in a copy of `relay/kst/`:
   ```sh
   docker compose up -d --build
   docker compose ps          # healthy
   curl -s 127.0.0.1:3010/health
   ```
3. Add the `Caddyfile.example` block to the Caddyfile, then `sudo systemctl reload caddy`.
4. Check from outside: `curl -s https://kst.kqso.ok1cdj.com/health` → `ok 0`.

Hardening in `docker-compose.yml`:
- non-root, read-only filesystem, `cap_drop: ALL`, `no-new-privileges`;
- memory and pids limits;
- port only on `127.0.0.1`;
- its own network, no volumes.

Optional egress firewall: allow only `www.on4kst.org:23001` and DNS from the container.

Relay behaviour:
- WebSocket ping every 30 s; no pong → the ON4KST connection is closed, so no ghost
  stations stay in the chat;
- at most 10 new connections per IP per minute (IPv6: per /64, as for the other IP limits);
- at most 64 KB queued per direction: a client flooding ON4KST is cut off, a slow browser
  pauses the ON4KST side;
- `docker stop` closes every relay cleanly.
