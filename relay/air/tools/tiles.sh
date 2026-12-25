#!/bin/sh
# Terrain tiles for relay/air from Copernicus GLO-90 (public bucket, no login): downloads
# the squares and converts them to 1201 × 1201 .hgt files. Needs curl and GDAL. Run it on
# your own computer, then copy the output folder to the server. Can be started again: done
# squares are skipped.
#
#   tools/tiles.sh SOUTH WEST NORTH EAST OUT_DIR CACHE_DIR
#   tools/tiles.sh 43 0 58 28 tiles ~/glo90      (Central Europe)
#
# A square that is not in the bucket is sea: an empty file.
set -eu
[ $# -eq 6 ] || { sed -n '2,12p' "$0"; exit 1; }
S=$1 W=$2 N=$3 E=$4 OUT=$5 CACHE=$6
BASE=https://copernicus-dem-90m.s3.amazonaws.com
mkdir -p "$OUT" "$CACHE"
# sh has no local variables: fetch uses n, f, t and code, the loop below others.

name() { # lat lon → N50E014
  if [ "$1" -lt 0 ]; then printf 'S%02d' $((-$1)); else printf 'N%02d' "$1"; fi
  if [ "$2" -lt 0 ]; then printf 'W%03d' $((-$2)); else printf 'E%03d' "$2"; fi
}

fetch() { # lat lon: the GeoTIFF into the cache; an empty file when there is none
  n=$(name "$1" "$2")
  f="$CACHE/$n.tif"
  [ -e "$f" ] && return 0
  t="Copernicus_DSM_COG_30_$(echo "$n" | sed -E 's/^(...)(....)$/\1_00_\2_00/')_DEM"
  code=$(curl -sS --retry 5 --retry-all-errors -m 300 -o "$f.part" -w '%{http_code}' "$BASE/$t/$t.tif")
  case $code in
    200) mv "$f.part" "$f" ;;
    404) rm -f "$f.part"; : > "$f" ;;
    *) rm -f "$f.part"; echo "$t: HTTP $code" >&2; exit 1 ;;
  esac
}

lat=$S
while [ "$lat" -lt "$N" ]; do
  lon=$W
  while [ "$lon" -lt "$E" ]; do
    sq=$(name "$lat" "$lon")
    if [ ! -e "$OUT/$sq.hgt" ]; then
      fetch "$lat" "$lon"
      if [ -s "$CACHE/$sq.tif" ]; then
        # The edges are shared with the neighbours, so those are needed too.
        set --
        for dy in -1 0 1; do
          for dx in -1 0 1; do
            y=$((lat + dy)) x=$((lon + dx))
            fetch "$y" "$x"
            m="$CACHE/$(name "$y" "$x").tif"
            if [ -s "$m" ]; then set -- "$@" "$m"; fi
          done
        done
        tmp="$OUT/.$sq.tif"
        rm -f "$tmp"
        ext=$(awk -v a="$lon" -v b="$lat" 'BEGIN { h = 1 / 2400; printf "%.12f %.12f %.12f %.12f", a - h, b - h, a + 1 + h, b + 1 + h }')
        # shellcheck disable=SC2086
        gdalwarp -q -t_srs EPSG:4326 -te $ext -ts 1201 1201 -r bilinear -ot Int16 \
          --config GTIFF_SRS_SOURCE EPSG "$@" "$tmp"
        # Raw big-endian int16, north-west first = the .hgt layout.
        gdal_translate -q -of ENVI -co INTERLEAVE=BSQ "$tmp" "$OUT/.$sq.raw"
        if grep -q 'byte order = 0' "$OUT/.$sq.hdr"; then
          dd if="$OUT/.$sq.raw" of="$OUT/.$sq.be" conv=swab status=none
        else
          mv "$OUT/.$sq.raw" "$OUT/.$sq.be"
        fi
        mv "$OUT/.$sq.be" "$OUT/$sq.hgt"
        rm -f "$tmp" "$OUT/.$sq".*
      else
        : > "$OUT/$sq.hgt"
      fi
      echo "$sq $(wc -c < "$OUT/$sq.hgt")"
    fi
    lon=$((lon + 1))
  done
  lat=$((lat + 1))
done
