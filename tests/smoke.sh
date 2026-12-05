#!/bin/sh
# End-to-end checks against a running server: the API and static files, then
# HTTPS, listen addresses and the client allowlist.
# Usage: tests/smoke.sh [binary]   (default: ./nylm-debug, which has sanitizers)
set -u

BIN=${1:-./nylm-debug}
PORT=18080
TMP=$(mktemp -d)
PID=
FAILED=0
PASSED=0

cleanup() {
    [ -n "$PID" ] && kill "$PID" 2>/dev/null && wait "$PID" 2>/dev/null
    rm -rf "$TMP"
}
trap cleanup EXIT

export NYLM_DATA="$TMP/data" NYLM_PUBLIC=public NYLM_PORT=$PORT
# The server app's settings, as /etc/nylm.conf would have them.
export NYLM_UNITS="docker wg-quick@wg0" \
       NYLM_BACKUP="davis=/srv/davis immich=/srv/immich,/srv/immich-db" \
       NYLM_BACKUP_DIR="$TMP/backups"

# expect STATUS DESCRIPTION curl-args...
expect() {
    want=$1 desc=$2
    shift 2
    got=$(curl -s -o "$TMP/body" -w '%{http_code}' --max-time 10 "$@")
    if [ "$got" = "$want" ]; then
        PASSED=$((PASSED + 1))
    else
        FAILED=$((FAILED + 1))
        echo "FAIL: $desc: want $want, got $got ($(head -c 200 "$TMP/body"))"
    fi
}

# expect_header PATTERN DESCRIPTION curl-args...
expect_header() {
    pattern=$1 desc=$2
    shift 2
    if curl -s -D - -o /dev/null --max-time 10 "$@" | grep -qi "$pattern"; then
        PASSED=$((PASSED + 1))
    else
        FAILED=$((FAILED + 1))
        echo "FAIL: $desc: no header matching '$pattern'"
    fi
}

# expect_body TEXT DESCRIPTION: the last response body contains TEXT.
expect_body() {
    if grep -qF -- "$1" "$TMP/body"; then
        PASSED=$((PASSED + 1))
    else
        FAILED=$((FAILED + 1))
        echo "FAIL: $2: body lacks '$1' ($(head -c 300 "$TMP/body"))"
    fi
}

# start URL [curl-args...]: runs the server, waits until URL answers.
start() {
    url=$1
    shift
    "$BIN" >"$TMP/log" 2>&1 &
    PID=$!
    i=0
    while ! curl -s -o /dev/null "$@" "$url" 2>/dev/null; do
        i=$((i + 1))
        if [ $i -gt 100 ]; then
            echo "server did not start:"; cat "$TMP/log"; exit 1
        fi
        sleep 0.05
    done
}

stop() {
    kill "$PID" && wait "$PID"
    PID=
    if grep -q "AddressSanitizer\|runtime error\|LeakSanitizer" "$TMP/log"; then
        FAILED=$((FAILED + 1))
        echo "FAIL: sanitizer report:"; cat "$TMP/log"
    fi
}

# ---- data folder -----------------------------------------------------------

# refuses DESCRIPTION ENV-ARG [nylm-args...]: nylm, run with one change to its
# environment, exits non-zero with an error about the data folder.
refuses() {
    desc=$1 envarg=$2
    shift 2
    if env "$envarg" "$BIN" "$@" >"$TMP/log" 2>&1 </dev/null; then
        FAILED=$((FAILED + 1)); echo "FAIL: $desc: started anyway"
    elif grep -q "NYLM_DATA\|data folder" "$TMP/log"; then
        PASSED=$((PASSED + 1))
    else
        FAILED=$((FAILED + 1)); echo "FAIL: $desc: unclear error: $(cat "$TMP/log")"
    fi
}
refuses "NYLM_DATA unset"       -uNYLM_DATA
refuses "NYLM_DATA empty"       NYLM_DATA=
refuses "data folder missing"   NYLM_DATA="$TMP/data"
refuses "set-password, missing" NYLM_DATA="$TMP/data" set-password
touch "$TMP/file"
refuses "data folder is a file" NYLM_DATA="$TMP/file"
if [ -e "$TMP/data" ]; then
    FAILED=$((FAILED + 1)); echo "FAIL: a missing data folder was created"
else PASSED=$((PASSED + 1)); fi

# ---- setup ---------------------------------------------------------------

# An empty data folder is a fresh install: each app gets its folder and database.
mkdir "$TMP/data" "$TMP/backups"
echo 'smoke test password' | "$BIN" set-password 2>/dev/null ||
    { echo "set-password failed"; exit 1; }
for f in core/core.db plants/plants.db music/music.db server/server.db; do
    if [ -f "$TMP/data/$f" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $f not created"; fi
done
if [ "$(stat -c %a "$TMP/data/plants")" = 700 ]; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: app folder is not mode 700"; fi

# A music library from the test files: one album (Some Album by Some
# Artist) in two folders, one track with two genres and two titles, files
# that are not music, a file with a music extension that is not audio, a
# hidden folder and a symlink.
M="$TMP/music"
mkdir -p "$M/Artist/Album" "$M/Artist/Multi" "$M/.hidden"
cp tests/data/tagged.mp3 "$M/Artist/Album/01.mp3"
cp tests/data/tagged.flac "$M/Artist/Album/02.FLAC"
cp tests/data/multi.flac "$M/Artist/Multi/01.flac"
cp tests/data/tagged.mp3 "$M/.hidden/hidden.mp3"
echo "not audio" > "$M/Artist/Album/03.mp3"
echo "cover" > "$M/Artist/Album/cover.jpg"
echo "cover" > "$M/Artist/Multi/Cover.JPG"
echo "notes" > "$M/Artist/README"
ln -s "$M/Artist/Album/01.mp3" "$M/Artist/link.mp3"
export NYLM_MUSIC="$M"
# A file changed in the second a scan saw it is read again by the next
# scan: let that second pass first.
sleep 1
MDB="$TMP/data/music/music.db"

# service WANT DESCRIPTION COMMAND [env-args]: `nylm COMMAND` (music-scan,
# music-write) exits with WANT (0 or 1); its output is in $TMP/service.log.
service() {
    want=$1 desc=$2 cmd=$3
    shift 3
    if env "$@" "$BIN" "$cmd" >"$TMP/service.log" 2>&1; then got=0; else got=1; fi
    if [ "$got" = "$want" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $desc: exit $got: $(cat "$TMP/service.log")"; fi
}
# scan_path WANT DESCRIPTION PATH: `nylm music-scan PATH` exits with WANT.
scan_path() {
    if "$BIN" music-scan "$3" >"$TMP/service.log" 2>&1; then got=0; else got=1; fi
    if [ "$got" = "$1" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $2: exit $got: $(cat "$TMP/service.log")"; fi
}
# logged TEXT DESCRIPTION: the last service's output contains TEXT.
logged() {
    if grep -qF -- "$1" "$TMP/service.log"; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $2: $(cat "$TMP/service.log")"; fi
}
# query WANT DESCRIPTION SQL: the music database answers SQL with WANT.
query() {
    got=$(sqlite3 "$MDB" "$3")
    if [ "$got" = "$1" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $2: got '$got', want '$1'"; fi
}
service 1 "music-scan without NYLM_MUSIC" music-scan NYLM_MUSIC=
service 1 "music-scan, NYLM_MUSIC /"      music-scan NYLM_MUSIC=/
service 1 "music-scan, relative"          music-scan NYLM_MUSIC=music
service 1 "music-scan, missing folder"    music-scan NYLM_MUSIC="$TMP/nope"
service 1 "music-write without NYLM_MUSIC" music-write NYLM_MUSIC=
service 0 "music-scan"                    music-scan
logged "4 files, 3 read, 0 removed, 1 failed" "scan counts (hidden and symlink skipped)"
query "[blank]|1
jpg|2" "other extensions, lower case, counted" \
    "SELECT ext, count FROM scan_extensions WHERE scan_id = 1 ORDER BY ext"
query "mp3|flac|flac" "music extensions, lower case" \
    "SELECT group_concat(ext, '|') FROM (SELECT ext FROM tracks ORDER BY path)"
query "Rock|Pop" "genres in order" \
    "SELECT group_concat(value, '|') FROM (SELECT value FROM track_values
     WHERE track_id = (SELECT id FROM tracks WHERE path LIKE '%Multi/01.flac')
     AND field = 'genre' ORDER BY position)"
query "0|0|0" "compilation defaults to 0" "SELECT group_concat(compilation, '|') FROM tracks"
query "0" "the test files have no stray tags" "SELECT count(*) FROM tracks WHERE strays IS NOT NULL"
service 0 "music-scan again"              music-scan
logged "4 files, 0 read" "rescan reads only changed files"
scan_path 0 "scan a folder"               "$M/Artist/Album"
logged "3 files, 0 read, 0 removed, 1 failed" "folder scan counts"
scan_path 0 "scan a file"                 "$M/Artist/Album/01.mp3"
logged "1 files, 1 read, 0 removed, 0 failed" "a file is always read again"
scan_path 0 "scan the library folder"     "$M"
logged "4 files, 0 read" "the library folder is a whole scan"
scan_path 1 "scan outside the library"    "$TMP/data"
logged "is not the music folder (NYLM_MUSIC) or a path in it" "outside message"
scan_path 1 "scan with .."                "$M/../data"
scan_path 1 "scan a relative path"        "music"
scan_path 0 "scan a missing path"         "$M/nope.mp3"
logged "0 files, 0 read, 0 removed" "nothing to scan"
service 0 "music-write, nothing pending"  music-write
logged "0 tracks written" "write with nothing pending"

# ---- API and static files (defaults: 127.0.0.1, allow 127.0.0.0/8) ---------

start "http://127.0.0.1:$PORT/"
B="http://127.0.0.1:$PORT"
J="Content-Type: application/json"
JAR="$TMP/cookies"

expect 200 "index"              "$B/"
expect 200 "common.js"          "$B/common.js"
expect 200 "home.js"            "$B/home.js"
expect 200 "plants page"        "$B/plants/"
expect 200 "plants.js"          "$B/plants/plants.js"
expect 200 "plants.css"         "$B/plants/plants.css"
expect 200 "music page"         "$B/music/"
expect 200 "music.js"           "$B/music/music.js"
expect 200 "music.css"          "$B/music/music.css"
expect 200 "library.js"         "$B/library/library.js"
expect 200 "library.css"        "$B/library/library.css"
expect 200 "catalogue.css"      "$B/catalogue.css"
expect 200 "manifest"           "$B/manifest.json"
expect_header "content-type: application/json" "manifest type" "$B/manifest.json"
expect 200 "service worker"     "$B/sw.js"
expect_header "content-type: text/javascript" "service worker type" "$B/sw.js"
expect 200 "icon 192"           "$B/icon-192.png"
expect 200 "icon 512"           "$B/icon-512.png"
expect_header "content-type: image/png" "icon type" "$B/icon-512.png"
expect 404 "plants without /"   "$B/plants"
expect 404 "old app.js gone"    "$B/app.js"
expect 404 "missing file"       "$B/nope.html"
expect 404 "traversal"          --path-as-is "$B/../scope.md"
expect 404 "encoded traversal"  --path-as-is "$B/%2e%2e/scope.md"
expect 404 "hidden file"        "$B/.git/config"
expect 405 "POST to static"     -X POST "$B/"
expect 501 "unknown method"     -X PATCH "$B/"
expect 400 "bad header"         -H "Bad Name: x" "$B/"
expect 413 "body too large"     -H "$J" -H "Content-Length: 2000000" -X POST "$B/api/login"
expect_header "content-security-policy: default-src 'self'" "CSP header" "$B/"
expect_header "x-content-type-options: nosniff"             "nosniff header" "$B/"
# Static files: an ETag, and 304 without the file when the browser has it.
expect_header "^etag: \"[0-9a-f]*-[0-9a-f]*-[0-9a-f]*\.[0-9a-f]*\"" "static ETag" "$B/common.js"
expect_header "cache-control: no-cache" "static revalidated" "$B/common.js"
ETAG=$(curl -s -D - -o /dev/null "$B/common.js" | tr -d '\r' | sed -n 's/^[Ee][Tt]ag: //p')
expect 304 "static not modified"   -H "If-None-Match: $ETAG" "$B/common.js"
GOT=$(curl -s -o /dev/null -w '%{size_download}' -H "If-None-Match: $ETAG" "$B/common.js")
[ "$GOT" = 0 ] && PASSED=$((PASSED + 1)) ||
    { FAILED=$((FAILED + 1)); echo "FAIL: 304 has a body ($GOT bytes)"; }
expect_header "^etag: $ETAG" "304 has the ETag" -H "If-None-Match: $ETAG" "$B/common.js"
if curl -s -D - -o /dev/null -H "If-None-Match: $ETAG" "$B/common.js" | grep -qi '^content-length'; then
    FAILED=$((FAILED + 1)); echo "FAIL: 304 has a Content-Length"
else
    PASSED=$((PASSED + 1))
fi
expect 304 "static weak match"     -H "If-None-Match: \"x\", W/$ETAG" "$B/common.js"
expect 304 "static any"            -H "If-None-Match: *" "$B/common.js"
expect 200 "static other ETag"     -H "If-None-Match: \"x\"" "$B/common.js"
expect 200 "static bad ETag list"  -H "If-None-Match: junk" "$B/common.js"
expect 200 "other file, same ETag" -H "If-None-Match: $ETAG" "$B/home.js"
expect 404 "missing file, any"     -H "If-None-Match: *" "$B/nope.js"
# gzip for a browser that takes it: text files and JSON, not pictures or
# small answers; the gzip has its own ETag.
GZ="Accept-Encoding: gzip, deflate, br"
expect_header "^content-encoding: gzip" "static gzip"         -H "$GZ" "$B/music/music.js"
expect_header "^vary: accept-encoding" "static gzip vary"     -H "$GZ" "$B/music/music.js"
expect_header "^vary: accept-encoding" "static vary without"  "$B/music/music.js"
expect_header "^etag: \".*-gz\"" "gzip ETag"                   -H "$GZ" "$B/music/music.js"
curl -s --compressed -o "$TMP/music.js" "$B/music/music.js"
cmp -s "$TMP/music.js" public/music/music.js && PASSED=$((PASSED + 1)) ||
    { FAILED=$((FAILED + 1)); echo "FAIL: gzip of music.js is not the file"; }
GOT=$(curl -s -H "$GZ" -o /dev/null -w '%{size_download}' "$B/music/music.js")
[ "$GOT" -lt "$(($(wc -c <public/music/music.js) / 3))" ] && PASSED=$((PASSED + 1)) ||
    { FAILED=$((FAILED + 1)); echo "FAIL: music.js gzip is $GOT bytes"; }
if curl -s -D - -o /dev/null "$B/music/music.js" | grep -qi '^content-encoding'; then
    FAILED=$((FAILED + 1)); echo "FAIL: gzip without Accept-Encoding"; else PASSED=$((PASSED + 1)); fi
if curl -s -D - -o /dev/null -H "Accept-Encoding: gzip;q=0" "$B/music/music.js" |
   grep -qi '^content-encoding'; then
    FAILED=$((FAILED + 1)); echo "FAIL: gzip;q=0 got gzip"; else PASSED=$((PASSED + 1)); fi
if curl -s -D - -o /dev/null -H "$GZ" "$B/icon-512.png" | grep -qi '^content-encoding'; then
    FAILED=$((FAILED + 1)); echo "FAIL: a PNG got gzip"; else PASSED=$((PASSED + 1)); fi
if curl -s -D - -o /dev/null -H "$GZ" "$B/api/health" | grep -qi '^content-encoding'; then
    FAILED=$((FAILED + 1)); echo "FAIL: a small answer got gzip"; else PASSED=$((PASSED + 1)); fi
GZTAG=$(curl -s -D - -o /dev/null -H "$GZ" "$B/music/music.js" | tr -d '\r' | sed -n 's/^[Ee][Tt]ag: //p')
expect 304 "gzip not modified"         -H "$GZ" -H "If-None-Match: $GZTAG" "$B/music/music.js"
expect 200 "plain ETag is not the gzip" -H "$GZ" -H "If-None-Match: $(printf %s "$GZTAG" | sed 's/-gz//')" \
    "$B/music/music.js"
expect 200 "gzip ETag is not the plain" -H "If-None-Match: $GZTAG" "$B/music/music.js"

# Connections stay open between requests (one TLS handshake, not one each).
CONNECTS=$(curl -s -o /dev/null -o /dev/null -o /dev/null -w '%{num_connects} ' \
    "$B/api/health" "$B/common.js" "$B/api/health")
[ "$CONNECTS" = "1 0 0 " ] && PASSED=$((PASSED + 1)) ||
    { FAILED=$((FAILED + 1)); echo "FAIL: connection not kept open: connects $CONNECTS"; }
expect_header "^connection: keep-alive" "keep-alive said"  "$B/api/health"
expect_header "^keep-alive: timeout=60" "idle time said"   "$B/api/health"
expect_header "^connection: close" "client says close"    -H "Connection: close" "$B/api/health"
expect_header "^connection: close" "HTTP/1.0 closes"      --http1.0 "$B/api/health"
expect_header "^connection: close" "error closes"         -H "Bad Name: x" "$B/"
CONNECTS=$(curl -s -o /dev/null -o /dev/null -w '%{num_connects} ' \
    -H "Bad Name: x" "$B/" "$B/api/health")
[ "$CONNECTS" = "1 1 " ] && PASSED=$((PASSED + 1)) ||
    { FAILED=$((FAILED + 1)); echo "FAIL: connection open after an error: connects $CONNECTS"; }
# 1000 requests on a connection, then it closes.
i=0
while [ $i -lt 1001 ]; do printf 'url = "%s"\noutput = "/dev/null"\n' "$B/api/health"; i=$((i + 1)); done \
    >"$TMP/urls"
CONNECTS=$(curl -s -w '%{num_connects}\n' -K "$TMP/urls" | sort | uniq -c | tr -s ' ' | tr '\n' ' ')
[ "$CONNECTS" = " 999 0  2 1 " ] && PASSED=$((PASSED + 1)) ||
    { FAILED=$((FAILED + 1)); echo "FAIL: 1000 requests a connection: $CONNECTS"; }
# Pipelined requests: the first is answered, then the connection closes.
printf 'GET /api/health HTTP/1.1\r\nHost: x\r\n\r\nGET /api/health HTTP/1.1\r\nHost: x\r\n\r\n' |
    curl -s --max-time 5 "telnet://127.0.0.1:$PORT" >"$TMP/pipe" 2>/dev/null
[ "$(grep -c '^HTTP/1.1 200' "$TMP/pipe")" = 1 ] && grep -qi '^connection: close' "$TMP/pipe" &&
    PASSED=$((PASSED + 1)) || { FAILED=$((FAILED + 1)); echo "FAIL: pipelined: $(cat "$TMP/pipe")"; }
# Nor does a connection that sends nothing (browsers open them ahead).
sleep 4 | curl -s --max-time 6 "telnet://127.0.0.1:$PORT" >/dev/null 2>&1 &
SILENT=$!
sleep 1
expect 200 "served while a silent connection is open" --max-time 2 "$B/api/health"
wait "$SILENT"
# A connection left open after its request does not hold up other clients.
{ printf 'GET /api/health HTTP/1.1\r\nHost: x\r\n\r\n'; sleep 4; } |
    curl -s --max-time 6 "telnet://127.0.0.1:$PORT" >"$TMP/idle" 2>/dev/null &
IDLE=$!
sleep 1
expect 200 "served while another connection is open" --max-time 2 "$B/api/health"
wait "$IDLE"
grep -qi '^connection: keep-alive' "$TMP/idle" && PASSED=$((PASSED + 1)) ||
    { FAILED=$((FAILED + 1)); echo "FAIL: idle connection: $(cat "$TMP/idle")"; }

expect 200 "health"             "$B/api/health"
expect 404 "unknown api"        "$B/api/nope"
expect 401 "session needs login" "$B/api/session"
expect 401 "forged cookie"      -b "nylm_session=$(printf '%064d' 0)" "$B/api/session"
expect 401 "malformed cookie"   -b "nylm_session=xyz" "$B/api/session"
expect 401 "wrong password"     -H "$J" -d '{"password":"nope"}' "$B/api/login"
expect 415 "login needs json"   -d '{"password":"smoke test password"}' "$B/api/login"
expect 400 "login invalid json" -H "$J" -d '{"password":' "$B/api/login"
expect 400 "login not object"   -H "$J" -d '["x"]' "$B/api/login"
expect 400 "login no password"  -H "$J" -d '{}' "$B/api/login"
expect 400 "password not string" -H "$J" -d '{"password":1}' "$B/api/login"
expect 405 "wrong method"       -X GET "$B/api/login"
expect 400 "escaped NUL"        -H "$J" -d '{"password":"smoke\u0000x"}' "$B/api/login"
printf '{"password":"smoke\000x"}' > "$TMP/nul.json"
expect 400 "raw NUL byte"       -H "$J" --data-binary "@$TMP/nul.json" "$B/api/login"
expect 204 "login"              -c "$JAR" -H "$J" -d '{"password":"smoke test password"}' "$B/api/login"
expect_header "set-cookie: nylm_session=.*HttpOnly; SameSite=Strict" "cookie flags" \
    -H "$J" -d '{"password":"smoke test password"}' "$B/api/login"
expect 204 "session"            -b "$JAR" "$B/api/session"

# ---- plants ------------------------------------------------------------------

# post DESCRIPTION STATUS PATH JSON: a logged-in JSON POST.
post() {
    expect "$2" "$1" -b "$JAR" -H "$J" -d "$4" "$B$3"
}
TODAY=$(date +%F)
TOMORROW=$(date -d tomorrow +%F)
IN4=$(date -d '+4 days' +%F)
LONG101=$(printf '%0101d' 0 | tr 0 a)
LONG4001=$(printf '%04001d' 0 | tr 0 a)
# k N: a log entry's key (the device makes them), N as 32 hex digits.
k() { printf '"key":"%032x",' "$1"; }

for route in "GET /api/plants" "GET /api/plants/due" "GET /api/plants/year" \
             "GET /api/plants/plant?id=1" \
             "GET /api/plants/log?plant_id=1" \
             "POST /api/plants/add" "POST /api/plants/update" "POST /api/plants/archive" \
             "POST /api/plants/types/add" "POST /api/plants/types/update" \
             "POST /api/plants/types/archive" "POST /api/plants/rules/save" \
             "POST /api/plants/rules/delete" "POST /api/plants/log/add" \
             "POST /api/plants/log/update" "POST /api/plants/log/delete" \
             "GET /api/plants/photo?hash=$(printf '%064d' 0)&size=full" \
             "POST /api/plants/photos/add" "POST /api/plants/photos/delete"; do
    expect 401 "${route#* } needs login" -X "${route%% *}" -H "$J" "$B${route#* }"
done

# plants
P='"species":"Monstera deliciosa","location":"living room","acquired":null,"notes":"line 1\nline 2","color":"mint"'
post "plant add"               201 /api/plants/add "{\"name\":\"Monty\",$P}"
expect_body '"id":1' "plant add returns id"
post "plant add (2)"           201 /api/plants/add "{\"name\":\"Fern\",$P}"
post "plant add utf-8"         201 /api/plants/add "{\"name\":\"Piléa 🌱\",$P}"
expect 415 "plant add needs json" -b "$JAR" -d "{\"name\":\"x\",$P}" "$B/api/plants/add"
post "plant add invalid json"  400 /api/plants/add '{"name":'
post "plant add no name"       400 /api/plants/add "{$P}"
expect_body "'name' must be a string" "plant add no name message"
post "plant add empty name"    400 /api/plants/add "{\"name\":\"\",$P}"
post "plant add long name"     400 /api/plants/add "{\"name\":\"$LONG101\",$P}"
post "plant add name newline"  400 /api/plants/add "{\"name\":\"a\nb\",$P}"
post "plant add bad utf-8"     400 /api/plants/add "{\"name\":\"\ud800\",$P}"
post "plant add species type"  400 /api/plants/add '{"name":"x","species":1,"location":"","acquired":null,"notes":"","color":"mint"}'
post "plant add no location"   400 /api/plants/add '{"name":"x","species":"","acquired":null,"notes":"","color":"mint"}'
post "plant add notes long"    400 /api/plants/add "{\"name\":\"x\",\"species\":\"\",\"location\":\"\",\"acquired\":null,\"notes\":\"$LONG4001\",\"color\":\"mint\"}"
post "plant add notes tab"     400 /api/plants/add '{"name":"x","species":"","location":"","acquired":null,"notes":"a\tb","color":"mint"}'
post "plant add acquired"      201 /api/plants/add "{\"name\":\"Cactus\",\"species\":\"\",\"location\":\"\",\"acquired\":\"$TODAY\",\"notes\":\"\",\"color\":\"mint\"}"
post "plant add future date"   400 /api/plants/add "{\"name\":\"x\",\"species\":\"\",\"location\":\"\",\"acquired\":\"$TOMORROW\",\"notes\":\"\",\"color\":\"mint\"}"
post "plant add bad date"      400 /api/plants/add '{"name":"x","species":"","location":"","acquired":"2024-02-30","notes":"","color":"mint"}'
post "plant add date number"   400 /api/plants/add '{"name":"x","species":"","location":"","acquired":20240101,"notes":"","color":"mint"}'
N='"species":"","location":"","acquired":null,"notes":""'
post "plant add no color"      400 /api/plants/add "{\"name\":\"x\",$N}"
expect_body "'color' must be one of: butter, lime, mint, teal, sky, periwinkle, lavender, orchid" "plant color message"
post "plant add urgent color"  400 /api/plants/add "{\"name\":\"x\",$N,\"color\":\"rose\"}"
post "plant add peach"         400 /api/plants/add "{\"name\":\"x\",$N,\"color\":\"peach\"}"
post "plant add color case"    400 /api/plants/add "{\"name\":\"x\",$N,\"color\":\"Mint\"}"
post "plant add color number"  400 /api/plants/add "{\"name\":\"x\",$N,\"color\":3}"
post "plant add color empty"   400 /api/plants/add "{\"name\":\"x\",$N,\"color\":\"\"}"

post "plant update"            204 /api/plants/update "{\"id\":1,\"name\":\"Monty II\",$N,\"color\":\"teal\",\"notes\":\"line 1\nline 2\"}"
post "plant update bad color"  400 /api/plants/update "{\"id\":1,\"name\":\"Monty II\",$N,\"color\":\"red\"}"
post "plant update missing"    404 /api/plants/update "{\"id\":999,\"name\":\"x\",$P}"
post "plant update id 0"       400 /api/plants/update "{\"id\":0,\"name\":\"x\",$P}"
post "plant update id string"  400 /api/plants/update "{\"id\":\"1\",\"name\":\"x\",$P}"
post "plant update id float"   400 /api/plants/update "{\"id\":1.5,\"name\":\"x\",$P}"
post "plant update bad field"  400 /api/plants/update '{"id":1,"name":""}'

post "plant archive"           204 /api/plants/archive '{"id":2,"archived":true}'
post "plant archive missing"   404 /api/plants/archive '{"id":999,"archived":true}'
post "plant archive not bool"  400 /api/plants/archive '{"id":2,"archived":1}'
post "plant archive no id"     400 /api/plants/archive '{"archived":true}'

expect 200 "plant list"        -b "$JAR" "$B/api/plants"
expect_body '"name":"Monty II"' "plant list has the update"
expect_body '"notes":"line 1\nline 2"' "plant list keeps notes"
expect_body '"name":"Fern","species":"Monstera deliciosa","location":"living room","acquired":null,"notes":"line 1\nline 2","color":"mint","archived":true' "plant list shows archived"
expect_body "\"acquired\":\"$TODAY\"" "plant list has acquired"

# care types
post "type add"                201 /api/plants/types/add '{"name":"Watering","color":"sky"}'
post "type add (2)"            201 /api/plants/types/add '{"name":"Fertilising","color":"lime"}'
post "type add (3)"            201 /api/plants/types/add '{"name":"Repotting","color":"butter"}'
post "type add (4)"            201 /api/plants/types/add '{"name":"Misting","color":"lavender"}'
post "type add duplicate"      409 /api/plants/types/add '{"name":"watering","color":"sky"}'
post "type add empty"          400 /api/plants/types/add '{"name":"","color":"sky"}'
post "type add long"           400 /api/plants/types/add "{\"name\":\"$(printf '%051d' 0)\",\"color\":\"sky\"}"
post "type add not string"     400 /api/plants/types/add '{"name":5,"color":"sky"}'
post "type add no color"       400 /api/plants/types/add '{"name":"Pruning"}'
post "type add bad color"      400 /api/plants/types/add '{"name":"Pruning","color":"rose"}'
expect_body "'color' must be one of" "type color message"
post "type update"             204 /api/plants/types/update '{"id":2,"name":"Fertilizing","color":"lime"}'
post "type update duplicate"   409 /api/plants/types/update '{"id":2,"name":"Watering","color":"lime"}'
post "type update missing"     404 /api/plants/types/update '{"id":999,"name":"x","color":"lime"}'
post "type update bad name"    400 /api/plants/types/update '{"id":2,"name":"a\nb","color":"lime"}'
post "type update bad color"   400 /api/plants/types/update '{"id":2,"name":"Fertilizing","color":"peach"}'
post "type update no color"    400 /api/plants/types/update '{"id":2,"name":"Fertilizing"}'
post "type archive"            204 /api/plants/types/archive '{"id":4,"archived":true}'
post "type archive missing"    404 /api/plants/types/archive '{"id":999,"archived":false}'
post "type archive not bool"   400 /api/plants/types/archive '{"id":4,"archived":"yes"}'
expect 200 "type list"         -b "$JAR" "$B/api/plants"
expect_body '"care_types":[{"id":2,"name":"Fertilizing","color":"lime","archived":false},{"id":4,"name":"Misting","color":"lavender","archived":true}' "type list sorted, archived"

# rules
R='"plant_id":1,"care_type_id":1'
post "rule save"               204 /api/plants/rules/save "{$R,\"interval_days\":4,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[]}"
expect 200 "plant get"         -b "$JAR" "$B/api/plants/plant?id=1"
expect_body "\"care_type\":\"Watering\",\"care_type_color\":\"sky\",\"interval_days\":4,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[],\"created\":\"$TODAY\",\"last_done\":null,\"due\":\"$TODAY\",\"days_left\":0" "new rule is due today"
post "rule save periods"       204 /api/plants/rules/save "{$R,\"interval_days\":4,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[{\"start_month\":11,\"start_day\":1,\"end_month\":2,\"end_day\":29,\"interval_days\":10},{\"start_month\":7,\"start_day\":1,\"end_month\":7,\"end_day\":31,\"interval_days\":null}]}"
expect 200 "plant get periods" -b "$JAR" "$B/api/plants/plant?id=1"
expect_body '"periods":[{"start_month":11,"start_day":1,"end_month":2,"end_day":29,"interval_days":10},{"start_month":7,"start_day":1,"end_month":7,"end_day":31,"interval_days":null}]' "periods stored"
post "rule save yearly"        204 /api/plants/rules/save '{"plant_id":1,"care_type_id":3,"interval_days":null,"yearly_month":2,"yearly_day":29,"periods":[]}'
post "rule save paused default" 204 /api/plants/rules/save '{"plant_id":1,"care_type_id":2,"interval_days":null,"yearly_month":null,"yearly_day":null,"periods":[{"start_month":1,"start_day":1,"end_month":12,"end_day":31,"interval_days":14}]}'
expect 200 "plant get yearly"  -b "$JAR" "$B/api/plants/plant?id=1"
expect_body '"care_type":"Repotting","care_type_color":"butter","interval_days":null,"yearly_month":2,"yearly_day":29' "yearly rule stored"

post "rule overlap"            400 /api/plants/rules/save "{$R,\"interval_days\":4,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[{\"start_month\":11,\"start_day\":1,\"end_month\":2,\"end_day\":28,\"interval_days\":10},{\"start_month\":2,\"start_day\":1,\"end_month\":3,\"end_day\":1,\"interval_days\":null}]}"
expect_body "periods must not overlap" "rule overlap message"
PER='{"start_month":1,"start_day":1,"end_month":1,"end_day":1,"interval_days":1}'
TWELVE=""
for m in 1 2 3 4 5 6 7 8 9 10 11 12; do
    TWELVE="$TWELVE${TWELVE:+,}{\"start_month\":$m,\"start_day\":1,\"end_month\":$m,\"end_day\":2,\"interval_days\":3}"
done
post "rule 12 periods"         204 /api/plants/rules/save "{$R,\"interval_days\":4,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[$TWELVE]}"
post "rule 13 periods"         400 /api/plants/rules/save "{$R,\"interval_days\":4,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[$TWELVE,{\"start_month\":12,\"start_day\":20,\"end_month\":12,\"end_day\":21,\"interval_days\":3}]}"
post "rule periods not array"  400 /api/plants/rules/save "{$R,\"interval_days\":4,\"yearly_month\":null,\"yearly_day\":null,\"periods\":{}}"
post "rule period not object"  400 /api/plants/rules/save "{$R,\"interval_days\":4,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[1]}"
post "rule period bad day"     400 /api/plants/rules/save "{$R,\"interval_days\":4,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[{\"start_month\":2,\"start_day\":30,\"end_month\":3,\"end_day\":1,\"interval_days\":1}]}"
post "rule period month 13"    400 /api/plants/rules/save "{$R,\"interval_days\":4,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[{\"start_month\":13,\"start_day\":1,\"end_month\":3,\"end_day\":1,\"interval_days\":1}]}"
post "rule period interval 0"  400 /api/plants/rules/save "{$R,\"interval_days\":4,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[{\"start_month\":1,\"start_day\":1,\"end_month\":3,\"end_day\":1,\"interval_days\":0}]}"
post "rule interval 0"         400 /api/plants/rules/save "{$R,\"interval_days\":0,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[]}"
post "rule interval max"       204 /api/plants/rules/save "{$R,\"interval_days\":3650,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[]}"
post "rule interval max + 1"   400 /api/plants/rules/save "{$R,\"interval_days\":3651,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[]}"
post "rule no interval key"    400 /api/plants/rules/save "{$R,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[]}"
post "rule paused all year"    400 /api/plants/rules/save "{$R,\"interval_days\":null,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[]}"
expect_body "paused all year" "rule paused message"
post "rule yearly + interval"  400 /api/plants/rules/save "{$R,\"interval_days\":4,\"yearly_month\":3,\"yearly_day\":1,\"periods\":[]}"
post "rule yearly + periods"   400 /api/plants/rules/save "{$R,\"interval_days\":null,\"yearly_month\":3,\"yearly_day\":1,\"periods\":[$PER]}"
post "rule yearly no day"      400 /api/plants/rules/save "{$R,\"interval_days\":null,\"yearly_month\":3,\"yearly_day\":null,\"periods\":[]}"
post "rule yearly Feb 30"      400 /api/plants/rules/save "{$R,\"interval_days\":null,\"yearly_month\":2,\"yearly_day\":30,\"periods\":[]}"
post "rule plant missing"      404 /api/plants/rules/save '{"plant_id":999,"care_type_id":1,"interval_days":4,"yearly_month":null,"yearly_day":null,"periods":[]}'
post "rule type missing"       404 /api/plants/rules/save '{"plant_id":1,"care_type_id":999,"interval_days":4,"yearly_month":null,"yearly_day":null,"periods":[]}'
post "rule type archived"      400 /api/plants/rules/save '{"plant_id":1,"care_type_id":4,"interval_days":4,"yearly_month":null,"yearly_day":null,"periods":[]}'
post "rule no plant id"        400 /api/plants/rules/save '{"care_type_id":1,"interval_days":4,"yearly_month":null,"yearly_day":null,"periods":[]}'
post "rule save back"          204 /api/plants/rules/save "{$R,\"interval_days\":4,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[]}"

post "rule delete"             204 /api/plants/rules/delete '{"plant_id":1,"care_type_id":2}'
post "rule delete again"       404 /api/plants/rules/delete '{"plant_id":1,"care_type_id":2}'
post "rule delete bad id"      400 /api/plants/rules/delete '{"plant_id":1,"care_type_id":null}'

# log
L="\"plant_id\":1,\"care_type_id\":1,\"date\":\"$TODAY\""
post "log add"                 201 /api/plants/log/add "{$(k 2)$L,\"note\":\"\"}"
expect_body '"id":1' "log add returns id"
# The same key again (an answer the device did not get): nothing added.
post "log add again"           200 /api/plants/log/add "{$(k 2)$L,\"note\":\"\"}"
expect_body '{"id":1}' "log add again: the same entry"
post "log add again, other"    200 /api/plants/log/add "{$(k 2)\"plant_id\":2,\"care_type_id\":null,\"date\":\"$TODAY\",\"note\":\"x\"}"
expect_body '{"id":1}' "a key's entry stays as it was"
post "log add no key"          400 /api/plants/log/add "{$L,\"note\":\"\"}"
expect_body "'key' must be 32 lowercase hex characters" "log add says why"
post "log add key 31"          400 /api/plants/log/add "{\"key\":\"$(printf '%031x' 1)\",$L,\"note\":\"\"}"
post "log add key 33"          400 /api/plants/log/add "{\"key\":\"$(printf '%033x' 1)\",$L,\"note\":\"\"}"
post "log add key upper"       400 /api/plants/log/add "{\"key\":\"$(printf '%032X' 171)\",$L,\"note\":\"\"}"
post "log add key not hex"     400 /api/plants/log/add "{\"key\":\"$(printf '%031x' 1)g\",$L,\"note\":\"\"}"
post "log add key number"      400 /api/plants/log/add "{\"key\":12,$L,\"note\":\"\"}"
post "log add key null"        400 /api/plants/log/add "{\"key\":null,$L,\"note\":\"\"}"
# A refused entry keeps nothing: its key may come again, right this time.
post "log add refused"         400 /api/plants/log/add "{$(k 50)\"plant_id\":1,\"care_type_id\":1,\"date\":\"$TOMORROW\",\"note\":\"\"}"
post "log add its key again"   201 /api/plants/log/add "{$(k 50)$L,\"note\":\"retried\"}"
expect_body '{"id":2}' "the retried entry"
post "log delete the retried"  204 /api/plants/log/delete '{"id":2}'
expect 200 "due after log"     -b "$JAR" "$B/api/plants/plant?id=1"
expect_body "\"care_type\":\"Watering\",\"care_type_color\":\"sky\",\"interval_days\":4,\"yearly_month\":null,\"yearly_day\":null,\"periods\":[],\"created\":\"$TODAY\",\"last_done\":\"$TODAY\",\"due\":\"$IN4\",\"days_left\":4" "logging moves the due date"
post "log add note"            201 /api/plants/log/add "{$(k 3)\"plant_id\":1,\"care_type_id\":null,\"date\":\"$TODAY\",\"note\":\"new leaf\nunfurling\"}"
post "log add archived plant"  201 /api/plants/log/add "{$(k 4)\"plant_id\":2,\"care_type_id\":null,\"date\":\"$TODAY\",\"note\":\"\"}"
post "log add future"          400 /api/plants/log/add "{$(k 5)\"plant_id\":1,\"care_type_id\":1,\"date\":\"$TOMORROW\",\"note\":\"\"}"
post "log add bad date"        400 /api/plants/log/add '{'"$(k 6)"'"plant_id":1,"care_type_id":1,"date":"2026-13-01","note":""}'
post "log add 1899"            400 /api/plants/log/add '{'"$(k 7)"'"plant_id":1,"care_type_id":1,"date":"1899-12-31","note":""}'
post "log add null date"       400 /api/plants/log/add '{'"$(k 8)"'"plant_id":1,"care_type_id":1,"date":null,"note":""}'
post "log add note long"       400 /api/plants/log/add "{$(k 9)$L,\"note\":\"$LONG4001\"}"
post "log add no type key"     400 /api/plants/log/add "{$(k 10)\"plant_id\":1,\"date\":\"$TODAY\",\"note\":\"\"}"
post "log add plant missing"   404 /api/plants/log/add "{$(k 11)\"plant_id\":999,\"care_type_id\":1,\"date\":\"$TODAY\",\"note\":\"\"}"
post "log add type missing"    404 /api/plants/log/add "{$(k 12)\"plant_id\":1,\"care_type_id\":999,\"date\":\"$TODAY\",\"note\":\"\"}"
post "log add type archived"   400 /api/plants/log/add "{$(k 13)\"plant_id\":1,\"care_type_id\":4,\"date\":\"$TODAY\",\"note\":\"\"}"

post "log update"              204 /api/plants/log/update "{\"id\":2,\"care_type_id\":null,\"date\":\"2026-01-01\",\"note\":\"edited\"}"
post "log update missing"      404 /api/plants/log/update "{\"id\":999,\"care_type_id\":null,\"date\":\"$TODAY\",\"note\":\"\"}"
post "log update to archived"  400 /api/plants/log/update "{\"id\":2,\"care_type_id\":4,\"date\":\"$TODAY\",\"note\":\"\"}"
post "log update future"       400 /api/plants/log/update "{\"id\":2,\"care_type_id\":null,\"date\":\"$TOMORROW\",\"note\":\"\"}"

expect 200 "log list"          -b "$JAR" "$B/api/plants/log?plant_id=1"
expect_body "{\"entries\":[{\"id\":1,\"care_type_id\":1,\"date\":\"$TODAY\",\"note\":\"\",\"photos\":[]},{\"id\":2,\"care_type_id\":null,\"date\":\"2026-01-01\",\"note\":\"edited\",\"photos\":[]}],\"more\":false}" "log list newest first"
expect 200 "log list before"   -b "$JAR" "$B/api/plants/log?plant_id=1&before=1"
expect_body '{"entries":[{"id":2,' "log list pages"
expect 404 "log before other plant" -b "$JAR" "$B/api/plants/log?plant_id=1&before=3"
expect 404 "log before missing" -b "$JAR" "$B/api/plants/log?plant_id=1&before=999"
expect 400 "log before bad"    -b "$JAR" "$B/api/plants/log?plant_id=1&before=%zz"
expect 400 "log before empty"  -b "$JAR" "$B/api/plants/log?plant_id=1&before="
expect 400 "log no plant"      -b "$JAR" "$B/api/plants/log"
expect 400 "log plant text"    -b "$JAR" "$B/api/plants/log?plant_id=abc"
expect 400 "log plant signed"  -b "$JAR" "$B/api/plants/log?plant_id=+1"
expect 404 "log plant missing" -b "$JAR" "$B/api/plants/log?plant_id=999"
expect 405 "log list POST"     -b "$JAR" -X POST -H "$J" -d '{}' "$B/api/plants/log"

i=0
while [ $i -lt 51 ]; do
    curl -s -o /dev/null -b "$JAR" -H "$J" \
        -d "{$(k $((100 + i)))\"plant_id\":3,\"care_type_id\":null,\"date\":\"$TODAY\",\"note\":\"$i\"}" \
        "$B/api/plants/log/add"
    i=$((i + 1))
done
expect 200 "log list 51"       -b "$JAR" "$B/api/plants/log?plant_id=3"
expect_body '"more":true' "log list has more"

# Photos of log entries: a JPEG and its thumbnail, both from the browser.
PH=/api/plants/photos/add
PHOTOS="$TMP/data/plants/photos"
# photo LOG IMAGE THUMB: the body that adds IMAGE (thumbnail THUMB) to LOG.
photo() {
    printf '{"log_id":%s,"image":"%s","thumb":"%s"}' "$1" "$(base64 -w0 "$2")" \
        "$(base64 -w0 "$3")" > "$TMP/photo.json"
}
# has_file DESCRIPTION WANT PATH: PATH exists (WANT 1) or not (0).
has_file() {
    if [ -e "$3" ]; then got=1; else got=0; fi
    if [ "$got" = "$2" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $1: $3 exists: $got"; fi
}
for n in 1 2 3 4 5; do
    { cat tests/data/cover.jpg; printf '%s' "$n"; } > "$TMP/p$n.jpg"
done
H1=$(sha256sum "$TMP/p1.jpg" | cut -c1-64)
photo 1 "$TMP/p1.jpg" tests/data/cover.jpg
expect 201 "photo add"         -b "$JAR" -H "$J" --data-binary "@$TMP/photo.json" "$B$PH"
expect_body "{\"hash\":\"$H1\"}" "photo add answers its hash"
has_file "the photo is stored" 1 "$PHOTOS/$H1"
has_file "its thumbnail is stored" 1 "$PHOTOS/$H1.thumb"
expect 409 "photo twice"       -b "$JAR" -H "$J" --data-binary "@$TMP/photo.json" "$B$PH"
expect_body "this photo is already in the entry" "twice message"
for n in 2 3 4; do
    photo 1 "$TMP/p$n.jpg" tests/data/cover.jpg
    expect 201 "photo add $n"  -b "$JAR" -H "$J" --data-binary "@$TMP/photo.json" "$B$PH"
done
photo 1 "$TMP/p5.jpg" tests/data/cover.jpg
expect 409 "photo 5"           -b "$JAR" -H "$J" --data-binary "@$TMP/photo.json" "$B$PH"
expect_body "an entry has at most 4 photos" "photo limit message"
expect 200 "log with photos"   -b "$JAR" "$B/api/plants/log?plant_id=1"
expect_body "\"note\":\"\",\"photos\":[\"$H1\",\"$(sha256sum "$TMP/p2.jpg" | cut -c1-64)\"," "photos in order"
expect 200 "photo full"        -b "$JAR" "$B/api/plants/photo?hash=$H1&size=full"
if cmp -s "$TMP/body" "$TMP/p1.jpg"; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: the photo is not sent as stored"; fi
expect_header "content-type: image/jpeg" "photo type" -b "$JAR" "$B/api/plants/photo?hash=$H1&size=thumb"
expect_header "cache-control: private, max-age=31536000, immutable" "photo cached" -b "$JAR" "$B/api/plants/photo?hash=$H1&size=thumb"
expect 200 "photo thumb"       -b "$JAR" "$B/api/plants/photo?hash=$H1&size=thumb"
if cmp -s "$TMP/body" tests/data/cover.jpg; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: the thumbnail is not sent as stored"; fi
expect 404 "photo not listed"  -b "$JAR" "$B/api/plants/photo?hash=$(printf '%064d' 0)&size=full"
expect 400 "photo bad hash"    -b "$JAR" "$B/api/plants/photo?hash=../x&size=full"
expect 400 "photo upper hash"  -b "$JAR" "$B/api/plants/photo?hash=$(echo "$H1" | tr a-f A-F)&size=full"
expect 400 "photo bad size"    -b "$JAR" "$B/api/plants/photo?hash=$H1&size=big"
expect 400 "photo no size"     -b "$JAR" "$B/api/plants/photo?hash=$H1"
# The checks of an upload.
post "photo no log"            400 $PH '{"image":"","thumb":""}'
photo 999 "$TMP/p5.jpg" tests/data/cover.jpg
expect 404 "photo log missing" -b "$JAR" -H "$J" --data-binary "@$TMP/photo.json" "$B$PH"
post "photo no image"          400 $PH '{"log_id":2,"thumb":"/9j/"}'
expect_body "'image' must be a JPEG picture in base64" "no image message"
post "photo no thumb"          400 $PH '{"log_id":2,"image":"/9j/"}'
post "photo not base64"        400 $PH '{"log_id":2,"image":"!!!!","thumb":"/9j/"}'
expect_body "'image' must be base64" "base64 message"
post "photo not a JPEG"        400 $PH "{\"log_id\":2,\"image\":\"$(printf 'GIF89a' | base64)\",\"thumb\":\"/9j/\"}"
expect_body "'image' must be a JPEG picture" "not JPEG message"
post "photo thumb not a JPEG"  400 $PH "{\"log_id\":2,\"image\":\"/9j/\",\"thumb\":\"$(printf 'GIF89a' | base64)\"}"
{ printf '\377\330\377'; head -c 655357 /dev/zero; } > "$TMP/max.jpg"
{ printf '\377\330\377'; head -c 65533 /dev/zero; } > "$TMP/maxthumb.jpg"
photo 2 "$TMP/max.jpg" "$TMP/maxthumb.jpg"
expect 201 "photo of 640 KiB, thumbnail of 64 KiB" -b "$JAR" -H "$J" --data-binary "@$TMP/photo.json" "$B$PH"
printf '\0' >> "$TMP/max.jpg"
photo 2 "$TMP/max.jpg" tests/data/cover.jpg
expect 413 "photo too big"     -b "$JAR" -H "$J" --data-binary "@$TMP/photo.json" "$B$PH"
expect_body "'image' is bigger than 640 KiB" "too big message"
printf '\0' >> "$TMP/maxthumb.jpg"
photo 2 "$TMP/p5.jpg" "$TMP/maxthumb.jpg"
expect 413 "thumbnail too big" -b "$JAR" -H "$J" --data-binary "@$TMP/photo.json" "$B$PH"
# A photo in two entries: its files stay until neither has it.
photo 2 "$TMP/p1.jpg" tests/data/cover.jpg
expect 201 "same photo, other entry" -b "$JAR" -H "$J" --data-binary "@$TMP/photo.json" "$B$PH"
PD=/api/plants/photos/delete
post "photo delete"            204 $PD "{\"log_id\":1,\"hash\":\"$H1\"}"
post "photo delete again"      404 $PD "{\"log_id\":1,\"hash\":\"$H1\"}"
post "photo delete bad hash"   400 $PD '{"log_id":1,"hash":"x"}'
post "photo delete no log"     400 $PD "{\"hash\":\"$H1\"}"
has_file "a photo another entry has stays" 1 "$PHOTOS/$H1"
post "photo delete, the other" 204 $PD "{\"log_id\":2,\"hash\":\"$H1\"}"
has_file "an unused photo goes" 0 "$PHOTOS/$H1"
has_file "and its thumbnail" 0 "$PHOTOS/$H1.thumb"
H2=$(sha256sum "$TMP/p2.jpg" | cut -c1-64)
has_file "the entry's other photos stay" 1 "$PHOTOS/$H2"

post "log delete"              204 /api/plants/log/delete '{"id":1}\'
has_file "deleting an entry removes its photos" 0 "$PHOTOS/$H2"
query_plants() { sqlite3 "$TMP/data/plants/plants.db" "$1"; }
if [ "$(query_plants "SELECT count(*) FROM care_photos WHERE log_id = 1")" = 0 ]; then
    PASSED=$((PASSED + 1)); else FAILED=$((FAILED + 1)); echo "FAIL: photo rows left"; fi
post "log delete again"        404 /api/plants/log/delete '{"id":1}'
post "log delete bad id"       400 /api/plants/log/delete '{"id":-1}'
expect 200 "due after delete"  -b "$JAR" "$B/api/plants/plant?id=1"
expect_body "\"last_done\":null,\"due\":\"$TODAY\",\"days_left\":0" "deleting the log resets the due date"

# plant and due list
expect 200 "plant get ok"      -b "$JAR" "$B/api/plants/plant?id=1"
expect_body '"id":1,"name":"Monty II"' "plant get fields"
expect 400 "plant get no id"   -b "$JAR" "$B/api/plants/plant"
expect 400 "plant get id 0"    -b "$JAR" "$B/api/plants/plant?id=0"
expect 400 "plant get id -1"   -b "$JAR" "$B/api/plants/plant?id=-1"
expect 400 "plant get id huge" -b "$JAR" "$B/api/plants/plant?id=99999999999999999999"
expect 404 "plant get missing" -b "$JAR" "$B/api/plants/plant?id=999"

post "rule on archived plant"  204 /api/plants/rules/save '{"plant_id":2,"care_type_id":1,"interval_days":4,"yearly_month":null,"yearly_day":null,"periods":[]}'
expect 200 "due list"          -b "$JAR" "$B/api/plants/due"
expect_body "{\"plant_id\":1,\"plant\":\"Monty II\",\"plant_color\":\"teal\",\"care_type_id\":1,\"care_type\":\"Watering\",\"care_type_color\":\"sky\",\"due\":\"$TODAY\",\"days_left\":0}" "due list has the rule"
if grep -q '"plant_id":2' "$TMP/body"; then
    FAILED=$((FAILED + 1)); echo "FAIL: due list shows an archived plant"
else PASSED=$((PASSED + 1)); fi

# year: the 52 weeks up to this one, Monday to Sunday
FROM=$(date -d "$TODAY -$(( $(date +%u) - 1 + 51 * 7 )) days" +%F)
post "log add year start"      201 /api/plants/log/add "{$(k 14)\"plant_id\":1,\"care_type_id\":1,\"date\":\"$FROM\",\"note\":\"\"}"
post "log add before year"     201 /api/plants/log/add "{$(k 15)\"plant_id\":1,\"care_type_id\":1,\"date\":\"$(date -d "$FROM -1 day" +%F)\",\"note\":\"\"}"
expect 200 "year"              -b "$JAR" "$B/api/plants/year"
expect_body "{\"from\":\"$FROM\",\"counts\":[{\"week\":0,\"plant_id\":1,\"care_type_id\":1,\"count\":1}," \
    "year starts 51 Mondays back, without the day before"
expect_body '{"week":51,"plant_id":3,"care_type_id":null,"count":51}' "year counts notes this week"
expect_body '{"week":51,"plant_id":2,"care_type_id":null,"count":1}' "year counts archived plants"
expect 405 "year POST"         -b "$JAR" -X POST -H "$J" -d '{}' "$B/api/plants/year"

# ---- notes -------------------------------------------------------------------

expect 401 "/api/notes/sync needs login" -X POST -H "$J" -d '{"since":0,"changes":[]}' \
    "$B/api/notes/sync"
expect 200 "notes page"         "$B/notes/"
expect 200 "notes.js"           "$B/notes/notes.js"
expect 200 "notes.css"          "$B/notes/notes.css"

NDB="$TMP/data/notes/notes.db"
# nquery WANT DESCRIPTION SQL: the notes database answers SQL with WANT.
nquery() {
    got=$(sqlite3 "$NDB" "$3")
    if [ "$got" = "$1" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $2: got '$got', want '$1'"; fi
}
# sync DESCRIPTION STATUS SINCE CHANGES: a sync with the changes (a JSON list).
sync() {
    post "$1" "$2" /api/notes/sync "{\"since\":$3,\"changes\":$4}"
}
# nid N: the id 000...N (32 characters).
nid() { printf '%032d' "$1"; }
NOW=$(date +%s)
R1=$(nid 1) N1=$(nid 2) N2=$(nid 3)
REM="{\"kind\":\"reminder\",\"id\":\"$R1\",\"deleted\":false,\"text\":\"buy milk\",\"created\":1700000000}"
NOTE="{\"kind\":\"note\",\"id\":\"$N1\",\"base\":0,\"deleted\":false,\"text\":\"# Hi\\n- [ ] eggs\",\"created\":1700000000,\"updated\":1700000000}"
nquery "0" "notes have no tags" "SELECT count(*) FROM sqlite_master WHERE name = 'tags'"

# validation: nothing is written
expect 415 "sync needs json"    -b "$JAR" -d '{"since":0,"changes":[]}' "$B/api/notes/sync"
post "sync invalid json"        400 /api/notes/sync '{"since":'
post "sync not object"          400 /api/notes/sync '[]'
post "sync no since"            400 /api/notes/sync '{"changes":[]}'
post "sync since string"        400 /api/notes/sync '{"since":"0","changes":[]}'
post "sync since negative"      400 /api/notes/sync '{"since":-1,"changes":[]}'
post "sync since fraction"      400 /api/notes/sync '{"since":1.5,"changes":[]}'
post "sync since past 2^53"     400 /api/notes/sync '{"since":9007199254740992,"changes":[]}'
post "sync no changes"          400 /api/notes/sync '{"since":0}'
post "sync changes object"      400 /api/notes/sync '{"since":0,"changes":{}}'
MANY=$(i=0; printf '['; while [ $i -lt 501 ]; do
    [ $i -gt 0 ] && printf ','
    printf '{"kind":"reminder","id":"%032d","deleted":true}' "$i"; i=$((i + 1)); done; printf ']')
sync "sync 501 changes"         400 0 "$MANY"
expect_body "at most 500 changes" "sync 501 changes message"
sync "change not object"        400 0 '[1]'
sync "change no kind"           400 0 "[{\"id\":\"$R1\",\"deleted\":true}]"
sync "change bad kind"          400 0 "[{\"kind\":\"todo\",\"id\":\"$R1\",\"deleted\":true}]"
expect_body "changes[0]: 'kind' must be reminder or note" "change error names its index"
sync "change kind tag"          400 0 "[{\"kind\":\"tag\",\"id\":\"$R1\",\"deleted\":true}]"
sync "change no id"             400 0 '[{"kind":"reminder","deleted":true}]'
sync "change id short"          400 0 "[{\"kind\":\"reminder\",\"id\":\"$(printf '%031d' 0)\",\"deleted\":true}]"
sync "change id long"           400 0 "[{\"kind\":\"reminder\",\"id\":\"$(printf '%033d' 0)\",\"deleted\":true}]"
sync "change id upper case"     400 0 "[{\"kind\":\"reminder\",\"id\":\"$(printf '%032d' 0 | tr 0 A)\",\"deleted\":true}]"
sync "change id not hex"        400 0 "[{\"kind\":\"reminder\",\"id\":\"$(printf '%032d' 0 | tr 0 g)\",\"deleted\":true}]"
sync "change no deleted"        400 0 "[{\"kind\":\"reminder\",\"id\":\"$R1\"}]"
sync "change deleted number"    400 0 "[{\"kind\":\"reminder\",\"id\":\"$R1\",\"deleted\":1}]"
sync "same change twice"        400 0 "[$REM,$REM]"
expect_body "changes[1]: the same kind and id" "same change twice message"
sync "reminder no text"         400 0 "[{\"kind\":\"reminder\",\"id\":\"$R1\",\"deleted\":false,\"created\":1}]"
sync "reminder empty text"      400 0 "[{\"kind\":\"reminder\",\"id\":\"$R1\",\"deleted\":false,\"text\":\"\",\"created\":1}]"
sync "reminder 201 bytes"       400 0 "[{\"kind\":\"reminder\",\"id\":\"$R1\",\"deleted\":false,\"text\":\"$(printf '%0201d' 0)\",\"created\":1}]"
sync "reminder two lines"       400 0 "[{\"kind\":\"reminder\",\"id\":\"$R1\",\"deleted\":false,\"text\":\"a\\nb\",\"created\":1}]"
sync "reminder no created"      400 0 "[{\"kind\":\"reminder\",\"id\":\"$R1\",\"deleted\":false,\"text\":\"a\"}]"
sync "reminder created 0"       400 0 "[{\"kind\":\"reminder\",\"id\":\"$R1\",\"deleted\":false,\"text\":\"a\",\"created\":0}]"
N="\"kind\":\"note\",\"id\":\"$N1\",\"deleted\":false"
sync "note no base"             400 0 "[{$N,\"text\":\"a\",\"created\":1,\"updated\":1}]"
sync "note base negative"       400 0 "[{$N,\"base\":-1,\"text\":\"a\",\"created\":1,\"updated\":1}]"
sync "note removal no base"     400 0 "[{\"kind\":\"note\",\"id\":\"$N1\",\"deleted\":true}]"
sync "note no text"             400 0 "[{$N,\"base\":0,\"created\":1,\"updated\":1}]"
sync "note empty text"          400 0 "[{$N,\"base\":0,\"text\":\"\",\"created\":1,\"updated\":1}]"
sync "note 20001 bytes"         400 0 "[{$N,\"base\":0,\"text\":\"$(printf '%020001d' 0)\",\"created\":1,\"updated\":1}]"
sync "note tab"                 400 0 "[{$N,\"base\":0,\"text\":\"a\\tb\",\"created\":1,\"updated\":1}]"
sync "note no updated"          400 0 "[{$N,\"base\":0,\"text\":\"a\",\"created\":1}]"
sync "note created string"      400 0 "[{$N,\"base\":0,\"text\":\"a\",\"created\":\"1\",\"updated\":1}]"
sync "a bad change after good"  400 0 "[$REM,{\"kind\":\"note\",\"id\":\"$N2\",\"deleted\":false}]"
nquery "0|0|0" "nothing written by a refused sync" \
    "SELECT (SELECT count(*) FROM reminders), (SELECT count(*) FROM notes), (SELECT rev FROM sync)"

# boundaries that pass
sync "nothing to sync"          200 0 '[]'
expect_body '"applied":{},"reset":false,"reminders":[],"notes":[],"rev":0,"more":false' \
    "an empty sync"
sync "500 removals of nothing"  200 0 "$(printf '%s' "$MANY" | sed 's/,{[^{]*}]$/]/')"
sync "maximum sizes"            200 0 "[{\"kind\":\"reminder\",\"id\":\"$(nid 90)\",\"deleted\":false,\"text\":\"$(printf '%0200d' 0)\",\"created\":1},{\"kind\":\"note\",\"id\":\"$(nid 91)\",\"base\":0,\"deleted\":false,\"text\":\"$(printf '%020000d' 0)\",\"created\":1,\"updated\":1}]"
nquery "200|20000" "maximum sizes stored" \
    "SELECT (SELECT length(text) FROM reminders), (SELECT length(text) FROM notes)"
sync "remove them"              200 2 "[{\"kind\":\"reminder\",\"id\":\"$(nid 90)\",\"deleted\":true},{\"kind\":\"note\",\"id\":\"$(nid 91)\",\"base\":2,\"deleted\":true}]"
expect_body '"applied":{"00000000000000000000000000000091":4},' "a removal applied"
expect_body '{"id":"00000000000000000000000000000091","text":"","created":1,"updated":1,"rev":4,"deleted":true}' \
    "a removed note comes back emptied"
nquery "1|1" "removed rows stay, emptied" \
    "SELECT (SELECT deleted FROM reminders WHERE text = ''), (SELECT deleted FROM notes WHERE text = '')"

# a new device (since 0) gets no removed rows
sync "first sync of a device"   200 0 "[$REM,$NOTE]"
expect_body '"applied":{"00000000000000000000000000000002":6},"reset":false' "applied note rev"
expect_body '"reminders":[{"id":"00000000000000000000000000000001","text":"buy milk","created":1700000000,"rev":5,"deleted":false}]' \
    "reminder sent back"
expect_body '"notes":[{"id":"00000000000000000000000000000002","text":"# Hi\n- [ ] eggs","created":1700000000,"updated":1700000000,"rev":6,"deleted":false}],"rev":6,"more":false' \
    "note sent back, and the rev"
sync "the same again"           200 6 "[$REM,$NOTE]"
expect_body '"applied":{"00000000000000000000000000000002":6},"reset":false,"reminders":[],"notes":[]' \
    "a change sent twice changes nothing"
nquery "1|1" "no copies of a change sent twice" \
    "SELECT (SELECT count(*) FROM reminders WHERE deleted = 0), (SELECT count(*) FROM notes WHERE deleted = 0)"

# notes: an edit from the rev it started from; one from an older rev is kept as a new note
EDIT="{\"kind\":\"note\",\"id\":\"$N1\",\"base\":6,\"deleted\":false,\"text\":\"on A\",\"created\":1700000000,\"updated\":1700000100}"
sync "edit a note"              200 6 "[$EDIT]"
expect_body '"applied":{"00000000000000000000000000000002":7}' "edit applied"
OLD="{\"kind\":\"note\",\"id\":\"$N1\",\"base\":6,\"deleted\":false,\"text\":\"on B\",\"created\":1700000000,\"updated\":1700000200}"
sync "edit from an older rev"   200 6 "[$OLD]"
expect_body '"applied":{},' "a conflicting edit is not applied"
expect_body '"text":"on A"' "the server's version comes back"
expect_body '"text":"on B","created":1700000000,"updated":1700000200,"rev":8' \
    "the device's version comes back as a new note"
nquery "2|1" "both versions kept" \
    "SELECT count(*), sum(id = '$N1') FROM notes WHERE deleted = 0 AND text IN ('on A', 'on B')"
sync "removal from an older rev" 200 8 "[{\"kind\":\"note\",\"id\":\"$N1\",\"base\":6,\"deleted\":true}]"
nquery "on A|0" "a conflicting removal is dropped" "SELECT text, deleted FROM notes WHERE id = '$N1'"
sync "removal of an unknown note" 200 8 "[{\"kind\":\"note\",\"id\":\"$N2\",\"base\":0,\"deleted\":true}]"
nquery "0" "an unknown removal adds nothing" "SELECT count(*) FROM notes WHERE id = '$N2'"
sync "a note from the future"   200 8 "[{\"kind\":\"note\",\"id\":\"$N2\",\"base\":0,\"deleted\":false,\"text\":\"x\",\"created\":9000000000,\"updated\":9000000000}]"
nquery "1" "a time in the future is now" \
    "SELECT created BETWEEN $NOW AND $NOW + 60 AND updated = created FROM notes WHERE id = '$N2'"

# reminders: removed once, never back
sync "remove a reminder"        200 9 "[{\"kind\":\"reminder\",\"id\":\"$R1\",\"deleted\":true}]"
sync "add it again"             200 9 "[$REM]"
nquery "1|" "a removed reminder stays removed" "SELECT deleted, text FROM reminders WHERE id = '$R1'"

# a page is 100 rows, oldest change first
LOTS=$(i=10; printf '['; while [ $i -lt 130 ]; do
    [ $i -gt 10 ] && printf ','
    printf '{"kind":"reminder","id":"%032d","deleted":false,"text":"r","created":1}' "$i"
    i=$((i + 1)); done; printf ']')
sync "120 reminders"            200 10 "$LOTS"
sync "next page"                200 0 '[]'
expect_body '"more":true' "a device with nothing gets a page and more"
nquery "1" "past a page" "SELECT (SELECT count(*) FROM reminders WHERE deleted = 0) > 100"
# a since past the server's counter (data from a backup) gets everything again
sync "since from the future"    200 999999 '[]'
expect_body '"reset":true' "reset"
expect_body '"text":"on A"' "reset sends the rows"

# ---- music -------------------------------------------------------------------

for route in "GET /api/music" "GET /api/music/albums" "GET /api/music/album?track=1" \
             "GET /api/music/values?field=artist" "GET /api/music/changes" "GET /api/music/charts" \
             "POST /api/music/queue" "POST /api/music/discard" "POST /api/music/scan" \
             "POST /api/music/write" "POST /api/music/save" "GET /api/music/art?hash=$(printf '%064d' 0)&size=full" \
             "POST /api/music/cover" "GET /api/music/moves" "POST /api/music/move" \
             "GET /api/music/qobuz" "POST /api/music/qobuz/start" "GET /api/music/duplicates" \
             "POST /api/music/merge" "GET /api/music/names?field=genre" "POST /api/music/rename" \
             "POST /api/music/remove" "POST /api/music/fix/years" "POST /api/music/fix/compilations" \
             "POST /api/music/fix/bpm" "GET /api/music/bpm" "POST /api/music/bpm/start" \
             "POST /api/music/fix/composers" \
             "POST /api/music/fix/strays" "GET /api/music/musicbrainz" \
             "POST /api/music/musicbrainz/start" "GET /api/music/navidrome" \
             "POST /api/music/navidrome/login" "GET /api/music/navidrome/starred" \
             "GET /api/music/navidrome/playlists" "GET /api/music/navidrome/differences" \
             "POST /api/music/navidrome/sync" \
             "GET /api/music/dap" "POST /api/music/dap/mount" "POST /api/music/dap/unmount" \
             "POST /api/music/dap/name" "POST /api/music/dap/auto" \
             "GET /api/music/dap/items?uuid=0A1B-C2D3" \
             "POST /api/music/dap/items/add" "POST /api/music/dap/items/remove" \
             "POST /api/music/dap/sync" "GET /api/music/proposals" \
             "POST /api/music/proposals/decide" "GET /api/music/history?track=1" \
             "POST /api/music/undo" "POST /api/music/upload/start" \
             "POST /api/music/upload/chunk" "GET /api/music/uploads"; do
    expect 401 "${route#* } needs login" -X "${route%% *}" -H "$J" "$B${route#* }"
done

# same_file DESCRIPTION A B: the two files are byte for byte the same.
same_file() {
    if cmp -s "$2" "$3"; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $1: files differ"; fi
}
LOCK="$TMP/data/music/library.lock"
PW='"password":"smoke test password"'

expect 200 "music overview"    -b "$JAR" "$B/api/music"
expect_body '{"stats":{"tracks":3,"albums":1,"size":' "music counts"
expect_body '"extensions":[{"ext":"flac","tracks":2,' "music extensions"
expect_body "\"configured\":true,\"available\":true,\"root\":\"$M\",\"busy\":null,\"pending\":0,\"queued_scans\":0" "music state"
expect_body '"state":"done","files":4,"parsed":0,"removed":0,"failed":1,"others":[{"ext":"jpg","count":2},{"ext":"[blank]","count":1}]},"running":null' "last whole scan"

expect 200 "albums"            -b "$JAR" "$B/api/music/albums"
expect_body '"album":"Some Album","albumartist":"Some Artist","date":"2001","compilation":"0","genre":null,"composer":[],"warnings":["language","numbers","formats","no_picture"],"tracks":3,"added":' "album row, with its checks"
expect_body '"mixed":["genre"],"changed":[],"empty":["composer"],"missing":["discnumber","composer"],"invalid":["tracknumber","genre"],"several_artists":true,"no_art":true,"cover":null,"mixed_art":false}]' "album row's problems"
ADDED=$(grep -o '"added":[0-9]*' "$TMP/body" | head -1 | grep -o '[0-9]*')
[ "$((ADDED - $(date +%s)))" -le 0 ] && [ "$(($(date +%s) - ADDED))" -lt 600 ] && PASSED=$((PASSED + 1)) ||
    { FAILED=$((FAILED + 1)); echo "FAIL: added is when the scan first saw the tracks: $ADDED"; }
A=$(grep -o '"track":[0-9]*' "$TMP/body" | head -1 | grep -o '[0-9]*')
expect 200 "album"             -b "$JAR" "$B/api/music/album?track=$A"
# JSON of 1 KiB or more goes as gzip to a client that takes it.
curl -s -b "$JAR" -o "$TMP/plain.json" "$B/api/music/album?track=$A"
curl -s -b "$JAR" --compressed -D "$TMP/gz.head" -o "$TMP/gz.json" "$B/api/music/album?track=$A"
[ "$(wc -c <"$TMP/plain.json")" -ge 1024 ] && grep -qi '^content-encoding: gzip' "$TMP/gz.head" &&
    grep -qi '^vary: accept-encoding' "$TMP/gz.head" && cmp -s "$TMP/plain.json" "$TMP/gz.json" &&
    PASSED=$((PASSED + 1)) || { FAILED=$((FAILED + 1)); echo "FAIL: JSON gzip: $(cat "$TMP/gz.head")"; }
# id_of FILE: the id of the track whose path ends in FILE, from the last body.
id_of() {
    grep -o "\"id\":[0-9]*,\"path\":\"[^\"]*$1\"" "$TMP/body" | grep -o '^"id":[0-9]*' |
        grep -o '[0-9]*'
}
T1=$(id_of Album/01.mp3)
T2=$(id_of Album/02.FLAC)
T3=$(id_of Multi/01.flac)
expect_body "\"path\":\"$M/Artist/Album/01.mp3\",\"size\":1523,\"ext\":\"mp3\",\"scanned\":" "track file"
expect_body '"tags":{"title":"Song One","album":"Some Album","artist":"Some Artist","albumartist":"Some Artist","tracknumber":"1/2","discnumber":null,"date":"2001","compilation":"0"' "track tags"
expect_body '"genre":["Rock"],"composer":[]},"pending":{},"pictures":[],"missing":["discnumber","composer"],"invalid":["genre"],"strays":null}' "track problems"
expect_body '"title":"Song Two; Other Title"' "several titles shown joined"
expect_body '"genre":["Rock","Pop"]' "several genres in order"
expect_body '"invalid":["tracknumber","genre"]' "track number without a total is invalid"
expect 400 "album no track"    -b "$JAR" "$B/api/music/album"
expect 400 "album track 0"     -b "$JAR" "$B/api/music/album?track=0"
expect 400 "album track text"  -b "$JAR" "$B/api/music/album?track=x"
expect 404 "album missing"     -b "$JAR" "$B/api/music/album?track=999"
expect 200 "one album row"     -b "$JAR" "$B/api/music/albums?track=$T3"
expect_body "[{\"track\":$A," "albums?track= gives that album"
expect 404 "one album, missing" -b "$JAR" "$B/api/music/albums?track=999"
# Checks (src/checks.h): an album of the cache only, in Cyrillic, dated
# next year, in Latin letters and this year after.
NEXT_YEAR=$(( $(date -u +%Y) + 1 ))
sqlite3 "$MDB" "INSERT INTO tracks (path, size, ext, scanned, title, album, albumartist, artist,
                tracknumber, discnumber, date, compilation)
                VALUES ('$M/check/1.flac', 1, 'flac', 1, 'Группа крови', 'Кино', 'Kino', 'Kino',
                '1/1', '1/1', '$NEXT_YEAR', '0')"
TC=$(sqlite3 "$MDB" "SELECT id FROM tracks WHERE path = '$M/check/1.flac'")
expect 200 "album checks"      -b "$JAR" "$B/api/music/albums?track=$TC"
expect_body '"warnings":["non_latin","no_picture","future"],' "another script, no picture, a year to come"
sqlite3 "$MDB" "UPDATE tracks SET title = 'Gruppa krovi', album = 'Kino', date = '$(date -u +%Y)'
                WHERE id = $TC"
expect 200 "album checks, fixed" -b "$JAR" "$B/api/music/albums?track=$TC"
expect_body '"warnings":["no_picture"],' "only the picture is left to look at"
sqlite3 "$MDB" "DELETE FROM tracks WHERE id = $TC"
expect 400 "one album, bad id" -b "$JAR" "$B/api/music/albums?track=x"
# Every track, searched and in pages of 25 (the DAP's All tracks).
TR=/api/music/tracks
NTR=$(sqlite3 "$MDB" "SELECT count(*) FROM tracks")
expect 200 "tracks"            -b "$JAR" "$B$TR"
expect_body "\"total\":$NTR}" "every track counted"
expect_body '{"tracks":[{"id":' "tracks listed"
expect 200 "tracks, a search"  -b "$JAR" "$B$TR?q=song%20TWO"
expect_body '"title":"Song Two; Other Title"' "found, case aside"
expect_body '"total":2}' "both tracks called Song Two, no other"
expect 200 "tracks, by album"  -b "$JAR" "$B$TR?q=some%20album"
expect_body "\"total\":$(sqlite3 "$MDB" "SELECT count(*) FROM tracks WHERE album = 'Some Album'")}" "an album's tracks"
expect 200 "tracks, nothing"   -b "$JAR" "$B$TR?q=zzzz"
expect_body '{"tracks":[],"total":0}' "nothing found"
expect 200 "tracks, past the end" -b "$JAR" "$B$TR?offset=1000000"
expect_body "{\"tracks\":[],\"total\":$NTR}" "an empty page, the same total"
expect 200 "tracks, q 200"     -b "$JAR" "$B$TR?q=$(printf '%0200d' 0)"
expect 400 "tracks, q 201"     -b "$JAR" "$B$TR?q=$(printf '%0201d' 0)"
expect_body "query parameter 'q' must be at most 200 bytes of text" "q message"
expect 400 "tracks, q newline" -b "$JAR" "$B$TR?q=a%0Ab"
expect 400 "tracks, offset -1" -b "$JAR" "$B$TR?offset=-1"
expect_body "query parameter 'offset' must be a whole number from 0 to 1000000" "offset message"
expect 400 "tracks, offset text" -b "$JAR" "$B$TR?offset=x"
expect 400 "tracks, offset 1000001" -b "$JAR" "$B$TR?offset=1000001"
expect 400 "tracks, offset 1x" -b "$JAR" "$B$TR?offset=1x"
expect 405 "tracks is GET only" -b "$JAR" -X POST -H "$J" -d '{}' "$B$TR"
expect 200 "artist values"     -b "$JAR" "$B/api/music/values?field=artist"
expect_body '["Some Artist","Some Artist; Other Artist"]' "artist values"
expect 200 "genre values"      -b "$JAR" "$B/api/music/values?field=genre"
expect_body '["Pop","Rock"]' "genre values"
expect 200 "composer values"   -b "$JAR" "$B/api/music/values?field=composer"
expect_body '[]' "no composers yet"
expect 400 "values, bad field" -b "$JAR" "$B/api/music/values?field=title"
expect 400 "values, no field"  -b "$JAR" "$B/api/music/values"
expect 200 "charts"            -b "$JAR" "$B/api/music/charts"
expect_body '{"genres":[{"genre":"Pop","albums":1},{"genre":"Rock","albums":1}],"dates":[{"date":"2001","albums":1}]}' "charts: albums by genre and date"

# Possible duplicates, by the planned tags; merging names queues changes.
expect 200 "duplicates"        -b "$JAR" "$B/api/music/duplicates"
expect_body "\"name\":{\"rows\":[{\"key\":\"somealbum someartist\",\"id\":$T2,\"album\":\"Some Album\",\"albumartist\":\"Some Artist\",\"folder\":\"$M/Artist/Album\",\"tracks\":2},{\"key\":\"somealbum someartist\",\"id\":$T3,\"album\":\"Some Album\",\"albumartist\":\"Some Artist\",\"folder\":\"$M/Artist/Multi\",\"tracks\":1}],\"more\":false}" "one album in two folders"
expect_body '"names":{"artist":{"rows":[],"more":false},"albumartist":{"rows":[],"more":false},"composer":{"rows":[],"more":false},"genre":{"rows":[],"more":false},"people":{"rows":[],"more":false}}' "no name duplicates yet"
DQ="{\"edits\":[{\"track\":$T1,\"field\":\"isrc\",\"value\":\"USAAA0000001\"},{\"track\":$T2,\"field\":\"isrc\",\"value\":\"us-aaa-00-00001\"}"
DQ="$DQ,{\"track\":$T1,\"field\":\"musicbrainz_trackid\",\"value\":\"ABC-1\"},{\"track\":$T3,\"field\":\"musicbrainz_trackid\",\"value\":\"abc1\"}"
DQ="$DQ,{\"track\":$T1,\"field\":\"title\",\"value\":\"Song\"},{\"track\":$T2,\"field\":\"title\",\"value\":\"song!\"},{\"track\":$T2,\"field\":\"artist\",\"value\":\"some artist\"}"
DQ="$DQ,{\"track\":$T1,\"field\":\"genre\",\"value\":[\"hiphop\",\"rock\"]},{\"track\":$T2,\"field\":\"genre\",\"value\":[\"hip-hop\"]}"
DQ="$DQ,{\"track\":$T1,\"field\":\"composer\",\"value\":[\"Händel\"]},{\"track\":$T2,\"field\":\"composer\",\"value\":[\"Handel\"]}"
DQ="$DQ,{\"track\":$T3,\"field\":\"albumartist\",\"value\":\"Other Artist\"},{\"track\":$T1,\"field\":\"barcode\",\"value\":\"0123\"},{\"track\":$T3,\"field\":\"barcode\",\"value\":\"0123\"}]}"
post "queue duplicates"        200 /api/music/queue "$DQ"
expect 200 "duplicates planned" -b "$JAR" "$B/api/music/duplicates"
expect_body "\"trackid\":{\"rows\":[{\"key\":\"abc1\",\"id\":$T1,\"path\":\"$M/Artist/Album/01.mp3\",\"artist\":\"Some Artist\",\"title\":\"Song\",\"album\":\"Some Album\",\"albumartist\":\"Some Artist\"},{\"key\":\"abc1\",\"id\":$T3," "same MusicBrainz track id"
if grep -q '"isrc":\|"barcode":' "$TMP/body"; then
    FAILED=$((FAILED + 1)); echo "FAIL: ISRC and barcode are not duplicates any more"
else PASSED=$((PASSED + 1)); fi
expect_body "\"title\":{\"rows\":[{\"key\":\"someartist song\",\"id\":$T1," "same artist and title"
expect_body '"name":{"rows":[],"more":false}' "album artists differ: not the same album"
expect_body '"people":{"rows":[{"key":"someartist","field":"albumartist","value":"Some Artist","tracks":2},{"key":"someartist","field":"artist","value":"Some Artist","tracks":1},{"key":"someartist","field":"artist","value":"some artist","tracks":1}],"more":false}' "one person spelled two ways across fields"
expect_body '"artist":{"rows":[{"key":"someartist","value":"Some Artist","tracks":1},{"key":"someartist","value":"some artist","tracks":1}],"more":false}' "artist spellings"
expect_body '"composer":{"rows":[{"key":"handel","value":"Handel","tracks":1},{"key":"handel","value":"Händel","tracks":1}],"more":false}' "composer spellings"
expect_body '"genre":{"rows":[{"key":"hiphop","value":"hip-hop","tracks":1},{"key":"hiphop","value":"hiphop","tracks":1},{"key":"rock","value":"Rock","tracks":1},{"key":"rock","value":"rock","tracks":1}],"more":false}' "genre spellings, a group each"

MG=/api/music/merge
cp "$M/Artist/Album/01.mp3" "$TMP/before.mp3"
post "merge artist"            200 $MG '{"field":"artist","from":["some artist"],"to":"Some Artist"}'
expect_body '"queued":0,"dropped":1,"skipped":0' "back to the file's artist drops the change"
post "merge genre"             200 $MG '{"field":"genre","from":["hiphop"],"to":"hip-hop"}'
expect_body '"queued":1,"dropped":0,"skipped":0' "genre merged in a list"
post "merge composer"          200 $MG '{"field":"composer","from":["Handel"],"to":"Händel"}'
expect_body '"queued":1,"dropped":0,"skipped":0' "composer merged"
post "merge genre, invalid list" 200 $MG '{"field":"genre","from":["Pop"],"to":"pop"}'
expect_body '"queued":0,"dropped":0,"skipped":1' "a list with another invalid genre is skipped"
post "merge nothing to do"     200 $MG '{"field":"albumartist","from":["SOME ARTIST"],"to":"Some Artist"}'
expect_body '"batch":-1,"queued":0,"dropped":0,"skipped":0' "no track has it"
same_file "merging leaves the file alone" "$TMP/before.mp3" "$M/Artist/Album/01.mp3"
query "[\"hip-hop\",\"rock\"]|[\"Händel\"]" "merged lists queued" \
    "SELECT group_concat(value, '|') FROM (SELECT value FROM changes WHERE state = 'pending'
     AND track_id = $T1 AND field IN ('genre', 'composer') ORDER BY field DESC)"
expect 200 "duplicates merged" -b "$JAR" "$B/api/music/duplicates"
expect_body '"names":{"artist":{"rows":[],"more":false},"albumartist":{"rows":[],"more":false},"composer":{"rows":[],"more":false},"genre":{"rows":[{"key":"rock","value":"Rock","tracks":1},{"key":"rock","value":"rock","tracks":1}],"more":false},"people":{"rows":[],"more":false}}' "merged names are gone, the skipped one stays"

expect 415 "merge needs json"  -b "$JAR" -d '{"field":"artist"}' "$B$MG"
post "merge no field"          400 $MG '{"from":["a"],"to":"A"}'
expect_body "'field' must be artist, albumartist, composer or genre" "merge field message"
post "merge title"             400 $MG '{"field":"title","from":["a"],"to":"A"}'
post "merge field number"      400 $MG '{"field":1,"from":["a"],"to":"A"}'
post "merge no to"             400 $MG '{"field":"artist","from":["a"]}'
expect_body "'to' must be a string" "merge to message"
post "merge to list"           400 $MG '{"field":"genre","from":["a"],"to":["a"]}'
post "merge to empty"          400 $MG '{"field":"artist","from":["a"],"to":""}'
expect_body "'artist' is required" "merge to empty message"
post "merge to breaks a rule"  400 $MG '{"field":"genre","from":["hip-hop"],"to":"Hip Hop"}'
expect_body "'genre' may only use lowercase a-z, 0-9, -, & and /, with one space between words" "merge to rule message"
post "merge to too long"       400 $MG "{\"field\":\"artist\",\"from\":[\"a\"],\"to\":\"$(printf '%0501d' 0)\"}"
post "merge no from"           400 $MG '{"field":"artist","to":"A"}'
expect_body "'from' must be a list of 1 to 64 names" "merge from message"
post "merge from string"       400 $MG '{"field":"artist","from":"a","to":"A"}'
post "merge from empty"        400 $MG '{"field":"artist","from":[],"to":"A"}'
post "merge from 65"           400 $MG "{\"field\":\"artist\",\"from\":[$(seq -s, 1 65 | sed 's/[0-9]*/"a"/g')],\"to\":\"A\"}"
post "merge from 64"           200 $MG "{\"field\":\"artist\",\"from\":[$(seq 64 | while read -r i; do printf '"a%*s",' "$i" ''; done | sed 's/,$//')],\"to\":\"A\"}"
post "merge from number"       400 $MG '{"field":"artist","from":[1],"to":"A"}'
expect_body "each name in 'from' must be text of 1 to 4096 bytes" "merge name message"
post "merge from empty name"   400 $MG '{"field":"artist","from":[""],"to":"A"}'
post "merge from control"      400 $MG '{"field":"artist","from":["a\u0001"],"to":"A"}'
post "merge from too long"     400 $MG "{\"field\":\"artist\",\"from\":[\"0$(printf '%4096s' '')\"],\"to\":\"0\"}"
post "merge from longest"      200 $MG "{\"field\":\"artist\",\"from\":[\"0$(printf '%4095s' '')\"],\"to\":\"0\"}"
post "merge from is to"        400 $MG '{"field":"artist","from":["A"],"to":"A"}'
expect_body "each name in 'from' must be given once, and not be 'to'" "merge once message"
post "merge from twice"        400 $MG '{"field":"artist","from":["a","a"],"to":"A"}'
post "merge another name"      400 $MG '{"field":"artist","from":["Other Artist"],"to":"Some Artist"}'
expect_body "'Other Artist' is not another spelling of 'Some Artist'" "merge spelling message"
post "merge no letters"        400 $MG '{"field":"artist","from":["?"],"to":"!"}'
post "discard the duplicates"  200 /api/music/discard '{"all":true}'
query "0" "nothing pending after the duplicates" "SELECT count(*) FROM changes"

# Names: every name of a field with its tracks and albums; rename and
# remove a name on every track.
NM=/api/music/names
expect 200 "artist names"      -b "$JAR" "$B$NM?field=artist"
expect_body '{"names":{"rows":[{"name":"Some Artist","tracks":2,"albums":1},{"name":"Some Artist; Other Artist","tracks":1,"albums":1}],"more":false}}' "artist names with counts"
expect 200 "genre names"       -b "$JAR" "$B$NM?field=genre"
expect_body '{"names":{"rows":[{"name":"Pop","tracks":1,"albums":1},{"name":"Rock","tracks":3,"albums":1}],"more":false}}' "genre names with counts"
expect 200 "albumartist names" -b "$JAR" "$B$NM?field=albumartist"
expect_body '{"names":{"rows":[{"name":"Some Artist","tracks":3,"albums":1}],"more":false}}' "album artist names"
expect 200 "composer names"    -b "$JAR" "$B$NM?field=composer"
expect_body '{"names":{"rows":[],"more":false}}' "no composer names"
expect 200 "albums of a genre" -b "$JAR" "$B$NM?field=genre&name=Rock"
expect_body '"album":"Some Album","albumartist":"Some Artist","tracks":3}],"more":false}}' "albums of a name, its first track"
expect 200 "albums of an artist" -b "$JAR" "$B$NM?field=artist&name=Some%20Artist"
expect_body '"album":"Some Album","albumartist":"Some Artist","tracks":2}]' "albums of an artist"
expect 200 "albums of no name" -b "$JAR" "$B$NM?field=artist&name=Nobody"
expect_body '{"albums":{"rows":[],"more":false}}' "a name no track has"
expect 400 "names, no field"   -b "$JAR" "$B$NM"
expect_body "query parameter 'field' must be artist, albumartist, composer or genre" "names field message"
expect 400 "names, title"      -b "$JAR" "$B$NM?field=title"
expect 400 "names, empty name" -b "$JAR" "$B$NM?field=genre&name="
expect_body "query parameter 'name' must be text of 1 to 4096 bytes" "names name message"
expect 400 "names, control"    -b "$JAR" "$B$NM?field=genre&name=a%01"
expect 400 "names, bad escape"  -b "$JAR" "$B$NM?field=genre&name=%zz"
expect 414 "names, name past the path limit" -b "$JAR" "$B$NM?field=genre&name=$(printf '%2048s' '' | tr ' ' a)"

RN=/api/music/rename
cp "$M/Artist/Album/01.mp3" "$TMP/before.mp3"
post "rename artist"           200 $RN '{"field":"artist","from":"Some Artist","to":"The Some Artist"}'
expect_body '"queued":2,"dropped":0,"skipped":0' "artist renamed on its tracks"
expect 200 "names renamed"     -b "$JAR" "$B$NM?field=artist"
expect_body '"rows":[{"name":"Some Artist; Other Artist","tracks":1,"albums":1},{"name":"The Some Artist","tracks":2,"albums":1}]' "names are planned"
post "rename back"             200 $RN '{"field":"artist","from":"The Some Artist","to":"Some Artist"}'
expect_body '"queued":0,"dropped":2,"skipped":0' "back to the files' name drops the changes"
post "rename genre"            200 $RN '{"field":"genre","from":"Rock","to":"rock"}'
expect_body '"queued":2,"dropped":0,"skipped":1' "a list with another invalid genre is skipped"
post "rename genre to one it has" 200 $RN '{"field":"genre","from":"Pop","to":"rock"}'
expect_body '"queued":0,"dropped":0,"skipped":1' "still invalid: skipped"
post "rename nothing to do"    200 $RN '{"field":"composer","from":"Nobody","to":"Somebody"}'
expect_body '"batch":-1,"queued":0,"dropped":0,"skipped":0' "no track has it"
same_file "renaming leaves the file alone" "$TMP/before.mp3" "$M/Artist/Album/01.mp3"

RM=/api/music/remove
post "remove genre, still invalid" 200 $RM '{"field":"genre","name":"Pop"}'
expect_body '"queued":0,"dropped":0,"skipped":1' "Rock is left: skipped"
expect 200 "genre names planned" -b "$JAR" "$B$NM?field=genre"
expect_body '{"names":{"rows":[{"name":"Pop","tracks":1,"albums":1},{"name":"Rock","tracks":1,"albums":1},{"name":"rock","tracks":2,"albums":1}],"more":false}}' "renamed where valid"
post "remove the last genre"   200 $RM '{"field":"genre","name":"rock"}'
expect_body '"queued":2,"dropped":0,"skipped":0' "a genre may be left out"
post "queue composers"         200 /api/music/queue "{\"edits\":[{\"track\":$T1,\"field\":\"composer\",\"value\":[\"Bach\"]},{\"track\":$T2,\"field\":\"composer\",\"value\":[\"Bach\",\"Händel\"]}]}"
post "remove composer"         200 $RM '{"field":"composer","name":"Bach"}'
expect_body '"queued":1,"dropped":0,"skipped":1' "the last composer stays"
query "[\"Bach\"]|[\"Händel\"]" "composers planned" \
    "SELECT group_concat(value, '|') FROM (SELECT value FROM changes WHERE state = 'pending'
     AND field = 'composer' ORDER BY value)"
same_file "removing leaves the file alone" "$TMP/before.mp3" "$M/Artist/Album/01.mp3"

expect 415 "rename needs json" -b "$JAR" -d '{"field":"artist"}' "$B$RN"
post "rename no field"         400 $RN '{"from":"a","to":"A"}'
expect_body "'field' must be artist, albumartist, composer or genre" "rename field message"
post "rename title"            400 $RN '{"field":"title","from":"a","to":"A"}'
post "rename no to"            400 $RN '{"field":"artist","from":"a"}'
expect_body "'to' must be a string" "rename to message"
post "rename to empty"         400 $RN '{"field":"artist","from":"a","to":""}'
post "rename to breaks a rule" 400 $RN '{"field":"genre","from":"a","to":"Hip Hop"}'
expect_body "'genre' may only use lowercase" "rename to rule message"
post "rename to too long"      400 $RN "{\"field\":\"artist\",\"from\":\"a\",\"to\":\"$(printf '%0501d' 0)\"}"
post "rename to longest"       200 $RN "{\"field\":\"artist\",\"from\":\"a\",\"to\":\"$(printf '%0500d' 0)\"}"
post "rename no from"          400 $RN '{"field":"artist","to":"A"}'
expect_body "'from' must be text of 1 to 4096 bytes" "rename from message"
post "rename from list"        400 $RN '{"field":"artist","from":["a"],"to":"A"}'
post "rename from empty"       400 $RN '{"field":"artist","from":"","to":"A"}'
post "rename from control"     400 $RN '{"field":"artist","from":"a\u0001","to":"A"}'
post "rename from too long"    400 $RN "{\"field\":\"artist\",\"from\":\"0$(printf '%4096s' '')\",\"to\":\"0\"}"
post "rename from longest"     200 $RN "{\"field\":\"artist\",\"from\":\"0$(printf '%4095s' '')\",\"to\":\"0\"}"
post "rename from is to"       400 $RN '{"field":"artist","from":"A","to":"A"}'
expect_body "'from' and 'to' must differ" "rename differ message"
expect 415 "remove needs json" -b "$JAR" -d '{"field":"genre"}' "$B$RM"
post "remove artist"           400 $RM '{"field":"artist","name":"a"}'
expect_body "'field' must be composer or genre" "remove field message"
post "remove no field"         400 $RM '{"name":"a"}'
post "remove no name"          400 $RM '{"field":"genre"}'
expect_body "'name' must be text of 1 to 4096 bytes" "remove name message"
post "remove name empty"       400 $RM '{"field":"genre","name":""}'
post "remove name too long"    400 $RM "{\"field\":\"genre\",\"name\":\"0$(printf '%4096s' '')\"}"
post "remove name longest"     200 $RM "{\"field\":\"genre\",\"name\":\"0$(printf '%4095s' '')\"}"
post "discard the names"       200 /api/music/discard '{"all":true}'
query "0" "nothing pending after the names" "SELECT count(*) FROM changes"

# Queueing changes writes no file.
Q=/api/music/queue
cp "$M/Artist/Album/01.mp3" "$TMP/before.mp3"
post "queue album fields"      200 $Q "{\"album\":$T1,\"set\":{\"date\":\"1999\",\"genre\":[\"rock\",\"pop\"],\"composer\":[\"Bach\",\"Händel\"]}}"
expect_body '"batch":1,"queued":9,"dropped":0' "one change per tag and track, one batch"
same_file "queueing leaves the file alone" "$TMP/before.mp3" "$M/Artist/Album/01.mp3"
expect 200 "album row planned" -b "$JAR" "$B/api/music/albums?track=$T1"
expect_body '"date":"1999","compilation":"0","genre":["rock","pop"],"composer":["Bach","Händel"],"warnings":["language","numbers","formats","no_picture"],"tracks":3,"added":' "row shows the planned values"
expect_body '"mixed":[],"changed":["date","genre","composer"]' "row shows what changes"
post "queue the same again"    200 $Q "{\"album\":$T1,\"set\":{\"date\":\"1999\"}}"
expect_body '"queued":0,"dropped":0' "the same pending value is not queued again"
post "queue track fields"      200 $Q "{\"edits\":[{\"track\":$T1,\"field\":\"title\",\"value\":\"New Title\"},{\"track\":$T1,\"field\":\"tracknumber\",\"value\":\"1/3\"},{\"track\":$T2,\"field\":\"tracknumber\",\"value\":\"2/3\"},{\"track\":$T3,\"field\":\"tracknumber\",\"value\":\"3/3\"},{\"track\":$T3,\"field\":\"title\",\"value\":\"Song Three\"},{\"track\":$T1,\"field\":\"isrc\",\"value\":\"\"}]}"
expect_body '"batch":2,"queued":5,"dropped":0' "queue several tracks (removing an absent tag is nothing)"
post "back to the file value"  200 $Q "{\"edits\":[{\"track\":$T1,\"field\":\"title\",\"value\":\"Song One\"}]}"
expect_body '"queued":0,"dropped":1' "the file's own value drops the pending change"
post "queue title again"       200 $Q "{\"edits\":[{\"track\":$T1,\"field\":\"title\",\"value\":\"New Title\"}]}"
expect 200 "album with pending" -b "$JAR" "$B/api/music/album?track=$T1"
expect_body '"pending":{"title":"New Title","tracknumber":"1/3","date":"1999","genre":["rock","pop"],"composer":["Bach","Händel"]},"pictures":[],"missing":["discnumber"],"invalid":[]' "album shows pending changes and planned problems"
expect 200 "composer values, pending" -b "$JAR" "$B/api/music/values?field=composer"
expect_body '["Bach","Händel"]' "values include pending ones"
expect 200 "overview pending"  -b "$JAR" "$B/api/music"
expect_body '"pending":14,' "overview counts pending changes"

expect 415 "queue needs json"  -b "$JAR" -d "{\"album\":$T1}" "$B$Q"
post "queue neither"           400 $Q '{}'
expect_body "give either 'album' and 'set', or 'edits'" "shape message"
post "queue both"              400 $Q "{\"album\":$T1,\"set\":{\"date\":\"1\"},\"edits\":[]}"
post "queue album bad id"      400 $Q '{"album":"x","set":{"date":"1"}}'
post "queue album id 0"        400 $Q '{"album":0,"set":{"date":"1"}}'
post "queue album missing"     404 $Q '{"album":999,"set":{"date":"1"}}'
post "queue no set"            400 $Q "{\"album\":$T1}"
post "queue set not object"    400 $Q "{\"album\":$T1,\"set\":[]}"
post "queue set empty"         400 $Q "{\"album\":$T1,\"set\":{}}"
post "queue unknown tag"       400 $Q "{\"album\":$T1,\"set\":{\"comment\":\"x\"}}"
expect_body "'comment' is not a tag that can be changed" "unknown tag message"
post "queue sort tag"          400 $Q "{\"album\":$T1,\"set\":{\"titlesort\":\"x\"}}"
post "queue navidrome id"      400 $Q "{\"album\":$T1,\"set\":{\"navidrome_id\":\"x\"}}"
post "queue tag twice"         400 $Q "{\"album\":$T1,\"set\":{\"date\":\"1\",\"date\":\"2\"}}"
expect_body "'date' is set twice" "twice message"
post "queue date not a year"   400 $Q "{\"album\":$T1,\"set\":{\"date\":\"1999-01-02\"}}"
expect_body "'date' must be a year" "date message"
post "queue date 0"            400 $Q "{\"album\":$T1,\"set\":{\"date\":\"0\"}}"
post "queue date empty"        400 $Q "{\"album\":$T1,\"set\":{\"date\":\"\"}}"
expect_body "'date' is required" "required message"
post "queue date number"       400 $Q "{\"album\":$T1,\"set\":{\"date\":1999}}"
post "queue genre capitals"    400 $Q "{\"album\":$T1,\"set\":{\"genre\":[\"Jazz\"]}}"
expect_body "'genre' may only use lowercase a-z, 0-9, -, & and /, with one space between words" "genre message"
post "queue genre two spaces"  400 $Q "{\"album\":$T1,\"set\":{\"genre\":[\"hip  hop\"]}}"
post "queue genre end space"   400 $Q "{\"album\":$T1,\"set\":{\"genre\":[\"rock \"]}}"
post "queue genre comma"       400 $Q "{\"album\":$T1,\"set\":{\"genre\":[\"rock,pop\"]}}"
post "queue genre string"      400 $Q "{\"album\":$T1,\"set\":{\"genre\":\"rock\"}}"
expect_body "'genre' must be a list of at most 64 strings" "list message"
post "queue genre none"        200 $Q "{\"edits\":[{\"track\":$T1,\"field\":\"genre\",\"value\":[]}]}"
expect_body '"queued":1,"dropped":0' "genre may be left out"
expect 200 "album row, no genre" -b "$JAR" "$B/api/music/albums?track=$T1"
expect_body '"mixed":["genre"],"changed":["title","tracknumber","date","genre","composer"],"empty":["genre"],"missing":["discnumber"],"invalid":[]' "a track without genre: empty, not missing"
post "queue genre words"       200 $Q "{\"edits\":[{\"track\":$T1,\"field\":\"genre\",\"value\":[\"pop rock\",\"r&b\",\"rock/pop\"]}]}"
expect_body '"queued":1,"dropped":0' "genres of words with & and /"
post "queue genre back"        200 $Q "{\"edits\":[{\"track\":$T1,\"field\":\"genre\",\"value\":[\"rock\",\"pop\"]}]}"
post "queue genre not strings" 400 $Q "{\"album\":$T1,\"set\":{\"genre\":[1]}}"
post "queue genre too many"    400 $Q "{\"album\":$T1,\"set\":{\"genre\":[$(seq -s, 1 65 | sed 's/[0-9]*/"g&"/g')]}}"
post "queue composer empty"    400 $Q "{\"album\":$T1,\"set\":{\"composer\":[\"\"]}}"
post "queue compilation yes"   400 $Q "{\"album\":$T1,\"set\":{\"compilation\":\"yes\"}}"
post "queue compilation bool"  400 $Q "{\"album\":$T1,\"set\":{\"compilation\":true}}"
post "queue bpm 0"             400 $Q "{\"album\":$T1,\"set\":{\"bpm\":\"0\"}}"
post "queue bpm on album"      200 $Q "{\"album\":$T1,\"set\":{\"bpm\":\"120\"}}"
post "queue bpm cleared"       200 $Q "{\"album\":$T1,\"set\":{\"bpm\":\"\"}}"
expect_body '"queued":0' "clearing a bpm the files lack queues nothing"
post "queue title empty"       400 $Q "{\"album\":$T1,\"set\":{\"title\":\"\"}}"
post "queue title newline"     400 $Q "{\"album\":$T1,\"set\":{\"title\":\"a\\nb\"}}"
post "queue title too long"    400 $Q "{\"album\":$T1,\"set\":{\"title\":\"$(printf '%0501d' 0)\"}}"
post "queue title max"         200 $Q "{\"album\":$T1,\"set\":{\"isrc\":\"$(printf '%0500d' 0)\"}}"
post "queue edits not list"    400 $Q '{"edits":{}}'
post "queue edits empty"       400 $Q '{"edits":[]}'
post "queue edits too many"    400 $Q "{\"edits\":[$(seq -s, 1 2001 | sed 's/[0-9]*/{}/g')]}"
post "queue edit not object"   400 $Q '{"edits":[1]}'
post "queue edit no track"     400 $Q '{"edits":[{"field":"title","value":"x"}]}'
post "queue edit no field"     400 $Q "{\"edits\":[{\"track\":$T1,\"value\":\"x\"}]}"
post "queue edit no value"     400 $Q "{\"edits\":[{\"track\":$T1,\"field\":\"title\"}]}"
post "queue edit bad number"   400 $Q "{\"edits\":[{\"track\":$T1,\"field\":\"tracknumber\",\"value\":\"4/3\"}]}"
expect_body "'tracknumber' must be two positive whole numbers like 3/12" "number message"
post "queue edit no total"     400 $Q "{\"edits\":[{\"track\":$T1,\"field\":\"discnumber\",\"value\":\"1\"}]}"
post "queue edit twice"        400 $Q "{\"edits\":[{\"track\":$T1,\"field\":\"bpm\",\"value\":\"1\"},{\"track\":$T1,\"field\":\"bpm\",\"value\":\"2\"}]}"
expect_body "'bpm' of one track is changed twice" "edit twice message"
post "queue edit missing track" 404 $Q '{"edits":[{"track":999,"field":"bpm","value":"1"}]}'
post "queue edit sort tag"     400 $Q "{\"edits\":[{\"track\":$T1,\"field\":\"albumsort\",\"value\":\"x\"}]}"

# The pending changes by album and track, and discarding them.
expect 200 "changes"           -b "$JAR" "$B/api/music/changes"
expect_body "\"track\":$T1,\"path\":\"$M/Artist/Album/01.mp3\",\"album\":\"Some Album\",\"albumartist\":\"Some Artist\",\"title\":\"Song One\",\"field\":\"date\",\"value\":\"1999\",\"now\":\"2001\"" "pending change with its album and the file's value"
expect_body '"field":"genre","value":"[\"rock\",\"pop\"]","now":"[\"Rock\"]"' "list values as JSON"
expect_body '"history":[],"count":17' "count and empty history"
expect_body '"blocked":[]' "the write would refuse no track (a missing disc number becomes 1/1)"
D=/api/music/discard
post "isrc back as in the files" 200 $Q "{\"album\":$T1,\"set\":{\"isrc\":\"\"}}"
expect_body '"queued":0,"dropped":3' "back to the files' value drops the changes"
post "discard no key"          400 $D '{}'
expect_body "give exactly one of 'track', 'album', 'removed' or 'all'" "discard message"
post "discard two keys"        400 $D "{\"track\":$T1,\"album\":$T1}"
post "discard bad track"       400 $D '{"track":"x"}'
post "discard track 0"         400 $D '{"track":0}'
post "discard missing track"   404 $D '{"track":999}'
post "discard bad album"       400 $D '{"album":-1}'
post "discard missing album"   404 $D '{"album":999}'
post "discard removed false"   400 $D '{"removed":false}'
post "discard removed number"  400 $D '{"removed":1}'
post "discard removed"         200 $D '{"removed":true}'
expect_body '{"discarded":0}' "no removed tracks"
post "discard all false"       400 $D '{"all":false}'
expect_body "'all' must be true" "all message"
post "discard all and a track" 400 $D "{\"all\":true,\"track\":$T1}"
expect 415 "discard needs json" -b "$JAR" -d "{\"track\":$T1}" "$B$D"

# Starting the services: the password, then nothing may be running. (The
# right password with something to do runs the root action through sudo,
# which is not tried here: on a server it would start the real service.)
W=/api/music/write
S=/api/music/scan
post "write no password"       400 $W '{}'
post "write wrong password"    403 $W '{"password":"nope"}'
expect 415 "write needs json"  -b "$JAR" -d '{"password":"x"}' "$B$W"
post "scan no password"        400 $S '{}'
post "scan wrong password"     403 $S '{"password":"nope"}'
expect 415 "scan needs json"   -b "$JAR" -d '{"password":"x"}' "$B$S"
post "scan bad track"          400 $S "{$PW,\"track\":\"x\"}"
post "scan missing track"      404 $S "{$PW,\"track\":999}"
query "0" "refused scans queue nothing" "SELECT count(*) FROM scans WHERE state = 'queued'"

# Save: the pending changes of one album, without the password up to 100
# tracks. The root action is not installed here (500), but the album's
# tracks are listed for the write, and the write service writes only them.
SV=/api/music/save
post "save no track"           400 $SV '{}'
post "save bad track"          400 $SV '{"track":"x"}'
post "save missing track"      404 $SV '{"track":999}'
expect 415 "save needs json"   -b "$JAR" -d "{\"track\":$T1}" "$B$SV"
# Another album (a track the files do not have: the write never reaches it).
sqlite3 "$MDB" "INSERT INTO tracks (path, size, ext, scanned, title, album, albumartist)
                VALUES ('$M/Other/1.mp3', 1, 'mp3', 1, 'O', 'Other', 'Other Artist')"
TO=$(sqlite3 "$MDB" "SELECT id FROM tracks WHERE album = 'Other'")
post "save, nothing pending"   409 $SV "{\"track\":$TO}"
expect_body "this album has no changes to save" "save says there is nothing"
post "save, no action here"    500 $SV "{\"track\":$T1}"
query "3" "save lists the album's tracks" "SELECT count(*) FROM write_scope"
query "music-save|{\"album_of_track\":$T1,\"tracks\":3}|failed: the action did not start the service" \
    "save is recorded" "SELECT action, detail, result FROM audit ORDER BY id DESC LIMIT 1"
post "write all, no action here" 500 $W "{$PW}"
query "0" "writing everything lists no tracks" "SELECT count(*) FROM write_scope"
post "save again"              500 $SV "{\"track\":$T1}"
# An album of 101 tracks with a change each is a massive write: the password.
sqlite3 "$MDB" "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 101)
  INSERT INTO tracks (path, size, ext, scanned, title, album, albumartist)
  SELECT '$M/Big/' || i || '.mp3', 1, 'mp3', 1, 'T' || i, 'Big', 'Big Artist' FROM n;
  INSERT INTO changes (batch, track_id, field, value)
  SELECT 98, id, 'date', '2001' FROM tracks WHERE album = 'Big'"
BIG=$(sqlite3 "$MDB" "SELECT id FROM tracks WHERE album = 'Big' LIMIT 1")
post "save massive, no password" 400 $SV "{\"track\":$BIG}"
post "save massive, wrong password" 403 $SV "{\"track\":$BIG,\"password\":\"nope\"}"
query "3" "a refused save leaves the scope" "SELECT count(*) FROM write_scope"
sqlite3 "$MDB" "DELETE FROM changes WHERE batch = 98; DELETE FROM tracks WHERE album = 'Big'"
# A change on another album, which the scoped write leaves pending.
sqlite3 "$MDB" "INSERT INTO changes (batch, track_id, field, value) VALUES (97, $TO, 'date', '2002')"

# While a service holds the library lock, the server writes nothing.
flock "$LOCK" sleep 12 &
LOCKER=$!
sleep 0.3
expect 200 "overview while busy" -b "$JAR" "$B/api/music"
expect_body '"busy":"' "overview shows the library busy"
post "queue while busy"        409 $Q "{\"album\":$T1,\"set\":{\"date\":\"2000\"}}"
expect_body "the library is busy" "busy message"
post "discard while busy"      409 $D "{\"track\":$T1}"
post "merge while busy"        409 /api/music/merge '{"field":"artist","from":["some artist"],"to":"Some Artist"}'
post "years while busy"        409 /api/music/fix/years '{}'
post "composers while busy"    409 /api/music/fix/composers '{}'
post "strays while busy"       409 /api/music/fix/strays "{\"album\":$T1}"
post "scan while busy"         409 $S "{$PW}"
post "write while busy"        409 $W "{$PW}"
post "move while busy"         409 /api/music/move "{$PW}"
service 1 "music-move while busy" music-move
logged "the library is busy" "move refuses while another service runs"
service 1 "music-write while busy" music-write
logged "the library is busy" "service refuses while another runs"
service 1 "music-scan while busy" music-scan
wait "$LOCKER"
# A short write by the server (shared lock): the service waits for it.
flock -s "$LOCK" sleep 1 &
LOCKER=$!
sleep 0.2

# The write service writes the pending changes, track by track: the disc
# numbers are missing, so each track is set to 1/1 (a warning).
service 0 "music-write"        music-write
logged "3 tracks written; 0 changes done, 14 with warnings, 0 failed" "write counts"
wait "$LOCKER"
query "1|0" "the scoped write left the other album, and emptied the scope" \
    "SELECT (SELECT count(*) FROM changes WHERE state = 'pending' AND track_id = $TO),
            (SELECT count(*) FROM write_scope)"
sqlite3 "$MDB" "DELETE FROM changes WHERE batch = 97; DELETE FROM tracks WHERE album = 'Other'"
if tail -c 128 "$M/Artist/Album/01.mp3" | head -c 3 | grep -q TAG; then
    PASSED=$((PASSED + 1)); else FAILED=$((FAILED + 1)); echo "FAIL: TagLib's ID3v1 tag removed"; fi
expect 200 "album after write" -b "$JAR" "$B/api/music/album?track=$T1"
expect_body '"tags":{"title":"New Title","album":"Some Album","artist":"Some Artist","albumartist":"Some Artist","tracknumber":"1/3","discnumber":"1/1","date":"1999","compilation":"0"' "written tags read back"
expect_body '"titlesort":"New Title","albumsort":null' "the sort tag of a changed tag is mirrored, others left"
expect_body '"composersort":"Bach; Händel"' "composer sort joins the composers"
expect_body '"genre":["rock","pop"],"composer":["Bach","Händel"]},"pending":{},"pictures":[],"missing":[],"invalid":[]' "lists written in order; nothing missing"
expect_body '"title":"Song Three"' "several titles replaced by one"
expect 200 "changes after write" -b "$JAR" "$B/api/music/changes"
expect_body '"pending":[],' "nothing pending after the write"
expect_body '"album":"Some Album","albumartist":"Some Artist","title":"New Title","field":"title","value":"New Title",' "history keeps the change, with the track's album and title"
expect_body '"state":"warning","note":"disc number set to 1/1"' "history notes the warning"
query "14|14|0" "written changes are finished, with times" \
    "SELECT count(*), sum(done), sum(started IS NULL OR finished IS NULL) FROM changes"

# Undo: each written change keeps its write (run) and the value it
# replaced; Undo queues those values back for the album, like any edit.
query "1|14" "every written change has its write and the value it replaced" \
    "SELECT count(DISTINCT run), sum(old IS NOT NULL) FROM changes WHERE done = 1"
RUN=$(sqlite3 "$MDB" "SELECT max(run) FROM changes")
OLD_TITLE=$(sqlite3 "$MDB" "SELECT old FROM changes WHERE track_id = $T1 AND field = 'title'")
HIS=/api/music/history
UN=/api/music/undo
expect 200 "album history"         -b "$JAR" "$B$HIS?track=$T1"
expect_body "\"run\":$RUN,\"track\":$T1,\"title\":\"New Title\"" "album history: the write and track"
expect_body "\"field\":\"title\",\"value\":\"New Title\",\"old\":\"$OLD_TITLE\"" "album history: what was replaced"
expect 400 "history no track"      -b "$JAR" "$B$HIS"
expect 400 "history track 0"       -b "$JAR" "$B$HIS?track=0"
expect 400 "history track text"    -b "$JAR" "$B$HIS?track=x"
expect 404 "history unknown track" -b "$JAR" "$B$HIS?track=999999"
post "undo no run"         400 $UN "{\"track\":$T1}"
post "undo run 0"          400 $UN "{\"run\":0,\"track\":$T1}"
post "undo run text"       400 $UN "{\"run\":\"1\",\"track\":$T1}"
post "undo no track"       400 $UN "{\"run\":$RUN}"
post "undo track 0"        400 $UN "{\"run\":$RUN,\"track\":0}"
post "undo unknown track"  404 $UN "{\"run\":$RUN,\"track\":999999}"
post "undo unknown run"    404 $UN "{\"run\":999999,\"track\":$T1}"
expect_body "nothing of that write to undo" "undo unknown run message"
expect 415 "undo needs json" -b "$JAR" -d "{\"run\":$RUN,\"track\":$T1}" "$B$UN"
post "a newer title waits" 200 $Q "{\"edits\":[{\"track\":$T1,\"field\":\"title\",\"value\":\"Newer\"}]}"
post "undo"                200 $UN "{\"run\":$RUN,\"track\":$T1}"
UNDONE=$(sqlite3 "$MDB" "SELECT count(*) FROM changes WHERE state = 'pending' AND value IS NOT 'Newer'")
expect_body "{\"queued\":$UNDONE,\"skipped\":1}" "undo queues the replaced values; a pending tag is left"
query "Newer" "the pending title is kept" \
    "SELECT value FROM changes WHERE state = 'pending' AND track_id = $T1 AND field = 'title'"
query "1" "undo queued the replaced values" \
    "SELECT count(*) > 0 FROM changes c WHERE c.state = 'pending' AND c.value = (SELECT d.old
     FROM changes d WHERE d.run = $RUN AND d.track_id = c.track_id AND d.field = c.field)"
post "discard the undo"    200 /api/music/discard '{"all":true}'
sqlite3 "$MDB" "UPDATE tracks SET title = 'Changed since' WHERE id = $T1"
post "undo, a tag changed since" 200 $UN "{\"run\":$RUN,\"track\":$T1}"
expect_body '"skipped":1}' "a tag changed since is left"
query "0" "nothing queued for the changed tag" \
    "SELECT count(*) FROM changes WHERE state = 'pending' AND track_id = $T1 AND field = 'title'"
sqlite3 "$MDB" "UPDATE tracks SET title = 'New Title' WHERE id = $T1"
post "discard the second undo" 200 /api/music/discard '{"all":true}'
post "write, nothing pending"  409 $W "{$PW}"
expect_body "no pending changes" "nothing to write message"

# A file changed after the last scan: its track is not written, and its
# cache is read again; the other tracks are written.
post "queue genre again"       200 $Q "{\"album\":$T1,\"set\":{\"genre\":[\"blues\"]}}"
sleep 1 # a cp in the second of the write's own reads would look unchanged anyway
cp tests/data/tagged.flac "$M/Artist/Album/02.FLAC"
cp "$M/Artist/Album/02.FLAC" "$TMP/before.flac"
service 0 "music-write, one file changed" music-write
logged "2 tracks written; 2 changes done, 0 with warnings, 1 failed" "write counts with a failure"
logged "the file changed since it was scanned (TRACKNUMBER); scan it again" "failure logged"
same_file "a refused write leaves the file alone" "$TMP/before.flac" "$M/Artist/Album/02.FLAC"
query "2" "the refused file is read again" "SELECT tracknumber FROM tracks WHERE id = $T2"

# The service checks the tags it writes itself: bad values put in the
# table directly (a date that is not a year, a required title emptied) are
# not written, and neither is the track's valid change: a track's changes
# are written together.
sqlite3 "$MDB" "INSERT INTO changes (batch, track_id, field, value) VALUES (99, $T1, 'date', 'abc')"
sqlite3 "$MDB" "INSERT INTO changes (batch, track_id, field, value) VALUES (99, $T1, 'title', '')"
CDATE=$(sqlite3 "$MDB" "SELECT id FROM changes WHERE state = 'pending' AND track_id = $T1 AND field = 'date'")
CTITLE=$(sqlite3 "$MDB" "SELECT id FROM changes WHERE state = 'pending' AND track_id = $T1 AND field = 'title'")
post "queue a valid change too" 200 $Q "{\"edits\":[{\"track\":$T1,\"field\":\"mood\",\"value\":\"calm\"}]}"
CMOOD=$(sqlite3 "$MDB" "SELECT id FROM changes WHERE state = 'pending' AND track_id = $T1 AND field = 'mood'")
expect 200 "changes, bad values" -b "$JAR" "$B/api/music/changes"
expect_body "\"blocked\":[{\"change\":$CTITLE,\"track\":$T1,\"field\":\"title\",\"why\":\"is required\"},{\"change\":$CDATE,\"track\":$T1,\"field\":\"date\",\"why\":\"must be a year: a positive whole number\"}]" "the changes list each bad change, and why"
service 0 "music-write, invalid values" music-write
logged "not written: TITLE is required; DATE must be a year" "service validates the changes"
logged "0 tracks written; 0 changes done, 0 with warnings, 3 failed" "the track's changes fail together"
query "1999|New Title|" "no change of the track written" "SELECT date, title, mood FROM tracks WHERE id = $T1"
query "failed|failed|failed" "the valid change failed with them" \
    "SELECT group_concat(state, '|') FROM changes WHERE id IN ($CDATE, $CTITLE, $CMOOD)"
# A track whose other tags break the rules (track number, genre, composer)
# is written: only the tags the write sets are checked.
query "2||" "the track's other tags break the rules" \
    "SELECT tracknumber, (SELECT group_concat(value) FROM track_values WHERE track_id = $T2 AND field = 'composer'), bpm FROM tracks WHERE id = $T2"
post "queue on a bad track"    200 $Q "{\"edits\":[{\"track\":$T2,\"field\":\"bpm\",\"value\":\"120\"}]}"
expect 200 "changes, a bad track" -b "$JAR" "$B/api/music/changes"
expect_body '"blocked":[]' "its other tags do not block the change"
service 0 "music-write, bad track number" music-write
logged "1 tracks written; 0 changes done, 1 with warnings, 0 failed" "the change is written"
logged "disc number set to 1/1" "the write still fixes the disc number"
query "2|120|1/1" "the change written, the other tags left as they are" \
    "SELECT tracknumber, bpm, discnumber FROM tracks WHERE id = $T2"

# A track removed by a scan: its pending change fails.
post "queue on the other folder" 200 $Q "{\"edits\":[{\"track\":$T3,\"field\":\"mood\",\"value\":\"calm\"}]}"
mv "$M/Artist/Multi" "$TMP/multi.away"
service 0 "scan after removing a folder" music-scan
logged " read, 1 removed, 1 failed" "removed file counted"
service 0 "music-write, file gone" music-write
logged "0 tracks written; 0 changes done, 0 with warnings, 1 failed" "changes for a removed track fail"
expect 200 "changes after removal" -b "$JAR" "$B/api/music/changes"
expect_body '"track":null,"path":null,"album":null,"albumartist":null,"title":null,"field":"mood","value":"calm",' "removed track in the history"
expect_body '"note":"the track is no longer in the library"' "removal note"
mv "$TMP/multi.away" "$M/Artist/Multi"

# Scans the web app queued run first, each its own path.
sqlite3 "$MDB" "INSERT INTO scans (path) VALUES ('$M/Artist/Multi'), ('$M/Artist/Album/01.mp3')"
service 0 "queued scans"       music-scan
logged "scanning $M/Artist/Multi" "first queued scan"
logged "scanning $M/Artist/Album/01.mp3" "second queued scan"
query "done,done" "queued scans ran" \
    "SELECT group_concat(state) FROM (SELECT state FROM scans ORDER BY id DESC LIMIT 2)"
query "$M/Artist/Album/01.mp3" "no whole scan added after them" \
    "SELECT path FROM scans ORDER BY id DESC LIMIT 1"
sqlite3 "$MDB" "INSERT INTO scans (path) VALUES ('/etc')"
service 1 "queued scan outside the library" music-scan
logged "is not in the music folder" "outside path refused"

# The folder is gone (drive not mounted): services and their start refuse.
post "queue for folder test"   200 $Q "{\"album\":$T1,\"set\":{\"bpm\":\"90\"}}"
mv "$M" "$TMP/music.away"
post "write, folder missing"   503 $W "{$PW}"
post "scan, folder missing"    503 $S "{$PW}"
service 1 "music-write, folder missing" music-write
expect 200 "overview, folder missing" -b "$JAR" "$B/api/music"
expect_body '"available":false,' "folder shown missing"
expect_body '"pending":3,' "pending changes kept while the folder is missing"
mv "$TMP/music.away" "$M"

# Album art: a track's pictures are stored once each by their SHA-256, with
# a thumbnail; art.flac has a JPEG front cover (600x600, "front") and a PNG
# back cover (50x30).
FRONT=14119064e0ef22b0b4207937be10d472a2cc547d58567e7c4bb203c0fe55ef15
BACK=468c143e2ba5751d19914f40386f1304e406d5f6d703afc2bf51ae3fdb481c47
ART="$TMP/data/music/art"
mkdir "$M/Artist/Art"
cp tests/data/art.flac "$M/Artist/Art/01.flac"
cp tests/data/art.flac "$M/Artist/Art/02.flac"
scan_path 0 "scan tracks with pictures" "$M/Artist/Art"
logged "2 files, 2 read, 0 removed, 0 failed" "pictures scan counts"
query "$FRONT|image/jpeg|2388|600|600|1
$BACK|image/png|142|50|30|1" "each picture stored once, with its size" \
    "SELECT hash, mime, size, width, height, thumb FROM art ORDER BY mime"
query "0|$FRONT|Front Cover|front
1|$BACK|Back Cover|" "a track's pictures in order" \
    "SELECT position, hash, type, description FROM track_pictures
     WHERE track_id = (SELECT id FROM tracks WHERE path LIKE '%Art/01.flac') ORDER BY position"
for f in "$FRONT" "$FRONT.thumb" "$BACK" "$BACK.thumb"; do
    if [ -f "$ART/$f" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $f not stored"; fi
done
if [ "$(od -An -tx1 -N3 "$ART/$BACK.thumb" | tr -d ' ')" = ffd8ff ]; then
    PASSED=$((PASSED + 1)); else FAILED=$((FAILED + 1)); echo "FAIL: thumbnail is not a JPEG"; fi
TA=$(sqlite3 "$MDB" "SELECT id FROM tracks WHERE path LIKE '%Art/01.flac'")
expect 200 "album with pictures" -b "$JAR" "$B/api/music/album?track=$TA"
expect_body "\"pictures\":[{\"hash\":\"$FRONT\",\"type\":\"Front Cover\",\"description\":\"front\",\"mime\":\"image/jpeg\",\"size\":2388,\"width\":600,\"height\":600,\"thumb\":1},{\"hash\":\"$BACK\",\"type\":\"Back Cover\"" "album lists the pictures"
# The pictures as images: the stored bytes, the type from the art table.
AR="$B/api/music/art"
expect 200 "front cover"        -b "$JAR" "$AR?hash=$FRONT&size=full"
if [ "$(sha256sum < "$TMP/body" | cut -c1-64)" = "$FRONT" ]; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: the picture sent is not the one stored"; fi
expect_header "content-type: image/jpeg"  "picture type"      -b "$JAR" "$AR?hash=$FRONT&size=full"
expect_header "cache-control: private, max-age=31536000, immutable" "picture cached" \
    -b "$JAR" "$AR?hash=$FRONT&size=full"
expect_header "x-content-type-options: nosniff" "picture nosniff" -b "$JAR" "$AR?hash=$FRONT&size=full"
expect_header "content-security-policy: default-src 'self'" "picture CSP" \
    -b "$JAR" "$AR?hash=$FRONT&size=full"
expect_header "content-type: image/png"   "PNG type"          -b "$JAR" "$AR?hash=$BACK&size=full"
expect 200 "thumbnail"          -b "$JAR" "$AR?hash=$BACK&size=thumb"
same_file "the thumbnail is the stored one" "$TMP/body" "$ART/$BACK.thumb"
expect_header "content-type: image/jpeg"  "thumbnail type"    -b "$JAR" "$AR?hash=$BACK&size=thumb"
sqlite3 "$MDB" "UPDATE art SET thumb = 0 WHERE hash = '$BACK'"
expect 200 "no thumbnail: the picture" -b "$JAR" "$AR?hash=$BACK&size=thumb"
same_file "the picture instead of a thumbnail" "$TMP/body" "$ART/$BACK"
sqlite3 "$MDB" "UPDATE art SET mime = NULL WHERE hash = '$BACK'"
expect 404 "a type nylm does not show" -b "$JAR" "$AR?hash=$BACK&size=full"
mv "$ART/$FRONT.thumb" "$TMP/thumb.away"
expect 404 "thumbnail file missing" -b "$JAR" "$AR?hash=$FRONT&size=thumb"
mv "$TMP/thumb.away" "$ART/$FRONT.thumb"
expect 404 "picture not stored" -b "$JAR" "$AR?hash=$(printf '%064d' 0)&size=full"
expect 400 "art no hash"        -b "$JAR" "$AR?size=full"
expect 400 "art hash short"     -b "$JAR" "$AR?hash=${FRONT%?}&size=full"
expect 400 "art hash long"      -b "$JAR" "$AR?hash=${FRONT}0&size=full"
expect 400 "art hash capitals"  -b "$JAR" "$AR?hash=$(echo "$FRONT" | tr a-f A-F)&size=full"
expect 400 "art hash path"      -b "$JAR" "$AR?hash=..%2F..%2F..%2Fetc%2Fpasswd&size=full"
expect_body "'hash' must be 64 lowercase hex characters" "hash message"
expect 400 "art no size"        -b "$JAR" "$AR?hash=$FRONT"
expect 400 "art bad size"       -b "$JAR" "$AR?hash=$FRONT&size=big"
expect_body "'size' must be full or thumb" "size message"
expect 405 "art POST"           -b "$JAR" -H "$J" -d '{}' "$AR?hash=$FRONT&size=full"

# Setting the album cover: the upload is stored and queued for every track
# of the album; the write service makes it each track's only picture.
C=/api/music/cover
COVER=d5f6219958dc70a334eed2ab216ad29f487608ffabd2af5d9a0578fd0e1a4fcd
# cover_json FILE: the body that sets the cover of track $TA's album to FILE.
cover_json() {
    printf '{"album":%s,"image":"%s"}' "$TA" "$(base64 -w0 "$1")" > "$TMP/cover.json"
}
post "queue to discard"         200 $Q "{\"album\":$TA,\"set\":{\"mood\":\"gone\"}}"
post "discard a track"         200 $D "{\"track\":$TA}"
expect_body '{"discarded":1}' "discard counts"
query "0|1" "the track has no pending changes, the others keep theirs" \
    "SELECT sum(track_id = $TA), count(*) > 1 FROM changes WHERE state = 'pending'"
post "discard the track again" 200 $D "{\"track\":$TA}"
expect_body '{"discarded":0}' "nothing left to discard"
post "discard before covers"   200 $D "{\"album\":$TA}"
query "0" "the album has no pending changes" "SELECT count(*) FROM changes WHERE state = 'pending'"
N=$(sqlite3 "$MDB" "SELECT count(*) FROM tracks WHERE album = 'Some Album'")
{ printf '\377\330\377'; head -c 716797 /dev/zero; } > "$TMP/max.jpg"
cover_json "$TMP/max.jpg"
expect 200 "cover of 700 KiB"  -b "$JAR" -H "$J" --data-binary "@$TMP/cover.json" "$B$C"
post "discard all"             200 $D '{"all":true}'
query "0" "nothing pending after discarding all" \
    "SELECT count(*) FROM changes WHERE state = 'pending'"
printf '\0' >> "$TMP/max.jpg"
cover_json "$TMP/max.jpg"
expect 413 "cover too big"     -b "$JAR" -H "$J" --data-binary "@$TMP/cover.json" "$B$C"
expect_body "bigger than 700 KiB" "too big message"
cover_json tests/data/cover.jpg
expect 415 "cover needs json"  -b "$JAR" --data-binary "@$TMP/cover.json" "$B$C"
post "cover no album"          400 $C '{"image":"/9j/"}'
post "cover album 0"           400 $C '{"album":0,"image":"/9j/"}'
post "cover album text"        400 $C '{"album":"x","image":"/9j/"}'
post "cover no image"          400 $C "{\"album\":$TA}"
post "cover image number"      400 $C "{\"album\":$TA,\"image\":1}"
post "cover image empty"       400 $C "{\"album\":$TA,\"image\":\"\"}"
post "cover not base64"        400 $C "{\"album\":$TA,\"image\":\"/9j!\"}"
expect_body "'image' must be base64" "base64 message"
post "cover base64 length"     400 $C "{\"album\":$TA,\"image\":\"/9j/4\"}"
post "cover base64 lines"      400 $C "{\"album\":$TA,\"image\":\"/9j/\\n4AAA\"}"
post "cover not a JPEG"        400 $C "{\"album\":$TA,\"image\":\"$(printf '\211PNG\r\n\032\n' | base64)\"}"
expect_body "'image' must be a JPEG picture" "JPEG message"
post "cover missing album"     404 $C '{"album":999,"image":"/9j/"}'
flock "$LOCK" sleep 1 &
LOCKER=$!
sleep 0.3
expect 409 "cover while busy"  -b "$JAR" -H "$J" --data-binary "@$TMP/cover.json" "$B$C"
wait "$LOCKER"
cp "$M/Artist/Art/01.flac" "$TMP/before.flac"
expect 200 "set the cover"     -b "$JAR" -H "$J" --data-binary "@$TMP/cover.json" "$B$C"
expect_body "\"queued\":$N,\"dropped\":0,\"hash\":\"$COVER\"}" "one change per track"
same_file "uploading leaves the file alone" "$TMP/before.flac" "$M/Artist/Art/01.flac"
same_file "the cover is stored as sent" tests/data/cover.jpg "$ART/$COVER"
query "image/jpeg|763||0" "the cover listed, not decoded" \
    "SELECT mime, size, width, thumb FROM art WHERE hash = '$COVER'"
expect 200 "new cover's thumbnail: the picture" -b "$JAR" "$AR?hash=$COVER&size=thumb"
same_file "the cover is sent" tests/data/cover.jpg "$TMP/body"
expect 200 "album with a new cover" -b "$JAR" "$B/api/music/album?track=$TA"
expect_body "\"pending\":{\"picture\":\"$COVER\"},\"pictures\":[{\"hash\":\"$FRONT\"" "the new cover is pending"
expect 200 "albums with a new cover" -b "$JAR" "$B/api/music/albums?track=$TA"
expect_body "\"changed\":[\"picture\"],\"empty\":[\"composer\"],\"missing\":[\"discnumber\",\"composer\"],\"invalid\":[\"tracknumber\",\"genre\"],\"several_artists\":true,\"no_art\":false,\"cover\":\"$COVER\",\"mixed_art\":false}" "the album's planned cover"
expect 200 "changes with a cover" -b "$JAR" "$B/api/music/changes"
expect_body "\"field\":\"picture\",\"value\":\"$COVER\",\"now\":\"[\\\"$FRONT\\\",\\\"$BACK\\\"]\"" "the change shows the pictures now"
expect 200 "the same cover again" -b "$JAR" -H "$J" --data-binary "@$TMP/cover.json" "$B$C"
expect_body '"queued":0,"dropped":0' "nothing new to queue"
post "picture through queue"   400 $Q "{\"edits\":[{\"track\":$TA,\"field\":\"picture\",\"value\":\"$COVER\"}]}"
# A stored JPEG as the cover of every track, by its hash (bytes as stored).
post "cover by hash"           200 $C "{\"album\":$TA,\"hash\":\"$FRONT\"}"
expect_body "\"queued\":$N,\"dropped\":0,\"hash\":\"$FRONT\"}" "a stored picture queued for every track"
query "$N" "every track's pending cover is the stored one" \
    "SELECT count(*) FROM changes WHERE state = 'pending' AND field = 'picture' AND value = '$FRONT'"
post "cover image and hash"    400 $C "{\"album\":$TA,\"image\":\"/9j/\",\"hash\":\"$FRONT\"}"
expect_body "give either 'image' or 'hash'" "image or hash message"
post "cover hash short"        400 $C "{\"album\":$TA,\"hash\":\"${FRONT%?}\"}"
expect_body "'hash' must be 64 lowercase hex characters" "cover hash message"
post "cover hash long"         400 $C "{\"album\":$TA,\"hash\":\"${FRONT}0\"}"
post "cover hash capitals"     400 $C "{\"album\":$TA,\"hash\":\"$(echo "$FRONT" | tr a-f A-F)\"}"
post "cover hash number"       400 $C "{\"album\":$TA,\"hash\":1}"
post "cover hash not stored"   404 $C "{\"album\":$TA,\"hash\":\"$(printf '%064d' 0)\"}"
expect_body "that picture is not stored" "not stored message"
post "cover hash not a JPEG"   400 $C "{\"album\":$TA,\"hash\":\"$BACK\"}"
expect_body "only a JPEG of at most 700 KiB is used as it is" "stored JPEG message"
sqlite3 "$MDB" "UPDATE art SET size = 716801 WHERE hash = '$FRONT'"
post "cover hash too big"      400 $C "{\"album\":$TA,\"hash\":\"$FRONT\"}"
sqlite3 "$MDB" "UPDATE art SET size = 2388 WHERE hash = '$FRONT'"
post "cover hash missing album" 404 $C "{\"album\":999,\"hash\":\"$FRONT\"}"
expect 200 "back to the uploaded cover" -b "$JAR" -H "$J" --data-binary "@$TMP/cover.json" "$B$C"
expect_body "\"queued\":$N,\"dropped\":0" "the upload replaces the pending covers"

# The write: each track gets the cover as its only picture, also those
# whose tags break the rules (a cover sets no tag; Art/01.flac's disc
# number is fixed, a warning), but not Art/02.flac, changed since the
# scan; the cover is decoded and gets a thumbnail.
sleep 1 # a cp in the second of the last scan would look unchanged
cp tests/data/tagged.flac "$M/Artist/Art/02.flac"
service 0 "music-write, cover"  music-write
logged "4 tracks written; 3 changes done, 1 with warnings, 1 failed" "cover write counts"
logged "the file changed since it was scanned" "the changed file is not written"
query "0|$COVER|Front Cover|" "the cover is the only picture (FLAC)" \
    "SELECT position, hash, type, description FROM track_pictures
     WHERE track_id = (SELECT id FROM tracks WHERE path LIKE '%Multi/01.flac')"
query "0|$COVER|Front Cover|" "the cover is the only picture (MP3)" \
    "SELECT position, hash, type, description FROM track_pictures
     WHERE track_id = (SELECT id FROM tracks WHERE path LIKE '%Album/01.mp3')"
query "300|300|1" "the cover decoded" "SELECT width, height, thumb FROM art WHERE hash = '$COVER'"
expect 200 "albums after the cover" -b "$JAR" "$B/api/music/albums?track=$TA"
expect_body "\"no_art\":true,\"cover\":\"$COVER\",\"mixed_art\":true}" "the art now differs between tracks"
if [ -f "$ART/$COVER.thumb" ]; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: no thumbnail of the cover"; fi
expect 200 "same cover, now in the files" -b "$JAR" -H "$J" --data-binary "@$TMP/cover.json" "$B$C"
expect_body '"queued":1,"dropped":0' "only the tracks without it are queued"
post "discard that"            200 $D "{\"album\":$TA}"

# A cover that does not decode is not written; the files stay as they were.
head -c 400 tests/data/cover.jpg > "$TMP/damaged.jpg"
cover_json "$TMP/damaged.jpg"
post "a damaged cover is queued" 200 $C "$(cat "$TMP/cover.json")"
cp "$M/Artist/Album/01.mp3" "$TMP/before.mp3"
service 0 "music-write, damaged cover" music-write
logged "not written: the picture can not be read" "damaged cover refused"
same_file "a refused cover leaves the file alone" "$TMP/before.mp3" "$M/Artist/Album/01.mp3"
query "$COVER" "a refused cover leaves the cache alone" \
    "SELECT hash FROM track_pictures
     WHERE track_id = (SELECT id FROM tracks WHERE path LIKE '%Album/01.mp3')"

# A scan of the whole library removes the pictures no track has.
rm -r "$M/Artist/Art"
service 0 "scan after removing the pictures" music-scan
logged "6 unused picture files removed" "unused picture files removed"
query "$COVER" "unused art rows removed" "SELECT hash FROM art"
expect 404 "removed picture"    -b "$JAR" "$AR?hash=$FRONT&size=full"

# Moving the files where their tags put them. The move reads only the
# cache: the tags are set there. Album/ goes to Some Artist/Some Album/,
# Multi/ to AC_DC_ Live/Some Album/ (unsafe characters), each with its
# other files; the emptied folders go. A track without an album artist
# can not move.
MV=/api/music/move
sqlite3 "$MDB" "UPDATE tracks SET title = 'Song Two', tracknumber = '2/3', discnumber = NULL
                WHERE path LIKE '%Album/02.FLAC';
                UPDATE tracks SET title = 'Song One', tracknumber = '1/3', discnumber = '1/1'
                WHERE path LIKE '%Album/01.mp3';
                UPDATE tracks SET title = 'Song Three', tracknumber = '3/3', discnumber = '1/1',
                albumartist = 'AC/DC: Live' WHERE path LIKE '%Multi/01.flac';
                INSERT INTO tracks (path, size, ext, scanned, title, album, tracknumber)
                VALUES ('$M/Loose/x.mp3', 1, 'mp3', 0, 'X', 'Y', '1/1'),
                ('$TMP/elsewhere/y.mp3', 1, 'mp3', 0, 'X', 'Y', '1/1')"
sqlite3 "$MDB" "UPDATE tracks SET albumartist = 'Z' WHERE path LIKE '%elsewhere/y.mp3'"
expect 200 "moves planned"     -b "$JAR" "$B/api/music/moves"
expect_body "\"moves\":[{\"track\":$T1,\"from\":\"$M/Artist/Album/01.mp3\",\"to\":\"$M/Some Artist/Some Album/01 - Song One.mp3\"}," "a planned move"
expect_body "\"to\":\"$M/Some Artist/Some Album/02 - Song Two.flac\"}" "the extension in lower case"
expect_body "\"to\":\"$M/AC_DC_ Live/Some Album/03 - Song Three.flac\"}" "unsafe characters replaced"
expect_body "\"problems\":[{\"track\":" "a problem listed"
expect_body "\"path\":\"$M/Loose/x.mp3\",\"problem\":\"it has no album artist\"}],\"history\":[],\"pending\":0,\"count\":3,\"problem_count\":2}" "the plan's counts"
expect_body "\"path\":\"$TMP/elsewhere/y.mp3\",\"problem\":\"it is not in the music folder: scan the library\"}" "a track outside the music folder stays"
post "move no password"        400 $MV '{}'
post "move wrong password"     403 $MV '{"password":"nope"}'
expect 415 "move needs json"   -b "$JAR" -d '{"password":"x"}' "$B$MV"
post "queue before a move"     200 $Q "{\"album\":$T1,\"set\":{\"mood\":\"wait\"}}"
post "move with changes pending" 409 $MV "{$PW}"
expect_body "write or discard the pending changes first" "pending message"
expect 200 "moves with changes pending" -b "$JAR" "$B/api/music/moves"
expect_body '"pending":2,' "the plan says changes are pending"
post "discard before the move" 200 $D "{\"album\":$T1}"
touch "$M/Artist/Album/.hidden"
service 0 "music-move"         music-move
logged "3 tracks moved, 0 failed, 2 can not move; 4 other files moved, 0 kept; 2 empty folders removed" "move counts"
for f in "Some Artist/Some Album/01 - Song One.mp3" "Some Artist/Some Album/02 - Song Two.flac" \
         "Some Artist/Some Album/03.mp3" "Some Artist/Some Album/cover.jpg" \
         "Some Artist/Some Album/.hidden" "AC_DC_ Live/Some Album/03 - Song Three.flac" \
         "AC_DC_ Live/Some Album/Cover.JPG" "Artist/README"; do
    if [ -f "$M/$f" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: not moved there: $f"; fi
done
if [ ! -e "$M/Artist/Album" ] && [ ! -e "$M/Artist/Multi" ]; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: emptied folders not removed"; fi
query "$M/Some Artist/Some Album/01 - Song One.mp3" "the cache has the new path" \
    "SELECT path FROM tracks WHERE id = $T1"
query "done|3|4|0" "moves recorded" \
    "SELECT state, sum(track_id IS NOT NULL), sum(track_id IS NULL), sum(note <> '')
     FROM moves GROUP BY state"
expect 200 "moves after the move" -b "$JAR" "$B/api/music/moves"
expect_body '"pending":0,"count":0,"problem_count":2}' "nothing left to move"
expect_body "\"from_path\":\"$M/Artist/Album/01.mp3\",\"to_path\":\"$M/Some Artist/Some Album/01 - Song One.mp3\",\"state\":\"done\"" "history"
post "move with nothing to move" 409 $MV "{$PW}"
expect_body "there is nothing to move" "nothing to move message"
# Never over an existing file: one is in the way, the track stays.
sqlite3 "$MDB" "PRAGMA foreign_keys = ON; DELETE FROM tracks WHERE path LIKE '%Loose/x.mp3' OR path LIKE '%elsewhere/y.mp3';
                UPDATE tracks SET title = 'Other' WHERE path LIKE '%03 - Song Three.flac'"
echo "in the way" > "$M/AC_DC_ Live/Some Album/03 - Other.flac"
service 0 "music-move, target taken" music-move
logged "0 tracks moved, 1 failed, 0 can not move" "a taken target fails"
query "failed|not moved: a file is already there" "the failure recorded" \
    "SELECT state, note FROM moves ORDER BY id DESC LIMIT 1"
if [ "$(cat "$M/AC_DC_ Live/Some Album/03 - Other.flac")" = "in the way" ]; then
    PASSED=$((PASSED + 1)); else FAILED=$((FAILED + 1)); echo "FAIL: a file was replaced"; fi
rm "$M/AC_DC_ Live/Some Album/03 - Other.flac"
service 0 "scan after the moves" music-scan
logged "0 removed" "the scan finds every moved track"

# Qobuz: the account and downloads; starting it is checked up to the root
# action (the service talks to Qobuz, which these tests do not).
QZ=/api/music/qobuz/start
QDB() { sqlite3 "$MDB" "SELECT (SELECT coalesce(login, '-') FROM qobuz_account),
                               (SELECT count(*) FROM qobuz_downloads)"; }
expect 200 "qobuz"             -b "$JAR" "$B/api/music/qobuz"
expect_body '{"running":false,"login_url":null,"connected":false,"label":null,"login_pending":false,"error":"","downloads":[]}' "qobuz, never run"
post "qobuz no password"       400 $QZ '{}'
post "qobuz wrong password"    403 $QZ '{"password":"nope"}'
expect 415 "qobuz needs json"  -b "$JAR" -d '{"password":"x"}' "$B$QZ"
post "qobuz login not text"    400 $QZ "{$PW,\"login\":1}"
expect_body "'login' must be the address Qobuz sent you to" "login message"
post "qobuz login no code"     400 $QZ "{$PW,\"login\":\"http://localhost/?x=1\"}"
post "qobuz login space"       400 $QZ "{$PW,\"login\":\"a b\"}"
post "qobuz login too long"    400 $QZ "{$PW,\"login\":\"$(printf '%02049d' 0)\"}"
post "qobuz urls not a list"   400 $QZ "{$PW,\"urls\":\"x\"}"
expect_body "'urls' must be a list of 1 to 50 Qobuz album links" "urls message"
post "qobuz urls empty"        400 $QZ "{$PW,\"urls\":[]}"
post "qobuz urls 51"           400 $QZ "{$PW,\"urls\":[$(seq -s, 1 51 | sed 's|[0-9]*|"https://open.qobuz.com/album/a&"|g')]}"
post "qobuz url not a link"    400 $QZ "{$PW,\"urls\":[\"https://open.qobuz.com/album/a\",\"https://evil.com/album/b\"]}"
expect_body "link 2 is not a Qobuz album link" "link message"
post "qobuz url a track"       400 $QZ "{$PW,\"urls\":[\"https://www.qobuz.com/us-en/track/x/1\"]}"
post "qobuz urls not text"     400 $QZ "{$PW,\"urls\":[1]}"
post "qobuz urls, not connected" 409 $QZ "{$PW,\"urls\":[\"https://open.qobuz.com/album/a\"]}"
expect_body "connect to Qobuz first" "connect message"
flock "$TMP/data/music/qobuz.lock" sleep 2 &
LOCKER=$!
sleep 0.3
expect 200 "qobuz while running" -b "$JAR" "$B/api/music/qobuz"
expect_body '{"running":true,' "qobuz shows it runs"
post "qobuz start while running" 409 $QZ "{$PW,\"login\":\"http://localhost/?code=abc\"}"
expect_body "Qobuz is busy" "busy message"
wait "$LOCKER"
if [ "$(QDB)" = "-|0" ]; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: refused Qobuz requests changed the database: $(QDB)"; fi
# What the service stored shows; the token never does.
sqlite3 "$MDB" "UPDATE qobuz_account SET app_id = '798273057', token = 'SECRET-TOKEN',
                user_id = '42', label = 'Studio', error = 'old';
                INSERT INTO qobuz_downloads (album_id, title, state, tracks, saved, note)
                VALUES ('abc', 'Some Album', 'warning', 3, 2, 'track 3: only a sample')"
expect 200 "qobuz, connected"  -b "$JAR" "$B/api/music/qobuz"
expect_body '"login_url":"https://www.qobuz.com/signin/oauth?ext_app_id=798273057&redirect_url=http://localhost","connected":true,"label":"Studio","login_pending":false,"error":"old"' "qobuz account"
expect_body '"album_id":"abc","title":"Some Album","artist":null,' "qobuz download"
expect_body '"state":"warning","tracks":3,"saved":2,"note":"track 3: only a sample"}]}' "qobuz download result"
if grep -q "SECRET-TOKEN" "$TMP/body"; then FAILED=$((FAILED + 1)); echo "FAIL: the token was sent"
else PASSED=$((PASSED + 1)); fi
# nylm-qobuz: no arguments, and it needs NYLM_MUSIC (it stops before the network).
QBIN=$(dirname "$BIN")/nylm-qobuz${BIN##*nylm}
if "$QBIN" x >/dev/null 2>&1; then FAILED=$((FAILED + 1)); echo "FAIL: nylm-qobuz takes an argument"
else PASSED=$((PASSED + 1)); fi
if env NYLM_MUSIC= "$QBIN" >"$TMP/service.log" 2>&1; then
    FAILED=$((FAILED + 1)); echo "FAIL: nylm-qobuz ran without NYLM_MUSIC"
else PASSED=$((PASSED + 1)); fi
logged "NYLM_MUSIC is not set" "nylm-qobuz says why"

# MusicBrainz: the lookups and searches, and starting it up to the root
# action (the service talks to MusicBrainz, which these tests do not).
MZ=/api/music/musicbrainz/start
expect 200 "musicbrainz"       -b "$JAR" "$B/api/music/musicbrainz"
expect_body '{"running":false,"lookups":[],"searches":[]}' "musicbrainz, never run"
post "musicbrainz no password" 400 $MZ '{"what":"ids"}'
post "musicbrainz wrong password" 403 $MZ '{"password":"nope","what":"ids"}'
post "musicbrainz password number" 400 $MZ '{"password":1,"what":"ids"}'
expect 415 "musicbrainz needs json" -b "$JAR" -d '{"password":"x","what":"ids"}' "$B$MZ"
post "musicbrainz no what"     400 $MZ "{$PW}"
expect_body 'what must be \"ids\" or \"genres\"' "musicbrainz what message"
post "musicbrainz what other"  400 $MZ "{$PW,\"what\":\"all\"}"
post "musicbrainz what case"   400 $MZ "{$PW,\"what\":\"IDS\"}"
post "musicbrainz what empty"  400 $MZ "{$PW,\"what\":\"\"}"
post "musicbrainz what number" 400 $MZ "{$PW,\"what\":1}"
post "musicbrainz what too long" 400 $MZ "{$PW,\"what\":\"$(printf '%017d' 0)\"}"
sqlite3 "$MDB" "INSERT INTO musicbrainz_searches (track, album, albumartist, state, mbid, note)
                VALUES (7, 'Some Album', 'Someone', 'queued',
                        'f2c9c0f4-9c9b-4a7b-8f3a-1234567890ab', 'a release with these names')"
expect 200 "musicbrainz searches" -b "$JAR" "$B/api/music/musicbrainz"
expect_body '"searches":[{"id":1,"track":7,"album":"Some Album","albumartist":"Someone","looked":' "a search"
expect_body '"state":"queued","mbid":"f2c9c0f4-9c9b-4a7b-8f3a-1234567890ab","note":"a release with these names"}]}' "a search's id"
sqlite3 "$MDB" "INSERT INTO musicbrainz_lookups (mbid, track, album, albumartist, state, genres, note)
                VALUES ('f2c9c0f4-9c9b-4a7b-8f3a-1234567890ab', 7, 'Some Album', NULL, 'queued',
                        '[\"pop rock\",\"r&b\"]', 'from the release group')"
expect 200 "musicbrainz lookups" -b "$JAR" "$B/api/music/musicbrainz"
expect_body '"lookups":[{"id":1,"mbid":"f2c9c0f4-9c9b-4a7b-8f3a-1234567890ab","track":7,"album":"Some Album","albumartist":null,"looked":' "a lookup"
expect_body '"state":"queued","genres":["pop rock","r&b"],"note":"from the release group"}],"searches":' "a lookup's genres as a list"
# Longer than two runs of the service, each waiting 3 s for the lock.
flock "$TMP/data/music/musicbrainz.lock" sleep 8 &
LOCKER=$!
sleep 0.3
expect 200 "musicbrainz while running" -b "$JAR" "$B/api/music/musicbrainz"
expect_body '{"running":true,' "musicbrainz shows it runs"
post "musicbrainz start while running" 409 $MZ "{$PW,\"what\":\"genres\"}"
expect_body "MusicBrainz is busy" "musicbrainz busy message"
MBIN=$(dirname "$BIN")/nylm-musicbrainz${BIN##*nylm}
for job in ids genres; do
    if "$MBIN" $job >"$TMP/service.log" 2>&1; then
        FAILED=$((FAILED + 1)); echo "FAIL: nylm-musicbrainz $job ran while it runs"
    else PASSED=$((PASSED + 1)); fi
    logged "MusicBrainz: the service already runs" "nylm-musicbrainz $job runs once at a time"
done
wait "$LOCKER"
for args in "" x IDS "ids genres"; do  # unquoted below: each word an argument
    if "$MBIN" $args >"$TMP/service.log" 2>&1; then
        FAILED=$((FAILED + 1)); echo "FAIL: nylm-musicbrainz took '$args'"
    else PASSED=$((PASSED + 1)); fi
    logged "usage:" "nylm-musicbrainz '$args' says how to run it"
done
sqlite3 "$MDB" "DELETE FROM musicbrainz_lookups; DELETE FROM musicbrainz_searches"

# Fixes, over every album at once (a dry run first), queued like any edit. Albums of the cache
# only (no files): "Fix 00" .. "Fix 13" by Fixer, a track each.
post "discard before the fixes" 200 /api/music/discard '{"all":true}'
for i in $(seq -w 0 13); do
    sqlite3 "$MDB" "INSERT INTO tracks (path, size, ext, scanned, title, album, albumartist)
                    VALUES ('$M/fix/$i.mp3', 1, 'mp3', 1, 'T', 'Fix $i', 'Fixer')"
done
FIXID() { sqlite3 "$MDB" "SELECT id FROM tracks WHERE album = 'Fix $1'"; }
# Date to year: a date that starts with a year; a pending date counts.
FIXD() { sqlite3 "$MDB" "UPDATE tracks SET date = '$2' WHERE album = 'Fix $1'"; }
FIXD 02 "2011-05-03"
FIXD 03 "2011/05"
FIXD 04 "2011"        # a year already
FIXD 05 "May 2011"    # no leading year: left alone
sqlite3 "$MDB" "INSERT INTO changes (batch, track_id, field, value) VALUES (1, $(FIXID 06), 'date', '1999-12-31')"
FY=/api/music/fix/years
FYQ() { echo "SELECT coalesce(max(value), '-') FROM changes WHERE track_id = $(FIXID "$1")
              AND field = 'date' AND state = 'pending'"; }
expect 415 "years need json"   -b "$JAR" -d '{}' "$B$FY"
post "years not an object"     400 $FY '[]'
post "years dry text"          400 $FY '{"dry":"yes"}'
post "years dry number"        400 $FY '{"dry":1}'
post "years, dry run"          200 $FY '{"dry":true}'
expect_body '"left_alone":[{"track":'"$(FIXID 05)"',"album":"Fix 05","albumartist":"Fixer"}],"changes":[{"track":'"$(FIXID 02)"',"album":"Fix 02","albumartist":"Fixer","tracks":1,"value":"2011"},' "dry run: what it changes, what it leaves alone"
expect_body '"batch":-1,"albums":3,"queued":3,"dropped":0,"skipped":1}' "dry run counts"
query "-" "the dry run queues nothing" "$(FYQ 02)"
post "years"                   200 $FY '{}'
expect_body '"albums":3,"queued":3,"dropped":0,"skipped":1}' "every album at once"
query "2011" "2011-05-03 becomes 2011" "$(FYQ 02)"
query "2011" "2011/05 becomes 2011" "$(FYQ 03)"
query "-" "a year stays" "$(FYQ 04)"
query "1999" "a pending date counts" "$(FYQ 06)"
post "years again"             200 $FY '{}'
expect_body '"albums":0,"queued":0,"dropped":0,"skipped":1}' "nothing left"
post "discard the years"       200 /api/music/discard '{"all":true}'
# Compilation from the artists: Fix 07 gets a track by another artist,
# Fix 08 one by the same artist in other case, Fix 09 one already a
# compilation.
for i in 07 08 09; do
    sqlite3 "$MDB" "INSERT INTO tracks (path, size, ext, scanned, title, album, albumartist, artist)
                    VALUES ('$M/fix/$i-2.mp3', 1, 'mp3', 1, 'T2', 'Fix $i', 'Fixer', 'Other')"
done
sqlite3 "$MDB" "UPDATE tracks SET artist = 'Fixer' WHERE album GLOB 'Fix 0[789]' AND title = 'T';
                UPDATE tracks SET artist = 'FIXER' WHERE album = 'Fix 08' AND title = 'T2';
                UPDATE tracks SET compilation = '1' WHERE album = 'Fix 09'"
FCO=/api/music/fix/compilations
FCOQ() { echo "SELECT count(*) FROM changes c JOIN tracks t ON t.id = c.track_id
               WHERE t.album = 'Fix $1' AND c.field = 'compilation' AND c.value = '1'
               AND c.state = 'pending'"; }
expect 415 "compilations need json" -b "$JAR" -d '{}' "$B$FCO"
post "compilations dry text"   400 $FCO '{"dry":"no"}'
post "compilations, dry run"   200 $FCO '{"dry":true}'
expect_body '"changes":[{"track":'"$(FIXID 07 | head -1)"',"album":"Fix 07","albumartist":"Fixer","tracks":2,"value":"1"},' "dry run: the album with two artists"
query "0" "the dry run queues nothing" "$(FCOQ 07)"
post "compilations"            200 $FCO '{}'
expect_body '"album":"Some Album","albumartist":"Some Artist","tracks":3,"value":"1"}' "the test album has two artists too"
query "2" "both tracks marked" "$(FCOQ 07)"
query "0" "the same artist in other case is not a compilation" "$(FCOQ 08)"
query "0" "a compilation already is not changed" "$(FCOQ 09)"
post "discard the compilations" 200 /api/music/discard '{"all":true}'
sqlite3 "$MDB" "PRAGMA foreign_keys = ON; DELETE FROM tracks WHERE title = 'T2' AND album GLOB 'Fix 0[789]';
                UPDATE tracks SET compilation = '0' WHERE album = 'Fix 09'"
# Composers from the album artist (sorted first now): a compilation is not
# changed, an album without an album artist is left alone.
sqlite3 "$MDB" "UPDATE tracks SET albumartist = 'AAA Fixer' WHERE album GLOB 'Fix [0-9][0-9]';
                UPDATE tracks SET compilation = '1' WHERE album = 'Fix 00';
                UPDATE tracks SET albumartist = NULL WHERE album = 'Fix 01'"
FC=/api/music/fix/composers
FCQ() { echo "SELECT coalesce(max(value), '-') FROM changes WHERE track_id = $(FIXID "$1")
              AND field = 'composer' AND state = 'pending'"; }
expect 415 "composers need json" -b "$JAR" -d '{}' "$B$FC"
post "composers not an object" 400 $FC '[]'
expect_body "body must be a JSON object" "composers body message"
post "composers dry text"      400 $FC '{"dry":"no"}'
post "composers, dry run"      200 $FC '{"dry":true}'
expect_body '"album":"Fix 13","albumartist":"AAA Fixer","tracks":1,"value":"[\"AAA Fixer\"]"}' "dry run: every album, the last one too"
query "-" "the dry run queues nothing" "$(FCQ 02)"
post "composers"               200 $FC '{}'
expect_body '"left_alone":[{"track":'"$(FIXID 01)"',"album":"Fix 01","albumartist":null}' "an album without album artist is left alone"
expect_body '"dropped":0,"skipped":1}' "every album at once, one left alone"
query "12" "every Fix album but the compilation and the one left alone" \
    "SELECT count(*) FROM changes c JOIN tracks t ON t.id = c.track_id WHERE c.state = 'pending'
     AND c.field = 'composer' AND t.album GLOB 'Fix [0-9][0-9]'"
query '["AAA Fixer"]' "the album artist as composer" "$(FCQ 02)"
query '["AAA Fixer"]' "the last album" "$(FCQ 13)"
query "-" "a compilation is not changed" "$(FCQ 00)"
post "composers again"         200 $FC '{}'
expect_body '"left_alone":[{"track":'"$(FIXID 01)"',"album":"Fix 01","albumartist":null}' "left alone again"
expect_body '"albums":0,"queued":0' "nothing left to set"
query "1" "a planned composer is not changed again" \
    "SELECT count(*) FROM changes WHERE track_id = $(FIXID 02) AND field = 'composer'"
post "discard the fixes"       200 /api/music/discard '{"all":true}'
# The sqlite3 shell leaves foreign keys off: on, so the tracks' values go too.
sqlite3 "$MDB" "PRAGMA foreign_keys = ON; DELETE FROM tracks WHERE album GLOB 'Fix [0-9][0-9]'"
query "0" "no values of removed tracks are left" \
    "SELECT count(*) FROM track_values WHERE track_id NOT IN (SELECT id FROM tracks)"

# BPM from the audio: ffmpeg decodes, nylm finds the beat (src/bpm.h). A
# click track at 120 BPM, 20 s; the other files are too short for a beat.
mkdir -p "$M/bpm"
ffmpeg -nostdin -hide_banner -loglevel error -f lavfi \
    -i "aevalsrc=0.7*sin(2*PI*1000*mod(t\,0.5))*exp(-60*mod(t\,0.5)):s=44100:d=20" \
    -metadata title=Click -metadata album=Clicks -metadata albumartist=Clicker \
    "$M/bpm/click.flac"
service 0 "scan the click track" music-scan
CLICK=$(sqlite3 "$MDB" "SELECT id FROM tracks WHERE path = '$M/bpm/click.flac'")
BS=/api/music/bpm
expect 200 "bpm, before"       -b "$JAR" "$B$BS"
expect_body '"analysed":0,"found":0,' "nothing analysed yet"
expect_body '"job":{"unit":"nylm-music-bpm.service",' "its job"
expect_body '"none_found":[]}' "nothing without a beat yet"
post "bpm start no password"   400 $BS/start '{}'
post "bpm start wrong password" 403 $BS/start '{"password":"nope"}'
expect 415 "bpm start needs json" -b "$JAR" -d '{"password":"x"}' "$B$BS/start"
post "bpm start, no action here" 500 $BS/start "{$PW}"
query "music-bpm|{}|failed: the action did not start the service" "the start is recorded" \
    "SELECT action, detail, result FROM audit ORDER BY id DESC LIMIT 1"
flock "$LOCK" sleep 2 &
LOCKER=$!
sleep 0.3
service 1 "music-bpm while the library is busy" music-bpm
logged "the library is busy" "it says why"
wait "$LOCKER"
service 0 "music-bpm" music-bpm
logged "a BPM found for 1" "the click track's beat found"
query "120" "120 BPM" "SELECT bpm FROM bpm_results WHERE track_id = $CLICK"
query "shorter than 10 seconds" "a short file: none, and why" \
    "SELECT note FROM bpm_results WHERE bpm IS NULL LIMIT 1"
service 0 "music-bpm again: nothing left" music-bpm
logged "0 tracks analysed" "each track once"
expect 200 "bpm, after"        -b "$JAR" "$B$BS"
expect_body '"found":1,"to_analyse":0,' "found, nothing left"
expect_body '"note":"shorter than 10 seconds"}' "the tracks without a beat listed"
FB=/api/music/fix/bpm
post "bpm fix dry text"        400 $FB '{"dry":"yes"}'
post "bpm fix, dry run"        200 $FB '{"dry":true}'
expect_body "\"changes\":[{\"track\":$CLICK,\"album\":\"Clicks\",\"albumartist\":\"Clicker\",\"tracks\":1,\"value\":\"120\"}]" "what it would queue"
query "0" "the dry run queues nothing" "SELECT count(*) FROM changes WHERE field = 'bpm' AND state = 'pending'"
post "bpm fix"                 200 $FB '{}'
query "120" "queued as an edit" "SELECT value FROM changes WHERE track_id = $CLICK AND field = 'bpm' AND state = 'pending'"
post "bpm fix again"           200 $FB '{}'
expect_body '"albums":0,"queued":0' "a planned BPM is not changed"
post "discard the bpm"         200 /api/music/discard '{"all":true}'
rm -r "$M/bpm"
service 0 "scan without the click track" music-scan
query "0" "its result goes with the track" "SELECT count(*) FROM bpm_results WHERE track_id = $CLICK"
sqlite3 "$MDB" "DELETE FROM bpm_results"

# The clean-up of stray tags. Albums of the cache only, by Strayer, every
# tag valid: A (two tracks, one with stray tags), B (stray tags, a pending
# change), C (stray tags, no date), D (no stray tags).
for a in A A B C D; do
    sqlite3 "$MDB" "INSERT INTO tracks (path, size, ext, scanned, title, album, albumartist,
                    artist, tracknumber, discnumber, date, compilation)
                    VALUES ('$M/stray/$a-' || random() || '.flac', 1, 'flac', 1, 'T',
                    'Stray $a', 'Strayer', 'Strayer', '1/1', '1/1', '2020', '0')"
done
sqlite3 "$MDB" "INSERT INTO track_values SELECT id, 'composer', 0, 'Strayer' FROM tracks
                WHERE album GLOB 'Stray ?'"
SID() { sqlite3 "$MDB" "SELECT min(id) FROM tracks WHERE album = 'Stray $1'"; }
sqlite3 "$MDB" "UPDATE tracks SET strays = 'DISC TRACKC' WHERE id = $(SID A);
                UPDATE tracks SET strays = 'YEAR' WHERE album IN ('Stray B', 'Stray C');
                UPDATE tracks SET date = NULL WHERE album = 'Stray C';
                INSERT INTO changes (batch, track_id, field, value)
                VALUES (1, $(SID B), 'title', 'U')"
FS=/api/music/fix/strays
expect 415 "strays need json"  -b "$JAR" -d '{}' "$B$FS"
post "strays not an object"    400 $FS '[]'
post "strays no album"         400 $FS '{}'
post "strays album text"       400 $FS '{"album":"x"}'
post "strays album 0"          400 $FS '{"album":0}'
post "strays album missing"    404 $FS '{"album":999999}'
post "strays album pending"    409 $FS "{\"album\":$(SID B)}"
expect_body "a track has pending changes" "pending album refused"
post "strays album invalid"    409 $FS "{\"album\":$(SID C)}"
expect_body "a track has a missing or invalid tag" "invalid album refused"
post "strays album none"       409 $FS "{\"album\":$(SID D)}"
expect_body "this album has no stray tags" "album without stray tags refused"
query "1" "refused clean-ups queue nothing" "SELECT count(*) FROM changes WHERE state = 'pending'"
post "strays one album"        200 $FS "{\"album\":$(SID A)}"
expect_body '"queued":1}' "one album cleaned"
query "$(SID A)|" "the track with stray tags gets the change" \
    "SELECT track_id, value FROM changes WHERE field = 'strays' AND state = 'pending'"
expect 200 "album with stray tags" -b "$JAR" "$B/api/music/album?track=$(SID A)"
expect_body '"strays":"DISC TRACKC"' "the album page shows the stray tags"
expect_body '"pending":{"strays":""}' "and that they go"
expect 200 "changes with strays" -b "$JAR" "$B/api/music/changes"
expect_body '"field":"strays","value":"","now":"DISC TRACKC"' "the change shows the stray tags now"
post "discard the clean-up"    200 /api/music/discard '{"all":true}'
sqlite3 "$MDB" "PRAGMA foreign_keys = ON; DELETE FROM tracks WHERE album GLOB 'Stray ?'"

# Proposals: what MusicBrainz found waits to be accepted (queued) or
# dismissed; only what a track still needs is listed.
PR=/api/music/proposals
PD=/api/music/proposals/decide
MBID=f2c9c0f4-9c9b-4a7b-8f3a-1234567890ab
# The album of the first track left, and how many tracks it has.
TP=$(sqlite3 "$MDB" "SELECT min(id) FROM tracks")
OF_TP="album IS (SELECT album FROM tracks WHERE id = $TP)
       AND albumartist IS (SELECT albumartist FROM tracks WHERE id = $TP)"
NTP=$(sqlite3 "$MDB" "SELECT count(*) FROM tracks WHERE $OF_TP")
TPALBUM=$(sqlite3 "$MDB" "SELECT album FROM tracks WHERE id = $TP")
sqlite3 "$MDB" "UPDATE tracks SET musicbrainz_albumid = NULL WHERE $OF_TP"
propose_other() {
    sqlite3 "$MDB" "INSERT INTO proposals (track_id, field, value, source)
                    SELECT id, 'musicbrainz_albumid', '$MBID', 'musicbrainz' FROM tracks
                    WHERE $OF_TP"
}
expect 200 "proposals, none"         -b "$JAR" "$B$PR"
expect_body '[]' "no proposals"
propose_other
expect 200 "proposals"               -b "$JAR" "$B$PR"
expect_body "[{\"track\":$TP,\"album\":\"$TPALBUM\",\"albumartist\":" "a proposal's album"
expect_body "\"field\":\"musicbrainz_albumid\",\"value\":\"$MBID\",\"source\":\"musicbrainz\",\"tracks\":$NTP,\"made\":" "a proposal's value"
expect 200 "proposals of the album"  -b "$JAR" "$B$PR?track=$TP"
expect_body "\"value\":\"$MBID\"" "the album's proposal"
expect 400 "proposals track 0"       -b "$JAR" "$B$PR?track=0"
expect 400 "proposals track text"    -b "$JAR" "$B$PR?track=x"
expect 404 "proposals unknown track" -b "$JAR" "$B$PR?track=999999"
expect 200 "overview counts proposals" -b "$JAR" "$B/api/music"
expect_body '"proposals":1,' "one album with a proposal"
post "decide no track"        400 $PD '{"field":"genre","accept":true}'
post "decide track 0"         400 $PD '{"track":0,"field":"genre","accept":true}'
post "decide no field"        400 $PD "{\"track\":$TP,\"accept\":true}"
post "decide field other"     400 $PD "{\"track\":$TP,\"field\":\"title\",\"accept\":true}"
expect_body 'field must be \"genre\" or \"musicbrainz_albumid\"' "decide field message"
post "decide field number"    400 $PD "{\"track\":$TP,\"field\":1,\"accept\":true}"
post "decide field too long"  400 $PD "{\"track\":$TP,\"field\":\"$(printf '%033d' 0)\",\"accept\":true}"
post "decide no accept"       400 $PD "{\"track\":$TP,\"field\":\"genre\"}"
post "decide accept text"     400 $PD "{\"track\":$TP,\"field\":\"genre\",\"accept\":\"yes\"}"
post "decide unknown track"   404 $PD '{"track":999999,"field":"genre","accept":true}'
post "decide nothing open"    404 $PD "{\"track\":$TP,\"field\":\"genre\",\"accept\":true}"
expect_body "no open proposal" "decide nothing open message"
expect 415 "decide needs json" -b "$JAR" -d "{\"track\":$TP,\"field\":\"genre\",\"accept\":true}" "$B$PD"
post "dismiss"                200 $PD "{\"track\":$TP,\"field\":\"musicbrainz_albumid\",\"accept\":false}"
expect_body "{\"decided\":$NTP,\"queued\":0}" "dismissed, nothing queued"
expect 200 "dismissed is gone" -b "$JAR" "$B$PR"
expect_body '[]' "no proposal after dismissing"
post "dismiss again"          404 $PD "{\"track\":$TP,\"field\":\"musicbrainz_albumid\",\"accept\":false}"
propose_other
post "accept"                 200 $PD "{\"track\":$TP,\"field\":\"musicbrainz_albumid\",\"accept\":true}"
expect_body "{\"decided\":$NTP,\"queued\":$NTP}" "accepted and queued"
[ "$(sqlite3 "$MDB" "SELECT DISTINCT value FROM changes WHERE state = 'pending' AND field = 'musicbrainz_albumid'")" = "$MBID" ] \
    && PASSED=$((PASSED + 1)) || { FAILED=$((FAILED + 1)); echo "FAIL: an accepted proposal is a pending change"; }
[ "$(sqlite3 "$MDB" "SELECT group_concat(DISTINCT state) FROM proposals")" = "dismissed,accepted" ] \
    && PASSED=$((PASSED + 1)) || { FAILED=$((FAILED + 1)); echo "FAIL: decided proposals are kept"; }
propose_other  # the track has a valid (planned) id now: not needed
expect 200 "a proposal not needed" -b "$JAR" "$B$PR"
expect_body '[]' "a proposal the track no longer needs is not listed"
post "accept not needed"      200 $PD "{\"track\":$TP,\"field\":\"musicbrainz_albumid\",\"accept\":true}"
expect_body "{\"decided\":$NTP,\"queued\":0}" "decided, nothing more queued"
sqlite3 "$MDB" "DELETE FROM changes WHERE state = 'pending' AND field = 'musicbrainz_albumid'"

# Uploads: a music file in chunks into the data folder; the next scan
# places it in the music folder's Uploads folder and reads it.
US=/api/music/upload/start
UC=/api/music/upload/chunk
UPF=tests/data/tagged.flac
USIZE=$(stat -c %s "$UPF")
post "upload no name"          400 $US "{\"size\":$USIZE}"
expect_body "'name' must be a file name" "upload name message"
post "upload name with /"      400 $US "{\"name\":\"a/b.flac\",\"size\":$USIZE}"
post "upload hidden name"      400 $US "{\"name\":\".b.flac\",\"size\":$USIZE}"
post "upload no extension"     400 $US "{\"name\":\"song\",\"size\":$USIZE}"
post "upload not music"        400 $US "{\"name\":\"notes.txt\",\"size\":$USIZE}"
expect_body "music file's extension" "upload extension message"
post "upload name too long"    400 $US "{\"name\":\"$(printf '%0252d' 0).flac\",\"size\":$USIZE}"
post "upload size 0"           400 $US '{"name":"a.flac","size":0}'
post "upload size over 200 MiB" 400 $US "{\"name\":\"a.flac\",\"size\":$((200 * 1024 * 1024 + 1))}"
expect_body "'size' must be the file's bytes" "upload size message"
expect 415 "upload needs json" -b "$JAR" -d '{"name":"a.flac","size":5}' "$B$US"
sqlite3 "$MDB" "INSERT INTO uploads (name, ext, size, state) VALUES ('big.flac', 'flac', 1073741824, 'ready')"
post "upload, 1 GiB waiting"   409 $US "{\"name\":\"a.flac\",\"size\":$USIZE}"
expect_body "1 GiB of uploads is waiting" "waiting message"
sqlite3 "$MDB" "DELETE FROM uploads"
post "upload start"            200 $US "{\"name\":\"My Song.FLAC\",\"size\":$USIZE}"
UID_=$(sqlite3 "$MDB" "SELECT max(id) FROM uploads")
expect_body "{\"id\":$UID_}" "an upload's id"
[ -f "$TMP/data/music/uploads/$UID_.part" ] && PASSED=$((PASSED + 1)) || \
    { FAILED=$((FAILED + 1)); echo "FAIL: the upload's file waits in the data folder"; }
HALF=$((USIZE / 2))
B1=$(head -c $HALF "$UPF" | base64 -w0)
B2=$(tail -c +$((HALF + 1)) "$UPF" | base64 -w0)
post "chunk no id"             400 $UC "{\"offset\":0,\"data\":\"$B1\"}"
post "chunk no offset"         400 $UC "{\"id\":$UID_,\"data\":\"$B1\"}"
post "chunk offset text"       400 $UC "{\"id\":$UID_,\"offset\":\"0\",\"data\":\"$B1\"}"
post "chunk no data"           400 $UC "{\"id\":$UID_,\"offset\":0}"
post "chunk not base64"        400 $UC "{\"id\":$UID_,\"offset\":0,\"data\":\"!!!!\"}"
post "chunk unknown upload"    404 $UC "{\"id\":999999,\"offset\":0,\"data\":\"$B1\"}"
post "chunk at the wrong byte" 409 $UC "{\"id\":$UID_,\"offset\":5,\"data\":\"$B1\"}"
expect_body "go on from byte 0" "where to go on"
post "chunk too big"           400 $UC "{\"id\":$UID_,\"offset\":0,\"data\":\"$(head -c $((USIZE + 1)) /dev/zero | base64 -w0)\"}"
expect_body "more bytes than the size" "too big message"
post "chunk 1"                 200 $UC "{\"id\":$UID_,\"offset\":0,\"data\":\"$B1\"}"
expect_body "{\"received\":$HALF,\"state\":\"receiving\",\"scanning\":false}" "half received"
post "chunk 2"                 200 $UC "{\"id\":$UID_,\"offset\":$HALF,\"data\":\"$B2\"}"
expect_body "{\"received\":$USIZE,\"state\":\"ready\"," "received, ready"
post "chunk after the end"     409 $UC "{\"id\":$UID_,\"offset\":$USIZE,\"data\":\"$B1\"}"
cmp -s "$UPF" "$TMP/data/music/uploads/$UID_.flac" && PASSED=$((PASSED + 1)) || \
    { FAILED=$((FAILED + 1)); echo "FAIL: the uploaded file is the file"; }
expect 200 "uploads"           -b "$JAR" "$B/api/music/uploads"
expect_body "[{\"id\":$UID_,\"name\":\"My Song.FLAC\",\"size\":$USIZE,\"received\":$USIZE,\"state\":\"ready\",\"path\":null," "the upload listed"
expect_body '"track":null}' "not in the library yet"
# A file named like it is in the way: the upload gets " (2)".
mkdir -p "$M/Uploads" && echo x > "$M/Uploads/My Song.flac"
service 0 "music-scan places the upload" music-scan
logged "placed at $M/Uploads/My Song (2).flac" "placed beside the one in the way"
query "placed|$M/Uploads/My Song (2).flac" "the upload is placed" \
    "SELECT state, path FROM uploads WHERE id = $UID_"
[ ! -e "$TMP/data/music/uploads/$UID_.flac" ] && cmp -s "$UPF" "$M/Uploads/My Song (2).flac" \
    && PASSED=$((PASSED + 1)) || { FAILED=$((FAILED + 1)); echo "FAIL: the upload moved, as it was"; }
query "1" "and scanned into the library" \
    "SELECT count(*) FROM tracks WHERE path = '$M/Uploads/My Song (2).flac'"
# Half-received for over a day: given up on the next start.
post "upload another"          200 $US "{\"name\":\"b.mp3\",\"size\":10}"
sqlite3 "$MDB" "UPDATE uploads SET created = created - 90000 WHERE state = 'receiving'"
post "upload a third"          200 $US "{\"name\":\"c.mp3\",\"size\":10}"
query "failed|not finished within a day" "a stale upload is dropped" \
    "SELECT state, note FROM uploads WHERE name = 'b.mp3'"
rm -r "$M/Uploads"
service 0 "music-scan after the uploads" music-scan
sqlite3 "$MDB" "DELETE FROM uploads"

# ---- navidrome ---------------------------------------------------------------

# Not set up: the page says so, the rest answers 503.
NL=/api/music/navidrome/login
expect 200 "navidrome, not set up" -b "$JAR" "$B/api/music/navidrome"
expect_body '{"configured":false,"url":null,"music":null,"user":null,"connected":false,"version":null,"error":"","sync":null,"scans":[]}' "navidrome off"
expect 200 "overview, navidrome not set up" -b "$JAR" "$B/api/music"
expect_body '"navidrome":false,"navidrome_scan":null}' "overview: no Navidrome"
post "navidrome login, not set up" 503 $NL "{$PW,\"user\":\"admin\",\"navidrome_password\":\"x\"}"
expect_body "set NYLM_NAVIDROME in /etc/nylm.conf" "not set up message"
for route in starred playlists differences; do
    expect 503 "navidrome $route, not set up" -b "$JAR" "$B/api/music/navidrome/$route"
done
post "navidrome sync, not set up" 503 /api/music/navidrome/sync "{$PW}"
service 0 "navidrome-sync, not set up" navidrome-sync
logged "Navidrome is not set up (NYLM_NAVIDROME): nothing to do" "sync without Navidrome"
# Its settings are checked at start, by every command.
for bad in http://10.0.0.1:4533 https://127.0.0.1:4533 http://localhost:4533 \
           "http://127.0.0.1:4533/a/../b" "http://127.0.0.1:4533/?x=1"; do
    service 1 "NYLM_NAVIDROME=$bad" music-scan NYLM_NAVIDROME="$bad"
    logged "NYLM_NAVIDROME must be Navidrome's address on this machine" "$bad: why"
done
service 1 "NYLM_NAVIDROME without NYLM_MUSIC" music-scan NYLM_MUSIC= \
    NYLM_NAVIDROME=http://127.0.0.1:4533
logged "NYLM_NAVIDROME needs NYLM_MUSIC" "without NYLM_MUSIC: why"
service 1 "NYLM_NAVIDROME_MUSIC relative" music-scan NYLM_NAVIDROME=http://127.0.0.1:4533 \
    NYLM_NAVIDROME_MUSIC=music
logged "NYLM_NAVIDROME_MUSIC must be the absolute path" "relative music folder: why"

# A stand-in Navidrome (tests/fake_navidrome.c) on another port: its
# password, and its answers. Its music folder is /music.
ND="$TMP/navidrome"
NDPORT=18090
mkdir "$ND"
printf 'nd secret\n' > "$ND/password"
NDOK='"status":"ok","version":"1.16.1","type":"navidrome","serverVersion":"0.64.2","openSubsonic":true'
printf '{"subsonic-response":{%s}}' "$NDOK" > "$ND/ping.json"
printf '{"subsonic-response":{%s,"user":{"username":"admin","adminRole":false}}}' "$NDOK" \
    > "$ND/getUser.1.json"
printf '{"subsonic-response":{%s,"user":{"username":"admin","adminRole":true}}}' "$NDOK" \
    > "$ND/getUser.json"
NT1=$(sqlite3 "$MDB" "SELECT id FROM tracks WHERE path LIKE '%/01 - Song One.mp3'")
NT2=$(sqlite3 "$MDB" "SELECT id FROM tracks WHERE path LIKE '%/02 - Song Two.flac'")
NALBUM=$(sqlite3 "$MDB" "SELECT album FROM tracks WHERE id = $NT1")
NARTIST=$(sqlite3 "$MDB" "SELECT albumartist FROM tracks WHERE id = $NT1")
NREL=$(sqlite3 "$MDB" "SELECT substr(path, length('$M') + 2) FROM tracks WHERE id = $NT1")
NALBUMT=$(sqlite3 "$MDB" "SELECT id FROM tracks WHERE album = '$NALBUM'
                          AND albumartist = '$NARTIST' ORDER BY path LIMIT 1")
NREL2=$(sqlite3 "$MDB" "SELECT substr(path, length('$M') + 2) FROM tracks WHERE id = $NT2")
cat > "$ND/getStarred2.json" <<EOF
{"subsonic-response":{$NDOK,"starred2":{
 "album":[{"id":"al-1","name":"$NALBUM","artist":"$NARTIST","year":2001,"songCount":3,"starred":"2026-01-01T00:00:00Z"},
          {"id":"al-2","name":"Gone","artist":"Nobody","songCount":1}],
 "song":[{"id":"so-1","title":"Song One","artist":"Some Artist","album":"$NALBUM","duration":180,"path":"/music/$NREL"},
         {"id":"so-2","title":"Two","album":"$NALBUM","path":"$NREL2"},
         {"id":"so-3","title":"Gone","path":"/music/Nobody/x.mp3"},
         {"id":"so-4","title":"Fake","path":"Some Artist/Some Album/01 - Song One.mp3/../../../x"},
         {"id":"so-5","title":"Elsewhere","path":"/other/$NREL"}]}}}
EOF
printf '{"subsonic-response":{%s,"playlists":{"playlist":[{"id":"pl-1","name":"Road","songCount":2,"duration":400,"owner":"admin","public":false},{"id":"pl-2","name":"Empty","songCount":0,"duration":0,"owner":"admin"}]}}}' "$NDOK" > "$ND/getPlaylists.json"
printf '{"subsonic-response":{%s,"playlist":{"id":"pl-1","name":"Road","entry":[{"id":"so-2","title":"Two","path":"/music/%s"},{"id":"so-9","title":"Nine","path":"/music/x/9.mp3"}]}}}' "$NDOK" "$NREL2" > "$ND/getPlaylist.json"
NDBIN=build/tests/fake_navidrome
"$NDBIN" $NDPORT "$ND" 2>"$TMP/navidrome.log" &
NDPID=$!
stop
export NYLM_NAVIDROME="http://127.0.0.1:$NDPORT/" NYLM_NAVIDROME_MUSIC=/music
start "http://127.0.0.1:$PORT/"
expect 200 "navidrome, no login" -b "$JAR" "$B/api/music/navidrome"
expect_body "{\"configured\":true,\"url\":\"http://127.0.0.1:$NDPORT\",\"music\":\"/music\",\"user\":null,\"connected\":false,\"version\":null,\"error\":\"\",\"sync\":null,\"scans\":[]}" "navidrome set up, no login"
post "navidrome sync, no login" 409 /api/music/navidrome/sync "{$PW}"
expect_body "nylm has no Navidrome login yet" "sync: no login message"
expect 200 "differences, never synced" -b "$JAR" "$B/api/music/navidrome/differences"
for route in starred playlists; do
    expect 409 "navidrome $route, no login" -b "$JAR" "$B/api/music/navidrome/$route"
    expect_body "nylm has no Navidrome login yet" "$route: no login message"
done
# Writes and moves need Navidrome to answer: without a login they do not start.
Q=/api/music/queue
post "queue a change"          200 $Q "{\"album\":$NT1,\"set\":{\"mood\":\"calm\"}}"
post "write, navidrome no login" 409 /api/music/write "{$PW}"
expect_body "Navidrome is set up but nylm has no login for it: add it in the Navidrome tab (nothing was written)" "write refused"
post "discard it"              200 /api/music/discard '{"all":true}'
sqlite3 "$MDB" "UPDATE tracks SET title = 'Song Uno' WHERE id = $NT1"
post "move, navidrome no login" 409 /api/music/move "{$PW}"
expect_body "(nothing was moved)" "move refused"
sqlite3 "$MDB" "UPDATE tracks SET title = 'Song One' WHERE id = $NT1"

# The login: the password again, then Navidrome must accept it, as an admin.
NLB='"user":"admin","navidrome_password":"nd secret"'
post "login no password"       400 $NL "{$NLB}"
post "login wrong password"    403 $NL "{\"password\":\"nope\",$NLB}"
expect 415 "login needs json"  -b "$JAR" -d "{$PW,$NLB}" "$B$NL"
post "login no user"           400 $NL "{$PW,\"navidrome_password\":\"x\"}"
expect_body "'user' must be Navidrome's user name" "user message"
post "login user not text"     400 $NL "{$PW,\"user\":1,\"navidrome_password\":\"x\"}"
post "login user empty"        400 $NL "{$PW,\"user\":\"\",\"navidrome_password\":\"x\"}"
post "login user 65 bytes"     400 $NL "{$PW,\"user\":\"$(printf '%065d' 0)\",\"navidrome_password\":\"x\"}"
post "login user newline"      400 $NL "{$PW,\"user\":\"a\\nb\",\"navidrome_password\":\"x\"}"
post "login no nd password"    400 $NL "{$PW,\"user\":\"admin\"}"
expect_body "'navidrome_password' must be the user's password in Navidrome" "nd password message"
post "login nd password empty" 400 $NL "{$PW,\"user\":\"admin\",\"navidrome_password\":\"\"}"
post "login nd password 257"   400 $NL "{$PW,\"user\":\"admin\",\"navidrome_password\":\"$(printf '%0257d' 0)\"}"
post "login wrong nd password" 400 $NL "{$PW,\"user\":\"admin\",\"navidrome_password\":\"wrong\"}"
expect_body "Navidrome says: Wrong username or password (code 40)" "Navidrome's refusal"
post "login not an admin"      400 $NL "{$PW,$NLB}"
expect_body "admin is not an admin in Navidrome" "admin needed"
query "0" "refused logins keep nothing" "SELECT count(*) FROM navidrome_account"
kill "$NDPID"; wait "$NDPID" 2>/dev/null
post "login, navidrome down"   502 $NL "{$PW,$NLB}"
expect_body "Navidrome does not answer at http://127.0.0.1:$NDPORT: " "down message"
rm "$ND/getUser.1.json"
"$NDBIN" $NDPORT "$ND" 2>>"$TMP/navidrome.log" &
NDPID=$!
sleep 0.2
flock "$LOCK" sleep 2 &
LOCKER=$!
sleep 0.3
post "login while busy"        409 $NL "{$PW,$NLB}"
wait "$LOCKER"
post "login"                   200 $NL "{$PW,$NLB}"
expect_body '{"user":"admin"}' "login kept"
query "admin|nd secret" "the login is kept" "SELECT user, password FROM navidrome_account"
query "navidrome-login|{\"user\":\"admin\"}|ok" "the login is audited, without the password" \
    "SELECT action, detail, result FROM audit ORDER BY id DESC LIMIT 1"
expect 200 "navidrome, connected" -b "$JAR" "$B/api/music/navidrome"
expect_body '"user":"admin","connected":true,"version":"0.64.2","error":"",' "connected"
# Never the password: not to the browser, not to Navidrome (a token), not in the log.
if grep -q "nd secret" "$TMP/body" "$ND/requests.log" "$TMP/log"; then
    FAILED=$((FAILED + 1)); echo "FAIL: the Navidrome password was sent or logged"
else PASSED=$((PASSED + 1)); fi
if grep -q '^ping u=admin&t=[0-9a-f]\{32\}&s=[0-9a-f]\{16\}&v=1.16.1&c=nylm&f=json$' "$ND/requests.log"
then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: the call's address: $(tail -1 "$ND/requests.log")"; fi
grep -o 's=[0-9a-f]*' "$ND/requests.log" | sort | uniq -d > "$TMP/salts"
if [ -s "$TMP/salts" ]; then FAILED=$((FAILED + 1)); echo "FAIL: a salt was used twice"
else PASSED=$((PASSED + 1)); fi

# Starred albums and songs, each matched to nylm's tracks: by name and album
# artist, by path below Navidrome's folder (or relative to it).
expect 200 "starred"           -b "$JAR" "$B/api/music/navidrome/starred"
expect_body "{\"albums\":[{\"id\":\"al-1\",\"name\":\"$NALBUM\",\"artist\":\"$NARTIST\",\"year\":2001,\"songs\":3,\"track\":$NALBUMT},{\"id\":\"al-2\",\"name\":\"Gone\",\"artist\":\"Nobody\",\"year\":null,\"songs\":1,\"track\":null}]" "starred albums"
expect_body "\"songs\":[{\"id\":\"so-1\",\"title\":\"Song One\",\"artist\":\"Some Artist\",\"album\":\"$NALBUM\",\"duration\":180,\"track\":$NT1},{\"id\":\"so-2\",\"title\":\"Two\",\"artist\":null,\"album\":\"$NALBUM\",\"duration\":null,\"track\":$NT2}," "starred songs found"
expect_body '{"id":"so-3","title":"Gone","artist":null,"album":null,"duration":null,"track":null},{"id":"so-4","title":"Fake","artist":null,"album":null,"duration":null,"track":null},{"id":"so-5","title":"Elsewhere","artist":null,"album":null,"duration":null,"track":null}]}' "songs nylm does not have, or outside the folder"
# A big starred list (Navidrome sends it whole): 3000 songs, over 2 MiB.
cp "$ND/getStarred2.json" "$TMP/starred.json"
awk -v ok="$NDOK" -v pad="$(printf '%01000d' 0)" 'BEGIN {
    printf "{\"subsonic-response\":{%s,\"starred2\":{\"song\":[", ok
    for (i = 1; i <= 3000; i++)
        printf "%s{\"id\":\"s%d\",\"title\":\"Song %d\",\"comment\":\"%s\",\"path\":\"/music/x/%d.flac\"}",
               (i > 1 ? "," : ""), i, i, pad, i
    printf "]}}}"
}' > "$ND/getStarred2.json"
expect 200 "a big starred list" -b "$JAR" "$B/api/music/navidrome/starred"
if [ "$(grep -o '"id":"s[0-9]*"' "$TMP/body" | wc -l)" = 3000 ]; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: not every starred song: $(head -c 200 "$TMP/body")"; fi
cp "$TMP/starred.json" "$ND/getStarred2.json"
expect 200 "playlists"         -b "$JAR" "$B/api/music/navidrome/playlists"
expect_body '{"playlists":[{"id":"pl-1","name":"Road","songs":2,"duration":400,"owner":"admin"},{"id":"pl-2","name":"Empty","songs":0,"duration":0,"owner":"admin"}]}' "playlists"
expect 404 "one playlist: no route" -b "$JAR" "$B/api/music/navidrome/playlist?id=pl-1"
# Navidrome refuses, or does not answer.
printf 'not json' > "$ND/getPlaylists.json"
expect 502 "playlists not json" -b "$JAR" "$B/api/music/navidrome/playlists"
expect_body "Navidrome's answer is not one nylm can read" "garbage answer"
rm "$ND/getPlaylists.json"
expect 502 "playlists 404"     -b "$JAR" "$B/api/music/navidrome/playlists"
expect_body "Navidrome answered HTTP 404" "wrong address"
# Scans around writes and moves (src/navidrome.h). nd_answers starts the
# stand-in again (its counts of calls start again) with the scan statuses
# it gives, one per getScanStatus call, then the last one for every
# later call; nd_calls lists the methods it was called with.
nd_scan_status() { printf '{"subsonic-response":{%s,"scanStatus":{"scanning":%s,"count":3%s}}}' "$NDOK" "$1" "${2:+,\"lastScan\":\"$2\"}"; }
nd_answers() {
    kill "$NDPID" 2>/dev/null; wait "$NDPID" 2>/dev/null
    rm -f "$ND"/getScanStatus*.json "$ND"/startScan*.json "$ND/requests.log"
    nd_scan_status true > "$ND/startScan.json"
    i=0
    for st in "$@"; do
        i=$((i + 1))
        nd_scan_status ${st%%@*} "$(echo "$st" | sed -n 's/^[^@]*@//p')" > "$ND/getScanStatus.$i.json"
    done
    cp "$ND/getScanStatus.$i.json" "$ND/getScanStatus.json"
    "$NDBIN" $NDPORT "$ND" 2>>"$TMP/navidrome.log" &
    NDPID=$!
    sleep 0.2
}
nd_calls() { sed 's/ .*//' "$ND/requests.log" | tr '\n' ' '; }
# expect_calls WANT DESCRIPTION: the stand-in was called with these methods.
expect_calls() {
    if [ "$(nd_calls)" = "$1" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $2: calls '$(nd_calls)', want '$1'"; fi
}
NS() { sqlite3 "$MDB" "SELECT reason, state, note FROM navidrome_scans ORDER BY id DESC LIMIT 1"; }

# The server checks that Navidrome answers before it starts a write.
post "queue for a write"       200 $Q "{\"album\":$NT1,\"set\":{\"mood\":\"calm\"}}"
kill "$NDPID"; wait "$NDPID" 2>/dev/null
post "write, navidrome down"   502 /api/music/write "{$PW}"
expect_body "Navidrome does not answer at http://127.0.0.1:$NDPORT: " "write refused, why"
expect_body ": nothing was written" "write refused, what"
# The write service checks too: nothing is written, the changes wait.
service 1 "music-write, navidrome down" music-write
logged "nothing written: Navidrome does not answer" "write service refuses"
query "1" "the changes still wait" "SELECT count(*) > 0 FROM changes WHERE state = 'pending'"
if [ "$(NS | cut -d'|' -f1,2)" = "before-write|failed" ] &&
   NS | grep -q "Navidrome does not answer at .*: nothing was written$"; then
    PASSED=$((PASSED + 1)); else FAILED=$((FAILED + 1)); echo "FAIL: refusal recorded: $(NS)"; fi
# Navidrome up: the write, then a scan that it is seen running.
nd_answers false@T0 true false@T1
service 0 "music-write, then a scan" music-write
logged "navidrome: after-write: scanned in" "scanned after the write"
expect_calls "ping getScanStatus startScan getScanStatus getScanStatus " "write: check, then scan"
query "after-write|done|" "the scan after the write" \
    "SELECT reason, state, note FROM navidrome_scans ORDER BY id DESC LIMIT 1"
query "0" "the change is written" "SELECT count(*) FROM changes WHERE state = 'pending'"
expect 200 "overview, the latest scan" -b "$JAR" "$B/api/music"
expect_body '"navidrome":true,"navidrome_scan":{"id":' "overview shows Navidrome's scan"
expect_body '"reason":"after-write",' "overview: which scan"
expect_body '"state":"done","note":""}' "overview: how it went"

# A move: Navidrome scans before (after the scan it runs already ends,
# then until its lastScan changes) and after. The write read the files
# again: first the cache has their tags, then one track gets a new title.
service 0 "scan before the moves" music-scan
sqlite3 "$MDB" "UPDATE tracks SET title = 'Song Uno' WHERE id = $NT1"
NPATH() { sqlite3 "$MDB" "SELECT path FROM tracks WHERE id = $NT1"; }
NFROM=$(NPATH)
nd_answers true false@T2 false@T3 false@T3 true false@T4
sed 's/"scanning":true/"scanning":false/' "$ND/startScan.json" > "$ND/startScan.1.json"
service 0 "music-move, scans around" music-move
logged "tracks moved, 0 failed" "moved"
logged "navidrome: after-move: scanned in" "scanned after the move"
expect_calls "getScanStatus getScanStatus startScan getScanStatus getScanStatus startScan getScanStatus getScanStatus " "move: scans before and after"
NTO=$(NPATH)
case "$NTO" in */"01 - Song Uno.mp3") PASSED=$((PASSED + 1)) ;;
    *) FAILED=$((FAILED + 1)); echo "FAIL: the track's new path: $NTO" ;; esac
if [ -f "$NTO" ] && [ ! -e "$NFROM" ]; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: the file was not moved to $NTO"; fi
query "after-move|done" "the scan after" \
    "SELECT reason, state FROM navidrome_scans ORDER BY id DESC LIMIT 1"
query "before-move|done" "the scan before" \
    "SELECT reason, state FROM navidrome_scans ORDER BY id DESC LIMIT 1 OFFSET 1"
# The scan after fails: the file moved all the same (back to its tag's
# title); it says so.
service 0 "scan the moved file" music-scan
nd_answers false@T5
printf '{"subsonic-response":{"status":"failed","version":"1.16.1","error":{"code":0,"message":"scan already queued"}}}' > "$ND/startScan.2.json"
service 1 "music-move, scan after fails" music-move
logged "tracks moved, 0 failed" "moved back"
logged "navidrome: after-move: Navidrome says: scan already queued (code 0)" "why the scan failed"
query "after-move|failed|Navidrome says: scan already queued (code 0)" "the failed scan recorded" \
    "SELECT reason, state, note FROM navidrome_scans ORDER BY id DESC LIMIT 1"
NBACK=$(NPATH)
if [ -f "$NBACK" ] && [ "$NBACK" != "$NTO" ] && [ ! -e "$NTO" ]; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: the file did not move back ($NBACK)"; fi
# Navidrome down: the move does not start, nothing moves.
sqlite3 "$MDB" "UPDATE tracks SET title = 'Song Dos' WHERE id = $NT1"
kill "$NDPID"; wait "$NDPID" 2>/dev/null
post "move, navidrome down"    502 /api/music/move "{$PW}"
expect_body ": nothing was moved" "move refused"
service 1 "music-move, navidrome down" music-move
logged "nothing moved: Navidrome's scan before the move failed" "move service refuses"
if [ -f "$NBACK" ] && [ "$(NPATH)" = "$NBACK" ]; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: a file moved while Navidrome was down"; fi
query "before-move|failed" "the refusal recorded" \
    "SELECT reason, state FROM navidrome_scans ORDER BY id DESC LIMIT 1"
service 0 "scan back to the file's tags" music-scan
query "0" "the cache has the file's title again" \
    "SELECT count(*) FROM tracks WHERE title = 'Song Dos'"
nd_answers false@T6
expect 200 "navidrome, its scans" -b "$JAR" "$B/api/music/navidrome"
expect_body '"scans":[{"id":' "the scans are listed"
expect_body '"reason":"before-move","started":' "newest first"

# The sync (nylm navidrome-sync): Navidrome scans, then nylm reads every
# song (search3, 500 a call) and album (getAlbumList2) into its cache.
NS1=$(sqlite3 "$MDB" "SELECT substr(path, length('$M') + 2) FROM tracks WHERE id = $NT1")
NS2=$(sqlite3 "$MDB" "SELECT substr(path, length('$M') + 2) FROM tracks WHERE id = $NT2")
NTRACKS=$(sqlite3 "$MDB" "SELECT count(*) FROM tracks")
nd_answers false@2026-11-01T10:00:00Z true false@2026-11-30T10:00:00Z
awk -v ok="$NDOK" -v p1="$NS1" -v p2="$NS2" 'BEGIN {
    printf "{\"subsonic-response\":{%s,\"searchResult3\":{\"song\":[", ok
    printf "{\"id\":\"so-1\",\"title\":\"Song One\",\"artist\":\"A\",\"album\":\"B\",\"albumId\":\"al-1\",\"path\":\"/music/%s\",\"created\":\"2026-11-02T08:00:00.5Z\",\"starred\":\"2026-11-03T08:00:00+01:00\"},", p1
    printf "{\"id\":\"so-2\",\"title\":\"Two\",\"albumId\":\"al-1\",\"path\":\"%s\",\"created\":\"2026-11-04T08:00:00Z\"},", p2
    printf "{\"id\":\"so-3\",\"title\":\"Outside\",\"path\":\"/other/x.mp3\",\"created\":\"never\"},"
    printf "{\"id\":\"a/b\",\"title\":\"Bad id\"}"
    for (i = 1; i <= 496; i++) printf ",{\"id\":\"f%d\",\"title\":\"F %d\",\"path\":\"/music/zz/%03d.flac\"}", i, i, i
    printf "]}}}"
}' > "$ND/search3.1.json"
printf '{"subsonic-response":{%s,"searchResult3":{"song":[{"id":"f497","title":"Last","path":"/music/zz/497.flac"}]}}}' "$NDOK" > "$ND/search3.json"
printf '{"subsonic-response":{%s,"albumList2":{"album":[{"id":"al-1","name":"B","artist":"A","created":"2026-11-02T08:00:00Z","starred":"2026-11-05T00:00:00Z"},{"id":"al-2","name":"C","artist":"D"}]}}}' "$NDOK" > "$ND/getAlbumList2.json"
service 0 "navidrome-sync" navidrome-sync
logged "navidrome-sync: 500 songs, 2 albums" "the sync says what it read"
expect_calls "getScanStatus startScan getScanStatus getScanStatus getScanStatus search3 search3 getAlbumList2 " "sync: scan, then read page by page"
if grep -q '^search3 .*&query=&artistCount=0&albumCount=0&songCount=500&songOffset=500$' "$ND/requests.log"
then PASSED=$((PASSED + 1)); else FAILED=$((FAILED + 1)); echo "FAIL: the second page was not asked for"; fi
query "sync|done|" "the sync's scan" "SELECT reason, state, note FROM navidrome_scans ORDER BY id DESC LIMIT 1"
query "500" "every song with an id is kept" "SELECT count(*) FROM navidrome_songs"
query "$M/$NS1|1793606400|1793689200" "a song: its path, added, starred (+01:00)" \
    "SELECT path, created, starred FROM navidrome_songs WHERE id = 'so-1'"
query "$M/$NS2||0" "a relative path; not starred" \
    "SELECT path, starred, created IS NULL FROM navidrome_songs WHERE id = 'so-2'"
query "|1" "outside the music folder: no path; no time" \
    "SELECT path, created IS NULL FROM navidrome_songs WHERE id = 'so-3'"
query "1796032800" "Navidrome's last scan" "SELECT last_scan FROM navidrome_sync"
expect 200 "navidrome, the sync" -b "$JAR" "$B/api/music/navidrome"
expect_body "\"songs\":500,\"albums\":2,\"starred_songs\":1,\"starred_albums\":1,\"tracks\":$NTRACKS,\"both_have\":2,\"only_navidrome\":498,\"only_nylm\":$((NTRACKS - 2))}" "the sync in figures"
expect 200 "differences"         -b "$JAR" "$B/api/music/navidrome/differences"
if [ "$(grep -o '"id":"f[0-9]*"' "$TMP/body" | wc -l)" = 200 ]; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: differences: not the first 200 of Navidrome's"; fi
expect_body '"only_nylm":[{"track":' "differences: nylm's tracks"
expect_body '"id":"f1","path":"'"$M"'/zz/001.flac","title":"F 1","artist":"","album":""}' "differences: Navidrome's songs, by path"
expect 405 "differences is GET only" -b "$JAR" -X POST -H "$J" -d '{}' "$B/api/music/navidrome/differences"
expect 200 "album: starred, added to Navidrome" -b "$JAR" "$B/api/music/albums?track=$NT1"
expect_body '"nd_added":1793779200,"starred":true,' "the album's star and date"
expect 200 "album page: a starred track" -b "$JAR" "$B/api/music/album?track=$NT1"
expect_body "\"id\":$NT1,\"path\":\"$M/$NS1\"," "the track"
expect_body '"starred":1793689200,' "the track's star"
# Navidrome down: the sync fails and the cache stays as it was.
kill "$NDPID"; wait "$NDPID" 2>/dev/null
service 1 "navidrome-sync, navidrome down" navidrome-sync
logged "navidrome-sync: songs: Navidrome does not answer at" "why the sync failed"
query "500" "a failed sync keeps the last one" "SELECT count(*) FROM navidrome_songs"
# Starting it from the page: the password; the root action is not here (500).
NSY=/api/music/navidrome/sync
post "sync no password"        400 $NSY '{}'
post "sync wrong password"     403 $NSY '{"password":"nope"}'
expect 415 "sync needs json"   -b "$JAR" -d '{"password":"x"}' "$B$NSY"
flock "$LOCK" sleep 2 &
LOCKER=$!
sleep 0.3
post "sync while busy"         409 $NSY "{$PW}"
wait "$LOCKER"
post "sync, no action here"    500 $NSY "{$PW}"
query 'navidrome-sync|{}|failed: the action did not start the service' "the sync start is recorded" \
    "SELECT action, detail, result FROM audit ORDER BY id DESC LIMIT 1"
expect 502 "starred, navidrome down" -b "$JAR" "$B/api/music/navidrome/starred"
expect_body "Navidrome does not answer at" "down message"
expect 200 "navidrome, down"   -b "$JAR" "$B/api/music/navidrome"
expect_body '"user":"admin","connected":false,"version":null,"error":"Navidrome does not answer at' "down shown"
stop
unset NYLM_NAVIDROME NYLM_NAVIDROME_MUSIC
start "http://127.0.0.1:$PORT/"

# ---- DAPs --------------------------------------------------------------------

# The USB drives with FAT or exFAT plugged into this machine: none here, and
# nothing at the mount point. Mounting needs the root action, so only the
# refusals are checked.
DM=/api/music/dap/mount
expect 200 "dap"               -b "$JAR" "$B/api/music/dap"
expect_body '{"drives":[],"mount":"/mnt/nylm-dap","other":false,"mounted":null,"daps":[],"syncing":false,"syncs":[]}' "no DAP"
expect 415 "mount needs json"  -b "$JAR" -d '{"uuid":"0A1B-C2D3"}' "$B$DM"
post "mount no uuid"           400 $DM '{}'
expect_body "'uuid' must be a FAT or exFAT file system's UUID, like ABCD-1234" "uuid message"
post "mount uuid lower case"   400 $DM '{"uuid":"0a1b-c2d3"}'
post "mount uuid ext4"         400 $DM '{"uuid":"2f9c6a3e-1b2d-4c5e-8f90-a1b2c3d4e5f6"}'
post "mount uuid 8"            400 $DM '{"uuid":"0A1BC2D3"}'
post "mount uuid 10"           400 $DM '{"uuid":"0A1B-C2D34"}'
post "mount uuid not text"     400 $DM '{"uuid":1}'
post "mount uuid a path"       400 $DM '{"uuid":"../sda1"}'
post "mount not plugged in"    404 $DM '{"uuid":"0A1B-C2D3"}'
expect_body "no USB drive plugged in has a FAT or exFAT file system with this UUID" "404 message"
post "unmount nothing"         409 /api/music/dap/unmount '{}'
expect_body "no drive is mounted at /mnt/nylm-dap" "unmount message"
expect 415 "unmount needs json" -b "$JAR" -d '{}' "$B/api/music/dap/unmount"
query "0" "refused mounts call no root action" \
    "SELECT count(*) FROM audit WHERE action LIKE 'dap-%'"
DN=/api/music/dap/name
post "name no uuid"            400 $DN '{"name":"FiiO"}'
post "name bad uuid"           400 $DN '{"uuid":"x","name":"FiiO"}'
post "name no name"            400 $DN '{"uuid":"0A1B-C2D3"}'
expect_body "'name' must be 1 to 64 bytes of text" "name message"
post "name empty"              400 $DN '{"uuid":"0A1B-C2D3","name":""}'
post "name 65 bytes"           400 $DN "{\"uuid\":\"0A1B-C2D3\",\"name\":\"$(printf '%065d' 0)\"}"
post "name newline"            400 $DN '{"uuid":"0A1B-C2D3","name":"a\nb"}'
post "name 64 bytes"           200 $DN "{\"uuid\":\"0A1B-C2D3\",\"name\":\"$(printf '%064d' 0)\"}"
post "name"                    200 $DN '{"uuid":"0A1B-C2D3","name":"FiiO M11 Plus"}'
post "name again"              200 $DN '{"uuid":"0A1B-C2D3","name":"Car player"}'
query "0A1B-C2D3|Car player|" "the latest name is kept; not plugged in: no capacity" \
    "SELECT uuid, name, capacity FROM daps"
expect 200 "dap, a DAP nylm knows" -b "$JAR" "$B/api/music/dap"
expect_body '"daps":[{"uuid":"0A1B-C2D3","name":"Car player","capacity":null,"last_sync":null,"last_state":null,"auto":false}],' "known, though not plugged in"
# Synced when plugged in: a named DAP only; nylm dap-plug does the rest.
DAU=/api/music/dap/auto
post "auto no uuid"            400 $DAU '{"auto":true}'
post "auto bad uuid"           400 $DAU '{"uuid":"0a1b-c2d3","auto":true}'
post "auto missing"            400 $DAU '{"uuid":"0A1B-C2D3"}'
post "auto text"               400 $DAU '{"uuid":"0A1B-C2D3","auto":"yes"}'
expect 415 "auto needs json"   -b "$JAR" -d '{"uuid":"0A1B-C2D3","auto":true}' "$B$DAU"
post "auto, not named"         404 $DAU '{"uuid":"1234-ABCD","auto":true}'
expect_body "name the DAP first" "auto message"
post "auto on"                 200 $DAU '{"uuid":"0A1B-C2D3","auto":true}'
query "1" "set to sync when plugged in" "SELECT auto FROM daps WHERE uuid = '0A1B-C2D3'"
# plug WANT DESCRIPTION [args]: `nylm dap-plug args` exits with WANT.
plug() {
    want=$1 desc=$2
    shift 2
    if "$BIN" dap-plug "$@" >"$TMP/service.log" 2>&1; then got=0; else got=$?; fi
    if [ "$got" = "$want" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $desc: exit $got: $(cat "$TMP/service.log")"; fi
}
plug 2 "dap-plug without a uuid"
plug 2 "dap-plug with two"          0A1B-C2D3 1234-ABCD
plug 1 "dap-plug, not a uuid"       "0A1B-C2D3; reboot"
logged "not a FAT or exFAT file system UUID" "dap-plug refuses it"
plug 0 "dap-plug, a drive nylm does not sync" 1234-ABCD
logged "1234-ABCD is not a DAP set to sync when plugged in" "dap-plug leaves it alone"
query "0" "nothing recorded for it" "SELECT count(*) FROM audit WHERE action = 'dap-autosync'"
# Set to sync, but the mount fails (no root actions here): recorded, nothing queued.
plug 1 "dap-plug, the mount fails"  0A1B-C2D3
logged "could not mount it" "dap-plug says why"
query "udev|dap-autosync|{\"uuid\":\"0A1B-C2D3\"}|failed: could not mount it (see the log)" \
    "the autosync is audited" "SELECT client, action, detail, result FROM audit WHERE action = 'dap-autosync'"
query "0" "no sync queued" "SELECT count(*) FROM dap_syncs"
post "auto off"                200 $DAU '{"uuid":"0A1B-C2D3","auto":false}'
query "0" "no longer synced when plugged in" "SELECT auto FROM daps WHERE uuid = '0A1B-C2D3'"

# What goes on a DAP: albums (by one of their tracks), tracks, playlists.
DI=/api/music/dap/items
DA=/api/music/dap/items/add
DU=0A1B-C2D3
DT=$(sqlite3 "$MDB" "SELECT min(id) FROM tracks")
DALBUM=$(sqlite3 "$MDB" "SELECT count(*) || '|' || sum(size) FROM tracks
                         WHERE album IS (SELECT album FROM tracks WHERE id = $DT)
                         AND albumartist IS (SELECT albumartist FROM tracks WHERE id = $DT)")
expect 200 "items, none"       -b "$JAR" "$B$DI?uuid=$DU"
expect_body '{"items":[],"tracks":0,"size":0,"estimate":false}' "nothing on the DAP yet"
expect 400 "items no uuid"     -b "$JAR" "$B$DI"
expect_body "query parameter 'uuid' must be a FAT or exFAT file system's UUID" "uuid message"
expect 400 "items bad uuid"    -b "$JAR" "$B$DI?uuid=0a1b-c2d3"
expect 415 "add needs json"    -b "$JAR" -d "{\"uuid\":\"$DU\",\"track\":$DT}" "$B$DA"
post "add no uuid"             400 $DA "{\"track\":$DT}"
post "add nothing"             400 $DA "{\"uuid\":\"$DU\"}"
expect_body "give one of 'album' (a track of it), 'track', 'playlist' or 'recipe'" "add message"
post "add two things"          400 $DA "{\"uuid\":\"$DU\",\"track\":$DT,\"album\":$DT}"
post "add album text"          400 $DA "{\"uuid\":\"$DU\",\"album\":\"Some Album\"}"
expect_body "'album' must be the id of one of its tracks" "album message"
post "add track 0"             400 $DA "{\"uuid\":\"$DU\",\"track\":0}"
post "add track missing"       404 $DA "{\"uuid\":\"$DU\",\"track\":999999}"
post "add album missing"       404 $DA "{\"uuid\":\"$DU\",\"album\":999999}"
post "add playlist bad id"     400 $DA "{\"uuid\":\"$DU\",\"playlist\":\"a/b\",\"name\":\"x\"}"
post "add playlist no name"    400 $DA "{\"uuid\":\"$DU\",\"playlist\":\"pl-1\"}"
expect_body "'name' must be the playlist's name" "playlist name message"
post "add playlist, no navidrome" 503 $DA "{\"uuid\":\"$DU\",\"playlist\":\"pl-1\",\"name\":\"Road\"}"
post "add album"               200 $DA "{\"uuid\":\"$DU\",\"album\":$DT}"
expect_body '{"added":true}' "album added"
post "add album again"         200 $DA "{\"uuid\":\"$DU\",\"album\":$DT}"
expect_body '{"added":false}' "an album once"
post "add a track of it"       200 $DA "{\"uuid\":\"$DU\",\"track\":$DT}"
post "add to another DAP"      200 $DA "{\"uuid\":\"1234-ABCD\",\"track\":$DT}"
query "album|track" "what goes on the DAP" \
    "SELECT group_concat(kind, '|') FROM dap_items WHERE uuid = '$DU' ORDER BY id"
expect 200 "items"             -b "$JAR" "$B$DI?uuid=$DU"
expect_body "\"kind\":\"album\"," "the album is listed"
expect_body "\"kind\":\"track\"," "the track is listed"
expect_body "\"track\":$DT,\"tracks\":${DALBUM%|*},\"size\":${DALBUM#*|},\"count\":null,\"estimate\":false}" "the album's tracks and size"
expect_body "\"tracks\":${DALBUM%|*},\"size\":${DALBUM#*|},\"estimate\":false}" "a track in a selected album counts once"
DR=/api/music/dap/items/remove
DID=$(sqlite3 "$MDB" "SELECT id FROM dap_items WHERE uuid = '$DU' AND kind = 'track'")
post "remove no id"            400 $DR '{}'
post "remove bad id"           400 $DR '{"id":"x"}'
post "remove missing"          404 $DR '{"id":999999}'
post "remove"                  200 $DR "{\"id\":$DID}"
query "1" "removed" "SELECT count(*) FROM dap_items WHERE uuid = '$DU'"
# Recipes, worked out at each sync: one of each kind a DAP.
post "recipe other"            400 $DA "{\"uuid\":\"$DU\",\"recipe\":\"all\"}"
expect_body "'recipe' must be \\\"starred\\\", \\\"random\\\", \\\"newest\\\" or \\\"random-starred\\\"" "recipe message"
post "recipe number"           400 $DA "{\"uuid\":\"$DU\",\"recipe\":1}"
post "recipe and a track"      400 $DA "{\"uuid\":\"$DU\",\"recipe\":\"random\",\"count\":3,\"track\":$DT}"
post "random no count"         400 $DA "{\"uuid\":\"$DU\",\"recipe\":\"random\"}"
expect_body "'count' must be a whole number of albums from 1 to 200" "count message"
post "random count 0"          400 $DA "{\"uuid\":\"$DU\",\"recipe\":\"random\",\"count\":0}"
post "random count 201"        400 $DA "{\"uuid\":\"$DU\",\"recipe\":\"random\",\"count\":201}"
post "random count text"       400 $DA "{\"uuid\":\"$DU\",\"recipe\":\"random\",\"count\":\"5\"}"
post "starred with a count"    400 $DA "{\"uuid\":\"$DU\",\"recipe\":\"starred\",\"count\":5}"
post "starred, no navidrome"   503 $DA "{\"uuid\":\"$DU\",\"recipe\":\"starred\"}"
post "random starred no count" 400 $DA "{\"uuid\":\"$DU\",\"recipe\":\"random-starred\"}"
expect_body "'count' must be a whole number of songs from 1 to 2000" "songs count message"
post "random starred 2001"     400 $DA "{\"uuid\":\"$DU\",\"recipe\":\"random-starred\",\"count\":2001}"
post "random starred, no navidrome" 503 $DA "{\"uuid\":\"$DU\",\"recipe\":\"random-starred\",\"count\":2000}"
post "random 200"              200 $DA "{\"uuid\":\"$DU\",\"recipe\":\"random\",\"count\":200}"
expect_body '{"added":true}' "a recipe added"
post "random again"            200 $DA "{\"uuid\":\"$DU\",\"recipe\":\"random\",\"count\":7}"
expect_body '{"added":false}' "a recipe once: its count changes"
post "newest"                  200 $DA "{\"uuid\":\"$DU\",\"recipe\":\"newest\",\"count\":1}"
expect 200 "items with recipes" -b "$JAR" "$B$DI?uuid=$DU"
RANDOM7=$(sqlite3 "$MDB" "WITH a AS (SELECT count(*) AS n, sum(size) AS bytes FROM tracks
                          GROUP BY album, albumartist)
                          SELECT CAST(min(7, count(*)) * avg(n) AS INTEGER) || ',\"size\":' ||
                          CAST(min(7, count(*)) * avg(bytes) AS INTEGER) FROM a")
expect_body "\"kind\":\"random\",\"album\":null,\"albumartist\":null,\"title\":null,\"artist\":null,\"playlist\":null,\"name\":null,\"track\":null,\"tracks\":$RANDOM7,\"count\":7,\"estimate\":true}" "a recipe listed with its count, and what it comes to, about"
expect_body '"estimate":true}' "the total is an estimate"
expect_body '"kind":"newest",' "the other recipe"
DRID=$(sqlite3 "$MDB" "SELECT id FROM dap_items WHERE uuid = '$DU' AND kind = 'newest'")
post "remove a recipe"         200 $DR "{\"id\":$DRID}"
sqlite3 "$MDB" "DELETE FROM dap_items WHERE uuid = '$DU' AND kind = 'random'"

# A sync: the password again, a DAP mounted, nothing else running.
DS=/api/music/dap/sync
post "sync no password"        400 $DS '{}'
post "sync wrong password"     403 $DS '{"password":"nope"}'
expect 415 "sync needs json"   -b "$JAR" -d "{$PW}" "$B$DS"
post "sync, nothing mounted"   409 $DS "{$PW}"
expect_body "mount the DAP first" "sync message"
query "0" "a refused sync queues nothing" "SELECT count(*) FROM dap_syncs"
# The service: nothing queued; a queued sync with no DAP mounted fails, says why.
service 0 "dap-sync, nothing queued" dap-sync
logged "no sync is queued" "nothing to do"
sqlite3 "$MDB" "INSERT INTO dap_syncs (uuid) VALUES ('$DU')"
service 1 "dap-sync, no DAP mounted" dap-sync
logged "no DAP is mounted at /mnt/nylm-dap" "why it failed"
query "failed|no DAP is mounted at /mnt/nylm-dap" "the sync recorded" \
    "SELECT state, note FROM dap_syncs ORDER BY id DESC LIMIT 1"
expect 200 "dap, its syncs"    -b "$JAR" "$B/api/music/dap"
expect_body "\"syncing\":false,\"syncs\":[{\"id\":1,\"uuid\":\"$DU\"," "the sync is listed"
# While a sync runs: no library service, no unmount, no second sync.
flock "$TMP/data/music/dap.lock" sleep 8 &
LOCKER=$!
sleep 0.3
expect 200 "dap while syncing" -b "$JAR" "$B/api/music/dap"
expect_body '"syncing":true,' "a sync runs"
post "write while syncing"     409 /api/music/write "{$PW}"
expect_body "a DAP sync is copying the library" "write refused"
post "move while syncing"      409 /api/music/move "{$PW}"
post "scan while syncing"      409 /api/music/scan "{$PW}"
post "qobuz while syncing"     409 /api/music/qobuz/start "{$PW,\"login\":\"http://localhost/?code=abc\"}"
post "unmount while syncing"   409 /api/music/dap/unmount '{}'
expect_body "a DAP sync is running" "unmount refused"
service 1 "dap-sync while one runs" dap-sync
logged "the DAP sync: the service already runs" "a second sync refuses"
wait "$LOCKER"
# And none while a library service runs.
flock "$LOCK" sleep 2 &
LOCKER=$!
sleep 0.3
sqlite3 "$MDB" "INSERT INTO dap_syncs (uuid) VALUES ('$DU')"
service 1 "dap-sync while the library is busy" dap-sync
logged "the library is busy" "sync refuses"
query "queued" "the sync still waits" "SELECT state FROM dap_syncs ORDER BY id DESC LIMIT 1"
wait "$LOCKER"
sqlite3 "$MDB" "DELETE FROM dap_syncs WHERE state = 'queued'"

# ---- server ------------------------------------------------------------------

# Every route of the server app needs a login.
for route in "GET /api/server" "GET /api/server/audit" "GET /api/server/log?unit=nylm.service" \
             "GET /api/server/disk-usage" "POST /api/server/disk-usage" "GET /api/server/smart" \
             "GET /api/server/containers" "GET /api/server/containers/log?name=web" \
             "POST /api/server/containers/restart" "GET /api/server/units" "GET /api/server/ports" \
             "GET /api/server/wireguard" "POST /api/server/wireguard/name" "GET /api/server/ssh" \
             "GET /api/server/backups" "POST /api/server/backups/start" "GET /api/music/audit" \
             "GET /api/music/automation" "GET /api/music/tracks"; do
    expect 401 "${route#* } needs login" -X "${route%% *}" -H "$J" "$B${route#* }"
done

# The host, read from /proc, /sys and statvfs (this machine's).
expect 200 "server host"         -b "$JAR" "$B/api/server"
for key in '"hostname":"' '"kernel":"' '"uptime":' '"load":[' '"cpus":' '"memory":{"total":' \
           '"temperatures":[' '"mounts":[{"path":"' '"used":'; do
    expect_body "$key" "server host has $key"
done
expect 200 "server audit, empty" -b "$JAR" "$B/api/server/audit"
expect_body '{"actions":[]}' "no actions yet"
sqlite3 "$TMP/data/server/server.db" \
    "INSERT INTO audit (client, action, detail, result) VALUES ('127.0.0.1', 'backup', 'nylm', 'ok: started')"
expect 200 "server audit"        -b "$JAR" "$B/api/server/audit"
expect_body '"client":"127.0.0.1","action":"backup","detail":"nylm","result":"ok: started"}]}' "an action"
# The removed routes are gone.
for route in "GET /api/server/updates" "POST /api/server/updates/check" "POST /api/server/update" \
             "POST /api/server/reboot"; do
    expect 404 "${route#* } is gone" -b "$JAR" -X "${route%% *}" -H "$J" -d '{}' "$B${route#* }"
done
# Music's actions, for Server's Maintenance (its own database).
expect 200 "music audit"         -b "$JAR" "$B/api/music/audit"
expect_body '{"actions":[' "music audit lists actions"
expect 405 "music audit is GET only" -b "$JAR" -X POST -H "$J" -d '{}' "$B/api/music/audit"
# What runs by itself in Music: its timers, services and failures.
expect 200 "music automation"  -b "$JAR" "$B/api/music/automation"
expect_body '{"tasks":[{"id":"scan","timer":{"unit":"nylm-music-scan.timer",' "the nightly scan first, its timer"
expect_body '"job":{"unit":"nylm-music-scan.service",' "and its service"
expect_body '"failures":0,"last_failure":null,"note":null}' "no failures yet"
expect_body '{"id":"navidrome-sync","timer":{"unit":"nylm-navidrome-sync.timer",' "the Navidrome sync"
expect_body '],"daps":[]}' "no DAP syncs by itself"
sqlite3 "$MDB" "INSERT INTO musicbrainz_searches (track, album, albumartist, state, note)
                VALUES (1, 'A', 'B', 'failed', 'MusicBrainz answered 503')"
expect 200 "music automation, a failure" -b "$JAR" "$B/api/music/automation"
expect_body '"failures":1,"last_failure":' "a failed search counts"
expect_body '"note":"MusicBrainz answered 503"}' "with why"
sqlite3 "$MDB" "DELETE FROM musicbrainz_searches"
expect 405 "music automation is GET only" -b "$JAR" -X POST -H "$J" -d '{}' "$B/api/music/automation"
expect 405 "server is GET only"  -b "$JAR" -X POST -H "$J" "$B/api/server"

# expect_either A B DESCRIPTION curl-args...: the status is A or B (what
# depends on the machine: whether the root actions are installed).
expect_either() {
    a=$1 b=$2 desc=$3
    shift 3
    got=$(curl -s -o "$TMP/body" -w '%{http_code}' --max-time 40 "$@")
    if [ "$got" = "$a" ] || [ "$got" = "$b" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $desc: want $a or $b, got $got ($(head -c 200 "$TMP/body"))"
    fi
}

# SSH logins, through the root action (not installed here: 502).
expect_either 200 502 "ssh logins" -b "$JAR" "$B/api/server/ssh"
expect 405 "ssh logins is GET only" -b "$JAR" -X POST -H "$J" -d '{}' "$B/api/server/ssh"

# Logs: only of units nylm shows (its own, NYLM_UNITS, the backup jobs).
L="$B/api/server/log"
expect 400 "log without unit"    -b "$JAR" "$L"
expect 400 "log, bad unit"       -b "$JAR" "$L?unit=a%20b"
expect 400 "log, option"         -b "$JAR" "$L?unit=-x"
expect 400 "log, bad escape"     -b "$JAR" "$L?unit=%zz"
expect 404 "log, other unit"     -b "$JAR" "$L?unit=sshd.service"
expect_body "NYLM_UNITS" "log says how to show a unit"
expect 404 "log, unknown entry"  -b "$JAR" "$L?unit=nylm-backup@other.service"
expect 404 "log, by prefix"      -b "$JAR" "$L?unit=docker"
for unit in nylm.service docker.service wg-quick@wg0.service nylm-backup@immich.service; do
    expect_either 200 502 "log of $unit" -b "$JAR" "$L?unit=$unit"
done

# The disk usage job: its state from systemd; starting it needs the password.
# (The right password is not tried: on a server it would start the job.)
DU=/api/server/disk-usage
expect 200 "disk usage"          -b "$JAR" "$B$DU"
expect_body '"job":{"unit":"nylm-disk-usage.service"' "disk usage job state"
expect_body '"busy":' "disk usage says whether a job runs"
post "disk usage, no password"   400 $DU '{}'
post "disk usage, wrong password" 403 $DU '{"password":"nope"}'
expect 415 "disk usage needs json" -b "$JAR" -d '{"password":"x"}' "$B$DU"
# Services: NYLM_UNITS, then nylm's own units (systemctl show, no root).
expect 200 "units"               -b "$JAR" "$B/api/server/units"
expect_body '{"units":[{"unit":"docker.service",' "units start with NYLM_UNITS"
expect_body '{"unit":"wg-quick@wg0.service",' "a unit name as systemd completes it"
expect_body '{"unit":"nylm.service",' "nylm's own units"
expect_body '"unit":"nylm-disk-usage.service",' "nylm's jobs"

# Every app's jobs at once, for the job panel (systemctl show, no root).
expect 401 "jobs need login"     "$B/api/jobs"
expect 200 "jobs"                -b "$JAR" "$B/api/jobs"
expect_body '{"jobs":[{"unit":"nylm-music-scan.service",' "jobs start with the music scan"
expect_body '"app":"music","label":"Library scan"}' "a job's app and label"
expect_body '"unit":"nylm-disk-usage.service",' "the server app's jobs"
expect_body '"app":"server","label":"Backup of nylm"}' "nylm's own backup"
expect_body '"unit":"nylm-backup@immich.service",' "a backup entry's job"
expect_body '"app":"server","label":"Backup of immich"}]}' "backup entries last"
# The jobs nylm lists are the ones job-start starts (deploy/lib.sh).
LISTED=$(grep -o '"unit":"[^"]*"' "$TMP/body" | sed 's/"unit":"\(.*\)"/\1/' | grep -v '@davis\|@immich' |
         tr '\n' ' ')
SCRIPT=$(sed -n '/^NYLM_JOB_UNITS="/,/"$/p' deploy/lib.sh | sed 's/^NYLM_JOB_UNITS=//' | tr -d '"' |
         tr -s ' \n' '  ')
[ "$LISTED" = "$SCRIPT" ] && PASSED=$((PASSED + 1)) ||
    { FAILED=$((FAILED + 1)); echo "FAIL: jobs: nylm lists '$LISTED', lib.sh '$SCRIPT'"; }

# Network: listening sockets from /proc/net, nylm's among them.
expect 200 "ports"               -b "$JAR" "$B/api/server/ports"
expect_body "{\"proto\":\"tcp\",\"address\":\"127.0.0.1\",\"port\":$PORT}" "nylm listens"
expect_body "\"nylm_port\":$PORT}" "nylm's port"
# WireGuard through the root action (not installed here: 502); peer names.
expect_either 200 502 "wireguard" -b "$JAR" "$B/api/server/wireguard"
WN=/api/server/wireguard/name
KEY="bB+/0123456789abcdefghijklmnopqrstuvwxyzABC="
post "peer name"               200 $WN "{\"public_key\":\"$KEY\",\"name\":\"Phone\"}"
query_server() { # WANT DESCRIPTION SQL
    got=$(sqlite3 "$TMP/data/server/server.db" "$3")
    if [ "$got" = "$1" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $2: want '$1', got '$got'"; fi
}
query_server "Phone" "peer named" "SELECT name FROM wg_peers WHERE public_key = '$KEY'"
post "peer renamed"            200 $WN "{\"public_key\":\"$KEY\",\"name\":\"Laptop ü\"}"
query_server "Laptop ü" "peer renamed" "SELECT name FROM wg_peers"
post "peer name forgotten"     200 $WN "{\"public_key\":\"$KEY\",\"name\":\"\"}"
query_server "0" "peer name forgotten" "SELECT count(*) FROM wg_peers"
post "peer name, bad key"      400 $WN '{"public_key":"abc=","name":"x"}'
post "peer name, no key"       400 $WN '{"name":"x"}'
post "peer name, no name"      400 $WN "{\"public_key\":\"$KEY\"}"
post "peer name, control"      400 $WN "{\"public_key\":\"$KEY\",\"name\":\"a\\nb\"}"
post "peer name, 100"          200 $WN "{\"public_key\":\"$KEY\",\"name\":\"$(printf '%0100d' 0)\"}"
post "peer name, 101"          400 $WN "{\"public_key\":\"$KEY\",\"name\":\"$(printf '%0101d' 0)\"}"
expect 415 "peer name needs json" -b "$JAR" -d "{\"public_key\":\"$KEY\",\"name\":\"x\"}" "$B$WN"

# Backups: nylm's data and each entry, its job and its backups (newest
# first); only files named like a backup of that entry count.
mkdir -p "$TMP/backups/davis"
for f in davis-20261001T100000Z.tar.zst davis-20261004T123015Z.tar.zst \
         davis-20261004T123015Z.tar.zst.sha256 .davis-20261005T000000Z.tar.zst.partial \
         davis-old.tar.zst; do
    printf 'x' >"$TMP/backups/davis/$f"
done
expect 200 "backups"             -b "$JAR" "$B/api/server/backups"
expect_body "\"dir\":\"$TMP/backups\",\"available\":true,\"keep\":2,\"group\":null,\"busy\":" \
    "backup settings"
expect_body "\"entries\":[{\"paths\":[\"$TMP/data\"],\"name\":\"nylm\",\"job\":{\"unit\":\"nylm-backup@nylm.service\"" \
    "nylm's data first"
expect_body '"backups":[{"file":"davis-20261004T123015Z.tar.zst","size":1,"time":1791117015},{"file":"davis-20261001T100000Z.tar.zst","size":1,"time":1790848800}]}' \
    "davis's backups, newest first"
expect_body '{"paths":["/srv/immich","/srv/immich-db"],"name":"immich","job":{"unit":"nylm-backup@immich.service"' \
    "an entry's paths and job"
BS=/api/server/backups/start
post "backup, no name"         400 $BS "{$PW}"
post "backup, bad name"        400 $BS "{$PW,\"name\":\"Davis\"}"
post "backup, option"          400 $BS "{$PW,\"name\":\"-x\"}"
post "backup, too long"        400 $BS "{$PW,\"name\":\"$(printf '%033d' 0)\"}"
post "backup, unknown"         404 $BS "{$PW,\"name\":\"other\"}"
post "backup, no password"     400 $BS '{"name":"davis"}'
post "backup, wrong password"  403 $BS '{"name":"nylm","password":"nope"}'
expect 415 "backup needs json" -b "$JAR" -d '{"name":"davis"}' "$B$BS"
# (The right password is not tried: on a server it would start a backup.)

# SMART, through the root action (not installed here: 502).
expect_either 200 502 "smart"    -b "$JAR" "$B/api/server/smart"
expect 405 "smart is GET only"   -b "$JAR" -X POST -H "$J" "$B/api/server/smart"

# Containers, through the root actions (not installed here: 502).
expect_either 200 502 "containers" -b "$JAR" "$B/api/server/containers"
CL="$B/api/server/containers/log"
expect 400 "container log, no name"   -b "$JAR" "$CL"
expect 400 "container log, option"    -b "$JAR" "$CL?name=-f"
expect 400 "container log, slash"     -b "$JAR" "$CL?name=a%2Fb"
expect 400 "container log, space"     -b "$JAR" "$CL?name=a%20b"
expect 400 "container log, too long"  -b "$JAR" "$CL?name=$(printf '%0129d' 0)"
expect 502 "container log, none such" -b "$JAR" "$CL?name=nylm-smoke-none"
CR=/api/server/containers/restart
post "restart, no name"        400 $CR "{$PW}"
post "restart, bad name"       400 $CR "{$PW,\"name\":\"a b\"}"
post "restart, name not text"  400 $CR "{$PW,\"name\":1}"
post "restart, no password"    400 $CR '{"name":"web"}'
post "restart, wrong password" 403 $CR '{"name":"web","password":"nope"}'
expect 415 "restart needs json" -b "$JAR" -d '{"name":"web"}' "$B$CR"
# The right password, a container that does not exist: the action refuses.
post "restart, none such"      502 $CR "{$PW,\"name\":\"nylm-smoke-none\"}"
expect 200 "restart recorded"  -b "$JAR" "$B/api/server/audit"
expect_body '"action":"docker-restart","detail":"nylm-smoke-none","result":"failed: see the server log"' \
    "a failed restart is recorded"

expect 200 "audit after refusals" -b "$JAR" "$B/api/server/audit"
if grep -q '"action":"disk-usage"' "$TMP/body"; then
    FAILED=$((FAILED + 1)); echo "FAIL: a refused start was recorded"
else PASSED=$((PASSED + 1)); fi

expect 200 "server page"         "$B/server/"
expect 200 "server script"       "$B/server/server.js"

expect 204 "logout"            -b "$JAR" -c "$JAR" -X POST "$B/api/logout"
expect 401 "after logout"       -b "$JAR" "$B/api/session"

stop

# Invalid server app settings: nylm says which and does not start.
# refuses_setting DESCRIPTION VAR=VALUE TEXT
refuses_setting() {
    if env "$2" "$BIN" >"$TMP/log" 2>&1 </dev/null; then
        FAILED=$((FAILED + 1)); echo "FAIL: $1: started anyway"
    elif grep -q "$3" "$TMP/log"; then
        PASSED=$((PASSED + 1))
    else
        FAILED=$((FAILED + 1)); echo "FAIL: $1: unclear error: $(cat "$TMP/log")"
    fi
}
refuses_setting "bad unit"          'NYLM_UNITS=docker a;b'           "NYLM_UNITS"
refuses_setting "unit twice"        'NYLM_UNITS=docker docker'        "NYLM_UNITS"
refuses_setting "entry no path"     'NYLM_BACKUP=davis'               "NYLM_BACKUP"
refuses_setting "entry bad path"    'NYLM_BACKUP=davis=/srv/../etc'   "NYLM_BACKUP"
refuses_setting "entry named nylm"  'NYLM_BACKUP=nylm=/srv/x'         "NYLM_BACKUP"
refuses_setting "backup dir"        'NYLM_BACKUP_DIR=backups'         "NYLM_BACKUP_DIR"
refuses_setting "backups in data"   "NYLM_BACKUP_DIR=$TMP/data/backups" "NYLM_BACKUP_DIR"
refuses_setting "data in backups"   "NYLM_BACKUP_DIR=$TMP"            "NYLM_BACKUP_DIR"
refuses_setting "entry holds backups" "NYLM_BACKUP=all=$TMP"          "NYLM_BACKUP"
refuses_setting "entry in backups"  "NYLM_BACKUP=x=$TMP/backups/x"    "NYLM_BACKUP"
refuses_setting "keep 0"            'NYLM_BACKUP_KEEP=0'              "NYLM_BACKUP_KEEP"
refuses_setting "keep 101"          'NYLM_BACKUP_KEEP=101'            "NYLM_BACKUP_KEEP"
refuses_setting "bad group"         'NYLM_BACKUP_GROUP=Bad Group'     "NYLM_BACKUP_GROUP"

# ---- root scripts ------------------------------------------------------------

# Every action and job: a shell script that stops at the first error.
for f in deploy/actions/* deploy/jobs/*; do
    if [ "$(head -n 1 "$f")" = "#!/bin/sh" ] && grep -q '^set -eu$' "$f" && [ -x "$f" ]; then
        PASSED=$((PASSED + 1))
    else
        FAILED=$((FAILED + 1)); echo "FAIL: $f: not an executable #!/bin/sh script with set -eu"
    fi
done

# deploy/lib.sh's rules, on a copy that reads a test configuration and lock.
cat >"$TMP/nylm.conf" <<'EOF'
NYLM_UNITS="docker wg-quick@wg0"
NYLM_BACKUP="davis=/srv/davis immich=/srv/immich,/srv/immich-db"
EOF
mkdir "$TMP/jobs"
sed -e "s#/etc/nylm.conf#$TMP/nylm.conf#" -e "s#^JOBS_LOCK=.*#JOBS_LOCK=$TMP/jobs#" \
    deploy/lib.sh >"$TMP/lib.sh"
# lib WANT DESCRIPTION CODE: shell CODE with lib.sh loaded exits 0 (WANT ok)
# or not (WANT no); its output is in $TMP/lib.out.
lib() {
    if sh -c ". '$TMP/lib.sh'; $3" >"$TMP/lib.out" 2>&1; then got=ok; else got=no; fi
    if [ "$got" = "$1" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: lib.sh: $2: want $1, got $got ($(cat "$TMP/lib.out"))"
    fi
}
lib ok "unit"               'valid_unit docker.service'
lib ok "unit with @"        'valid_unit wg-quick@wg0'
lib no "unit, option"       'valid_unit -x'
lib no "unit, space"        'valid_unit "a b"'
lib no "unit, slash"        'valid_unit a/b'
lib no "unit, empty"        'valid_unit ""'
lib ok "unit, 128"          "valid_unit $(printf '%0128d' 0)"
lib no "unit, 129"          "valid_unit $(printf '%0129d' 0)"
lib ok "fat uuid"           'valid_fat_uuid 0A1B-C2D3'
lib no "fat uuid, lower"    'valid_fat_uuid 0a1b-c2d3'
lib no "fat uuid, short"    'valid_fat_uuid 0A1B-C2D'
lib no "fat uuid, long"     'valid_fat_uuid 0A1B-C2D34'
lib no "fat uuid, no dash"  'valid_fat_uuid 0A1BXC2D3'
lib no "fat uuid, ext4"     'valid_fat_uuid 2f9c6a3e-1b2d-4c5e-8f90-a1b2c3d4e5f6'
lib no "fat uuid, option"   'valid_fat_uuid -A1B-C2D3'
lib no "fat uuid, empty"    'valid_fat_uuid ""'
lib ok "container"          'valid_container immich_server-1.x'
lib no "container, option"  'valid_container -f'
lib no "container, _ first" 'valid_container _x'
lib no "container, slash"   'valid_container a/b'
lib no "container, colon"   'valid_container a:b'
lib ok "container, 128"     "valid_container $(printf '%0128d' 0)"
lib no "container, 129"     "valid_container $(printf '%0129d' 0)"
lib ok "entry"              'valid_entry immich-db2'
lib no "entry, upper case"  'valid_entry Davis'
lib no "entry, dash first"  'valid_entry -a'
lib ok "entry, 32"          "valid_entry $(printf '%032d' 0)"
lib no "entry, 33"          "valid_entry $(printf '%033d' 0)"
lib ok "path"               'valid_path /var/lib/docker/volumes/davis_data/_data'
lib ok "path, hidden part"  'valid_path /a/.hidden/b-c'
lib no "path, root"         'valid_path /'
lib no "path, relative"     'valid_path srv/a'
lib no "path, trailing /"   'valid_path /a/'
lib no "path, //"           'valid_path /a//b'
lib no "path, ."            'valid_path /a/./b'
lib no "path, .."           'valid_path /a/../b'
lib no "path, ends in .."   'valid_path /a/..'
lib no "path, space"        'valid_path "/a b"'
lib no "path, comma"        'valid_path /a,b'
lib no "path, glob"         'valid_path "/a*"'
lib ok "path, 1024"         "valid_path /$(printf '%01023d' 0)"
lib no "path, 1025"         "valid_path /$(printf '%01024d' 0)"
lib ok "shown, own"         'unit_shown nylm-disk-usage.service'
lib ok "shown, NYLM_UNITS"  'unit_shown wg-quick@wg0.service'
lib ok "shown, backup job"  'unit_shown nylm-backup@immich.service'
lib no "shown, other"       'unit_shown sshd.service'
lib ok "shown, completed"   'unit_shown docker.service'
lib no "shown, short name"  'unit_shown docker'
lib no "shown, other type"  'unit_shown docker.socket'
lib ok "full name"          '[ "$(full_unit wg-quick@wg0)" = wg-quick@wg0.service ]'
lib ok "full name, typed"   '[ "$(full_unit backup.timer)" = backup.timer ]'
lib ok "full name, a.b"     '[ "$(full_unit a.b)" = a.b.service ]'
lib no "shown, other entry" 'unit_shown nylm-backup@other.service'
lib ok "entry paths"        '[ "$(entry_paths immich)" = "$(printf "/srv/immich\n/srv/immich-db")" ]'
lib no "entry paths, none"  'entry_paths other'
lib no "entry paths, nylm"  'NYLM_BACKUP="nylm=/srv/x"; entry_paths nylm'

# The DAP actions refuse what they do not take before they touch anything
# (copies that read the test lib.sh and mount at a test folder).
for a in dap-mount dap-umount; do
    sed -e "s#/usr/local/lib/nylm/lib.sh#$TMP/lib.sh#" -e "s#^DAP_MOUNT=.*#DAP_MOUNT=$TMP/dap#" \
        "deploy/actions/$a" >"$TMP/$a"
done
mkdir "$TMP/dap"
# refused DESCRIPTION WHY SCRIPT ARGS...: the copy exits non-zero saying WHY.
refused() {
    desc=$1 why=$2
    shift 2
    if sh "$@" >"$TMP/lib.out" 2>&1; then
        FAILED=$((FAILED + 1)); echo "FAIL: $desc: it ran"
    elif grep -qF -- "$why" "$TMP/lib.out"; then PASSED=$((PASSED + 1))
    else FAILED=$((FAILED + 1)); echo "FAIL: $desc: $(cat "$TMP/lib.out")"; fi
}
refused "dap-mount, nothing"   "takes one file system UUID" "$TMP/dap-mount"
refused "dap-mount, two"       "takes one file system UUID" "$TMP/dap-mount" 0A1B-C2D3 x
refused "dap-mount, lower"     "not a FAT or exFAT file system UUID" "$TMP/dap-mount" 0a1b-c2d3
refused "dap-mount, a path"    "not a FAT or exFAT file system UUID" "$TMP/dap-mount" ../../sda1
refused "dap-mount, no drive"  "no drive has a file system with the UUID 0000-0000" \
    "$TMP/dap-mount" 0000-0000
refused "dap-umount, argument" "takes no arguments" "$TMP/dap-umount" x
refused "dap-umount, nothing"  "no drive is mounted at $TMP/dap" "$TMP/dap-umount"
refused "ssh-logins, argument" "takes no arguments" deploy/actions/ssh-logins x
# job-start, on a copy with a stand-in systemctl that notes what it starts.
printf '#!/bin/sh\necho "$*" >>"%s/started"\n' "$TMP" >"$TMP/systemctl"
chmod 755 "$TMP/systemctl"
sed -e "s#/usr/local/lib/nylm/lib.sh#$TMP/lib.sh#" -e "s#/usr/bin/systemctl#$TMP/systemctl#" \
    deploy/actions/job-start >"$TMP/job-start"
refused "job-start, nothing"   "takes one unit name" "$TMP/job-start"
refused "job-start, two"       "takes one unit name" "$TMP/job-start" nylm-qobuz.service x
for bad in nylm.service docker.service nylm-qobuz nylm-musicbrainz@other.service \
           nylm-backup@other.service nylm-backup@Davis.service nylm-backup@.service \
           nylm-backup@davis.timer -nylm-qobuz.service 'nylm-qobuz.service x' ''; do
    refused "job-start, $bad" "not one of nylm's jobs" "$TMP/job-start" "$bad"
done
for good in nylm-music-scan.service nylm-music-write.service nylm-music-move.service \
            nylm-dap-sync.service nylm-qobuz.service nylm-musicbrainz@ids.service \
            nylm-musicbrainz@genres.service nylm-navidrome-sync.service \
            nylm-disk-usage.service nylm-backup@nylm.service \
            nylm-backup@davis.service nylm-backup@immich.service; do
    rm -f "$TMP/started"
    if sh "$TMP/job-start" "$good" >"$TMP/lib.out" 2>&1 &&
       [ "$(cat "$TMP/started")" = "start --no-block -- $good" ]; then PASSED=$((PASSED + 1))
    else FAILED=$((FAILED + 1)); echo "FAIL: job-start $good: $(cat "$TMP/lib.out")"; fi
done
# unit-log gives the run's messages as written (cat: tabs stay tabs), on a
# copy with stand-ins that note what they are asked.
printf '#!/bin/sh\necho 0123abcd\n' >"$TMP/systemctl-id"
printf '#!/bin/sh\necho "$*" >"%s/journalctl.args"\n' "$TMP" >"$TMP/journalctl"
chmod 755 "$TMP/systemctl-id" "$TMP/journalctl"
sed -e "s#/usr/local/lib/nylm/lib.sh#$TMP/lib.sh#" -e "s#/usr/bin/systemctl#$TMP/systemctl-id#" \
    -e "s#/usr/bin/journalctl#$TMP/journalctl#" deploy/actions/unit-log >"$TMP/unit-log"
if sh "$TMP/unit-log" nylm-disk-usage.service >"$TMP/lib.out" 2>&1 &&
   [ "$(cat "$TMP/journalctl.args")" = \
     "--no-pager --quiet --output=cat --lines=500 _SYSTEMD_INVOCATION_ID=0123abcd" ]; then
    PASSED=$((PASSED + 1))
else FAILED=$((FAILED + 1)); echo "FAIL: unit-log: $(cat "$TMP/lib.out" "$TMP/journalctl.args")"; fi
refused "unit-log, not shown"  "not a unit nylm shows" "$TMP/unit-log" sshd.service
lib ok "job unit, own"      'job_unit nylm-disk-usage.service'
lib ok "job unit, entry"    'job_unit nylm-backup@davis.service'
lib no "job unit, nylm"     'job_unit nylm.service'
lib no "job unit, no entry" 'job_unit nylm-backup@x.service'
for bad in 'davis' 'davis=' 'davis=/srv/a,' 'davis=,/srv/a' 'davis=/srv/a,,/srv/b' \
           'davis=/srv/../etc' 'davis=srv' 'Davis=/srv/a'; do
    name=${bad%%=*}
    lib no "entry paths, $bad" "NYLM_BACKUP='$bad'; entry_paths $name"
done
lib ok "lock"               'take_lock'
flock "$TMP/jobs" sleep 2 &
LOCKER=$!
sleep 0.3
lib no "lock, taken"        'take_lock'
if grep -q "another nylm job is running" "$TMP/lib.out"; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: lib.sh: busy lock not explained"; fi
wait "$LOCKER" # the lock goes when its sleep ends

# The backup job, on a copy that runs as this user: no chown, no runuser,
# and a fake docker that has one running container using the entry.
BK="$TMP/bk"
mkdir -p "$BK/data/core" "$BK/data/plants/photos" "$BK/app/data" "$BK/out" "$BK/bin"
sqlite3 "$BK/data/core/core.db" "PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT);
                                 INSERT INTO t VALUES ('kept');" >/dev/null
printf 'photo' >"$BK/data/plants/photos/a.jpg"
printf 'lock' >"$BK/data/core/x.lock"
printf 'app data' >"$BK/app/data/file"
cat >"$BK/nylm.conf" <<EOF
NYLM_DATA=$BK/data
NYLM_BACKUP="app=$BK/app"
NYLM_BACKUP_DIR=$BK/out
NYLM_BACKUP_KEEP=2
EOF
cat >"$BK/bin/docker" <<EOF
#!/bin/sh
echo "\$*" >>"$BK/docker.log"
case "\$*" in
    "ps -q") echo abc ;;
    *Mounts*) printf '%s\n' "$BK/app/data" /etc/localtime ;;
    *.Name*) echo /web ;;
esac
EOF
chmod 755 "$BK/bin/docker"
sed -e "s#/etc/nylm.conf#$BK/nylm.conf#" -e "s#^JOBS_LOCK=.*#JOBS_LOCK=$TMP/jobs#" \
    deploy/lib.sh >"$BK/lib.sh"
sed -e "s#/usr/local/lib/nylm/lib.sh#$BK/lib.sh#" -e "s#/usr/bin/docker#$BK/bin/docker#g" \
    -e 's#-o root -g root ##' -e 's#-o nylm -g nylm ##' -e 's#/usr/bin/runuser -u nylm -- ##' \
    -e 's#/usr/bin/chown#/usr/bin/true#' deploy/jobs/backup >"$BK/job"
# job WANT DESCRIPTION ENTRY: the job exits 0 (WANT ok) or not (no).
job() {
    if sh "$BK/job" "$3" >"$BK/job.log" 2>&1; then got=ok; else got=no; fi
    if [ "$got" = "$1" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: backup job: $2: want $1, got $got ($(cat "$BK/job.log"))"
    fi
}
# check DESCRIPTION COMMAND...: the command succeeds.
check() {
    desc=$1
    shift
    if "$@" >/dev/null 2>&1; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: backup job: $desc"
    fi
}
count() { # the number of files in folder $1 matching $2
    find "$1" -maxdepth 1 -name "$2" | wc -l | tr -d ' '
}

job ok "nylm's data" nylm
check "one archive"         [ "$(count "$BK/out/nylm" 'nylm-*.tar.zst')" = 1 ]
NA=$(find "$BK/out/nylm" -name 'nylm-*.tar.zst')
check "checksum"            sh -c "cd '$BK/out/nylm' && sha256sum -c '$(basename "$NA").sha256'"
mkdir "$BK/x"
zstd -dc "$NA" | tar -x -C "$BK/x"
X="$BK/x/${BK#/}/data"
check "database copied"     [ "$(sqlite3 "$X/core/core.db" 'SELECT v FROM t')" = kept ]
check "photos"              [ -f "$X/plants/photos/a.jpg" ]
check "no lock file"        [ ! -e "$X/core/x.lock" ]
check "no live WAL"         [ ! -e "$X/core/core.db-wal" ]
check "nothing half-made"   [ "$(count "$BK/out/nylm" '.*')" = 0 ]
check "nylm: no container"  [ ! -e "$BK/docker.log" ]

job ok "an entry" app
check "container stopped"   grep -qx "stop abc" "$BK/docker.log"
check "and started again"   grep -qx "start abc" "$BK/docker.log"
AA=$(find "$BK/out/app" -name 'app-*.tar.zst')
check "entry archived"      sh -c "zstd -dc '$AA' | tar -t | grep -qx '${BK#/}/app/data/file'"
sleep 1
job ok "a second" app
sleep 1
job ok "a third" app
check "keeps the newest 2"  [ "$(count "$BK/out/app" 'app-*.tar.zst')" = 2 ]
check "and their sums"      [ "$(count "$BK/out/app" 'app-*.tar.zst.sha256')" = 2 ]
check "the oldest went"     [ ! -e "$AA" ]

job no "unknown entry" other
job no "invalid entry" ../x
flock "$TMP/jobs" sleep 2 &
LOCKER=$!
sleep 0.3
job no "while a job runs" app
check "says why"            grep -q "another nylm job is running" "$BK/job.log"
wait "$LOCKER" # the lock goes when its sleep ends
if [ "$(id -u)" != 0 ]; then # root reads anything
    printf 'secret' >"$BK/app/data/unreadable"
    chmod 000 "$BK/app/data/unreadable"
    : >"$BK/docker.log"
    job no "tar fails" app
    check "container started again" grep -qx "start abc" "$BK/docker.log"
    check "nothing half-made"   [ "$(count "$BK/out/app" '.*')" = 0 ]
    check "backups untouched"   [ "$(count "$BK/out/app" 'app-*.tar.zst')" = 2 ]
    chmod 600 "$BK/app/data/unreadable"
fi

# ---- HTTPS -------------------------------------------------------------------

# The certificate as install.sh makes it, for 127.0.0.1.
TLS="$TMP/tls"
mkdir "$TLS"
# tls_cert WANT DESCRIPTION ADDRESS...: deploy/tls-cert.sh exits with WANT.
tls_cert() {
    want=$1 desc=$2
    shift 2
    if deploy/tls-cert.sh "$TLS" "$@" >"$TMP/tls.log" 2>&1; then got=0; else got=$?; fi
    if [ "$got" = "$want" ]; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $desc: exit $got: $(cat "$TMP/tls.log")"; fi
}
tls_cert 2 "tls-cert, no address"
tls_cert 2 "tls-cert, a name"           nylm.lan
tls_cert 2 "tls-cert, an option"        -days
tls_cert 2 "tls-cert, ends in a dot"    127.0.0.
tls_cert 2 "tls-cert, two dots"         127..0.1
tls_cert 0 "tls-cert"                   127.0.0.2
tls_cert 0 "tls-cert, other addresses"  127.0.0.1
CA_SUM=$(cksum <"$TLS/ca.crt") CERT_SUM=$(cksum <"$TLS/server.crt")
tls_cert 0 "tls-cert, same addresses"   127.0.0.1
if [ "$(cksum <"$TLS/ca.crt")" = "$CA_SUM" ] && [ "$(cksum <"$TLS/server.crt")" = "$CERT_SUM" ] &&
   [ "$(cat "$TLS/server.san")" = "IP:127.0.0.1" ]; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: tls-cert made a certificate again for the same addresses"; fi
if [ "$(stat -c %a "$TLS/ca.key")" = 600 ] && [ "$(stat -c %a "$TLS/server.key")" = 600 ]; then
    PASSED=$((PASSED + 1)); else FAILED=$((FAILED + 1)); echo "FAIL: tls keys readable by others"; fi
if openssl verify -CAfile "$TLS/ca.crt" "$TLS/server.crt" >/dev/null 2>&1; then
    PASSED=$((PASSED + 1)); else FAILED=$((FAILED + 1)); echo "FAIL: certificate not signed by the CA"; fi

# tls_refuses DESCRIPTION ENV-ARGS...: nylm does not start, and says why.
tls_refuses() {
    desc=$1
    shift
    if env "$@" "$BIN" >"$TMP/log" 2>&1 </dev/null; then
        FAILED=$((FAILED + 1)); echo "FAIL: $desc: started anyway"
    elif grep -q "NYLM_TLS\|tls:" "$TMP/log"; then PASSED=$((PASSED + 1)); else
        FAILED=$((FAILED + 1)); echo "FAIL: $desc: unclear error: $(cat "$TMP/log")"; fi
}
tls_refuses "certificate without key"   NYLM_TLS_CERT="$TLS/server.crt"
tls_refuses "key without certificate"   NYLM_TLS_KEY="$TLS/server.key"
tls_refuses "certificate missing"       NYLM_TLS_CERT="$TMP/nope.crt" NYLM_TLS_KEY="$TLS/server.key"
tls_refuses "key missing"               NYLM_TLS_CERT="$TLS/server.crt" NYLM_TLS_KEY="$TMP/nope.key"
tls_refuses "not the certificate's key" NYLM_TLS_CERT="$TLS/server.crt" NYLM_TLS_KEY="$TLS/ca.key"
tls_refuses "key is not PEM"            NYLM_TLS_CERT="$TLS/server.crt" NYLM_TLS_KEY="$TLS/server.san"

export NYLM_TLS_CERT="$TLS/server.crt" NYLM_TLS_KEY="$TLS/server.key"
start "https://127.0.0.1:$PORT/" --cacert "$TLS/ca.crt"
S="https://127.0.0.1:$PORT"
expect 200 "https index"                  --cacert "$TLS/ca.crt" "$S/"
expect 000 "certificate not trusted"      "$S/"
expect 000 "plain http to the https port" "http://127.0.0.1:$PORT/"
expect 200 "https after a plain request"  --cacert "$TLS/ca.crt" "$S/api/health"
if grep -q "127.0.0.1 tls handshake failed" "$TMP/log"; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: failed handshake not logged"; fi
expect_header "set-cookie: nylm_session=.*HttpOnly; SameSite=Strict; Secure" "cookie Secure over https" \
    --cacert "$TLS/ca.crt" -H "$J" -d '{"password":"smoke test password"}' "$S/api/login"
expect_header "set-cookie: nylm_session=; .*SameSite=Strict; Secure" "logout cookie Secure" \
    --cacert "$TLS/ca.crt" -X POST "$S/api/logout"
expect_header "content-security-policy: default-src 'self'" "CSP header over https" \
    --cacert "$TLS/ca.crt" "$S/"
CONNECTS=$(curl -s --cacert "$TLS/ca.crt" -o /dev/null -o /dev/null -w '%{num_connects} ' \
    "$S/api/health" "$S/common.js")
[ "$CONNECTS" = "1 0 " ] && PASSED=$((PASSED + 1)) ||
    { FAILED=$((FAILED + 1)); echo "FAIL: https connection not kept open: connects $CONNECTS"; }
sleep 4 | curl -s --max-time 6 "telnet://127.0.0.1:$PORT" >/dev/null 2>&1 &
SILENT=$!
sleep 1
expect 200 "https while a silent connection is open" --max-time 2 --cacert "$TLS/ca.crt" \
    "$S/api/health"
wait "$SILENT"
# A client that connected before resumes its TLS session (a shorter handshake).
printf 'GET /api/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' |
    openssl s_client -quiet -connect "127.0.0.1:$PORT" -CAfile "$TLS/ca.crt" \
        -sess_out "$TMP/tls.sess" >/dev/null 2>&1
printf 'GET /api/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n' |
    openssl s_client -connect "127.0.0.1:$PORT" -CAfile "$TLS/ca.crt" \
        -sess_in "$TMP/tls.sess" 2>/dev/null | grep -q '^Reused' &&
    PASSED=$((PASSED + 1)) || { FAILED=$((FAILED + 1)); echo "FAIL: TLS session not resumed"; }
stop
grep -q "listening on https://127.0.0.1:$PORT" "$TMP/log" && PASSED=$((PASSED + 1)) ||
    { FAILED=$((FAILED + 1)); echo "FAIL: https listen address not logged"; }
unset NYLM_TLS_CERT NYLM_TLS_KEY

# ---- listen addresses and client allowlist ----------------------------------

# Two loopback addresses stand in for the WireGuard and LAN interfaces.
export NYLM_LISTEN="127.0.0.1 127.0.0.2" NYLM_ALLOW=127.0.0.2/32
start "http://127.0.0.2:$PORT/" --interface 127.0.0.2

expect 200 "second listen address"     --interface 127.0.0.2 "http://127.0.0.2:$PORT/api/health"
expect 000 "client outside NYLM_ALLOW" --interface 127.0.0.1 "http://127.0.0.1:$PORT/api/health"
expect 000 "address not listened on"   "http://127.0.0.3:$PORT/api/health"
if grep -q "127.0.0.1 rejected" "$TMP/log"; then PASSED=$((PASSED + 1)); else
    FAILED=$((FAILED + 1)); echo "FAIL: rejection not logged"; fi

stop

echo "smoke: $PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ]
