# Aircraft scatter data

What kQSO needs to predict aircraft scatter and can't get by itself: aircraft positions
from one shared ADS-B snapshot, and terrain profiles. The prediction runs in the app
(`web/src/core/airscatter.ts`). Independent of `relay/kst`; kQSO works without it.

| Request | Answer |
|---|---|
| `GET /planes?bbox=west,south,east,north` | `{ time, areas: [{ lat, lon, radiusKm }], planes: [{ hex, call, lat, lon, track, speedKmh, heightM, time }] }` |
| `GET /profile?from=JO70FD&to=JN88ND&step=0.5` | `{ km, stepKm, heights, endHeight }`, m above sea level |
| `GET /health` | `ok` |

- `time` is the feed's clock, unix seconds: predict for that time, the device's may be off.
- `areas`: the circles the aircraft come from; outside them an empty answer means nothing.
- The feed is asked only when somebody wants aircraft, and at most once per `POLL_MS`.
- `heights[0]` and `endHeight` are the ground at the stations; each height between is the
  highest ground within half a step, so a ridge between two samples isn't missed.
- No terrain tile = 404, never a flat profile. 400 = bad query, 429 = too many requests,
  503 = no recent aircraft data.
- The log has only counts, no IPs and no locators; Caddy's log too, with the whole
  `Caddyfile.example` (its error log would have both).

Environment variables: see the header of `server.mjs`.

## Data and licences

- **Aircraft:** [adsb.lol](https://www.adsb.lol), ODbL 1.0. `/planes` is a derived database
  and is offered under the [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) too.
  The app must show the source. Without a key: 500 requests a day per IP, which is 8 hours
  at one a minute; feeding adsb.lol gives 7,200 (`FEED_KEY`).
- **Terrain:** produced using Copernicus WorldDEM-90 © DLR e.V. 2010-2014 and © Airbus
  Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA;
  all rights reserved. The organisations in charge of the Copernicus programme by law or by
  delegation do not incur any liability for any use of the Copernicus WorldDEM-90. It is a
  surface model: forests and buildings are in.

## Terrain tiles

On your own computer (curl and GDAL needed), then copy `tiles/` to the server:

```sh
tools/tiles.sh 43 0 58 28 tiles ~/glo90    # south west north east, output, download cache
```

2.9 MB per square, up to 1.2 GB for this area. Tiles are not in git.

## Test

```sh
npm test                                   # fake feed and made-up tiles, no network
DEV=1 TILES=tiles node server.mjs          # http://localhost:8788
```

## Deploy (VPS, Caddy on the host)

1. DNS: `air.kqso.ok1cdj.com` → the VPS.
2. A copy of `relay/air/` with `tiles/` on the VPS; `FEED_KEY=…` in `.env` if there is a key.
3. ```sh
   docker compose up -d --build
   docker compose ps                       # healthy
   curl -s 127.0.0.1:3011/health
   ```
4. Add `Caddyfile.example` to the Caddyfile (the global block only once, at the top), then
   `caddy validate` and `sudo systemctl reload caddy`.
5. Check from outside: `curl -s https://air.kqso.ok1cdj.com/health` → `ok`.
