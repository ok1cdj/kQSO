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
- `/SHUSER` sent 1 s after login and every 5 min (as in Tučňák), with its raw answer
  and a comparison against the list;
- new stations highlighted;
- the messages, with sending (`@CALL text` → `/CQ CALL text`).
