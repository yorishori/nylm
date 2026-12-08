# nylm

Personal server tools as a web app. One C binary serves a static frontend and
a JSON API. Runs on the server as a systemd service, reachable only from
WireGuard and the home LAN.

## How it works

```
browser ── HTTPS ─> nylm ──> /api/*  router ──> handler ──> SQLite
                         │                          └──> sudo actions/ (root)
                         └─> /*      files from public/
```

- One process, one request at a time. Every request gets its own memory
  arena, freed when it ends. Connections stay open between requests (at
  most 32, each 60 s idle and 1000 requests), so a browser does not
  connect and do the TLS handshake again for each one; a client that
  connected before resumes its TLS session.
- The frontend (`public/`) builds the whole UI in JavaScript on one page:
  `common.js` has the app bar, the session and the router, and loads each
  app (an ES module) when it is first opened (`#/plants/...`); the server
  only serves files and JSON. In the bar, the brand opens the app picker
  and the name of the app showing is beside it; the Jobs button shows
  what runs, in every app. Home (`home.js`) is a card per app in that
  app's look, with no request, so it shows at once. Every page works on a
  phone and on a desk. A question before something that can not be undone
  is a dialog in the app's own look (`sure()`), never the browser's. A
  page that takes a moment dims, with a bar on top; a part still loading
  shows a spinner, and a button at work spins.
- Files from `public/` carry an ETag: the browser keeps them and asks each
  time whether they changed (304 Not Modified when they did not). Text
  files and JSON of 1 KiB or more go as gzip (zlib) to a browser that
  takes it.
- Access: bind to WireGuard + LAN addresses only → drop clients outside the
  allowed subnets → HTTPS, with nylm's own certificate authority → password
  login with a session cookie.
- nylm runs as user `nylm`. Root work happens only through scripts in
  `/usr/local/lib/nylm/actions/`, via a sudo rule that allows nothing else.
- Background work is a job: a systemd unit of its own (the music services,
  the server app's jobs; `src/jobs.c`), started from the web app by one
  root action, `job-start UNIT`, which starts only nylm's jobs
  (`deploy/lib.sh`, the same list), by a timer (the nightly music scan
  and MusicBrainz lookups) or by udev (a DAP plugged in).
  `GET /api/jobs` has every app's jobs
  and what systemd says of each now, for one view of what runs.

## Where things are

| Path              | What                                                     |
|-------------------|----------------------------------------------------------|
| `src/main.c`      | config from env vars, CLI (`nylm`, `nylm set-password`)  |
| `src/server.c`    | sockets, subnet allowlist, request loop                  |
| `src/conn.c`      | a connection's reads and writes, through TLS (HTTPS)     |
| `src/http.c`      | parse requests, write responses                          |
| `src/router.c`    | route table: method, path, handler, login required       |
| `src/api_*.c`     | handlers, one file per feature                           |
| `src/care.c`      | plant care dates: when a care rule is next due           |
| `src/notes.c`     | the notes app's ids                                      |
| `src/music.c`     | music folder, lock, `nylm music-scan` and `music-write`  |
| `src/move.c`      | the naming rule, `nylm music-move`                       |
| `src/dupes.c`     | when two names are the same, for the duplicates          |
| `src/bpm.c`       | `nylm music-bpm`: the tempo in a track's audio (ffmpeg decodes) |
| `src/checks.c`    | what is worth a look in an album, though no rule breaks   |
| `src/languages.c` | the languages as genres (MusicBrainz, the checks)        |
| `src/qobuz.c`     | Qobuz without the network: links, login, bundle, tags    |
| `src/qobuz_*.c`   | `nylm-qobuz`, the Qobuz service (its own binary)         |
| `src/musicbrainz*.c` | `nylm-musicbrainz`, album ids and genres from MusicBrainz |
| `src/https.c`     | HTTP client: HTTPS (libssl) for the two services above, plain HTTP to Navidrome |
| `src/navidrome.c` | Navidrome's Subsonic API: login, calls, song paths       |
| `src/navidrome_sync.c` | `nylm navidrome-sync`: Navidrome's songs and albums into the cache |
| `src/dap.c`       | DAPs: the USB drives with FAT or exFAT, from /sys and udev |
| `src/dapsync.c`   | `nylm dap-sync`: the selection copied to the DAP; `nylm dap-plug` |
| `src/tags.c`      | music file tags through TagLib: read, write, verify      |
| `src/art.c`       | album art files, named by SHA-256; base64                |
| `src/image.c`     | thumbnails (libjpeg-turbo, libpng), only in the services |
| `src/action.c`    | runs root actions through `sudo -n`, and their output    |
| `src/jobs.c`      | nylm's jobs: their units, systemd's state, starting one  |
| `src/audit.c`     | dangerous actions: the password again, the audit log     |
| `src/sysinfo.c`   | the server app's parsers of /proc, /sys, actions' output |
| `src/auth.c`      | password hashing (Argon2id), sessions                    |
| `src/db.c`        | SQLite connection, applies migrations                    |
| `src/migrations.c`| the schema, one appended entry per change                |
| `public/`         | the page: `index.html`, `common.js`, `style.css`, `home.js` |
| `public/<app>/`   | one module per app: `<app>.js`, `<app>.css` (`index.html`: old links) |
| `public/catalogue.css` | the dark look Library and Music share; both import it |
| `public/sw.js`    | service worker: keeps the page, notes and plants on the device (offline) |
| `tests/`          | unit tests (`test_*.c`), end-to-end (`smoke.sh`)         |
| `deploy/`         | `install.sh`, systemd unit, root action scripts          |

On the server: binary `/usr/local/bin/nylm`, config `/etc/nylm.conf`, HTTPS
certificate `/etc/nylm/tls/`, data
in `NYLM_DATA` (on the data drive), frontend `/usr/local/share/nylm/public/`, actions
`/usr/local/lib/nylm/actions/`, sudo rule `/etc/sudoers.d/nylm`.

## Data

Everything nylm saves lives in one folder, `NYLM_DATA` in `/etc/nylm.conf`.
Each app has its own subfolder and SQLite database in it:

```
$NYLM_DATA/core/core.db       login password and sessions
$NYLM_DATA/plants/plants.db   plant care
$NYLM_DATA/plants/photos/     journal photos: each once, and its thumbnail
$NYLM_DATA/music/music.db     music tags cache, changes, scans, audit log
$NYLM_DATA/music/art/         album art: each picture once, and its thumbnail
$NYLM_DATA/music/*.lock       the library's lock, the Qobuz, MusicBrainz and DAP services
$NYLM_DATA/server/server.db   server app: audit log, WireGuard peer names
$NYLM_DATA/notes/notes.db     reminders, notes and their tags
```

nylm refuses to start if the folder does not exist. In an empty folder it
creates every app's folder and database: a fresh install (set a password).
Point `NYLM_DATA` at a folder *inside* the drive (`/mnt/data/nylm`), not at
the mount point: when the drive is not mounted the folder is missing, so nylm
stops (and systemd retries) instead of starting empty on the system disk.
Create the folder and make it writable by user `nylm` before installing.

## HTTPS

nylm serves HTTPS when `NYLM_TLS_CERT` and `NYLM_TLS_KEY` are set (both, or
neither: plain HTTP, as `make run` does); the session cookie is then
`Secure`. It needs TLS 1.2 or newer. `install.sh` sets them and runs
`deploy/tls-cert.sh`, which makes, in `/etc/nylm/tls/`:

- `ca.crt`, `ca.key`: a certificate authority for this server alone, made
  once and kept (the key: root only);
- `server.crt`, `server.key`: nylm's certificate for the addresses in
  `NYLM_LISTEN`, signed by it, valid for 10 years; made again when those
  change (run `install.sh` again).

Each device trusts nylm once it has `ca.crt` installed. `install.sh` puts it
at `https://<address>:<port>/nylm-ca.crt`; the browser warns the first
time, as it does not know nylm yet. On Android: download it, then
Settings → Security → More security settings → Encryption & credentials →
Install a certificate → CA certificate (the names vary a little by phone).
On a PC, import it into the browser's or the system's authorities.
A new `ca.crt` (if `/etc/nylm/tls/ca.*` is deleted) has to be installed
again everywhere.

## The app on a phone

Over HTTPS nylm is a web app a phone can install: open it in Chrome, then
menu → Install app (or Add to home screen). It opens like an app, from its
own icon (`manifest.json`, `icon-*.png`). Its service worker (`sw.js`)
keeps the page, home, notes and plants on the phone: they come from the
server when it answers (within 4 seconds) and from the phone's copy when it
does not, so they open offline. Library, music and server are online
only: their modules are never kept, and offline the page says they need the server. It never keeps API answers; notes and plants work
offline from their own copies (see Notes, Plants). Over plain HTTP browsers
allow neither.

## Plants

Plant care tracker (`src/api_plants.c`, API under `/api/plants`). Plants and
care types (watering, fertilising, ...) are archived, never deleted. A care
rule per plant and type says how often it is due: every N days, with optional
seasonal periods that change the interval or pause it, or once a year on a
fixed date. Logging a care entry makes the next due date count from that day;
nothing comes due during a pause. Due dates are computed on every read, from
the server's local date (the system time zone). Today lists what is late,
due today or this week, one group per care type (a watering round), most
urgent first: one tap on a row logs it done today, with Undo for 6 s;
its menu logs it on another day or opens the plant; the rest is under
Later. Plants lists the plants (care types are reached from there); a
plant's page has its schedule (ticked off the same way), its details
behind Edit, and its journal, a line per entry by month, each opening on
its note, photos, Edit and Delete. History shows the last 52 weeks (Monday to Sunday, this week last) as one
square per week, shaded by how many journal entries it has, notes and
archived plants and care types included; it filters by plant and care type
(`GET /api/plants/year` counts entries per week, plant and care type).

A journal entry has up to 4 photos. The browser makes each one a JPEG of at
most 1600 pixels and 640 KiB, and a thumbnail of at most 320 pixels and 64
KiB, and sends both as base64 (`POST /api/plants/photos/add`); the server
checks only that they are base64 JPEGs and never decodes a picture. Each is
stored once, named by the SHA-256 of the photo, in `$NYLM_DATA/plants/photos/`
(`care_photos` table), and sent as it is by `GET /api/plants/photo?hash=H&
size=full|thumb`. Removing a photo or deleting its entry removes the files
no other entry has.

Offline (the app on a phone, see above): the app keeps every answer it
reads on the device (IndexedDB), and every plant's page every 10 minutes
it is open, and shows them when the server is out of reach, with the due
dates counted from today; journal photos once seen are kept too. Care
logged then (Done, a new journal entry, photos on it) waits on the device,
shown as "logged, waiting to sync", and is sent when the server answers
again (when the app opens, comes back to the screen or the device is back
online). An entry the server refuses keeps its reason, to discard or try
again. Editing plants, rules and care types needs the server. Each entry
has a key the device made (`POST /api/plants/log/add {key, ...}`, 32
lowercase hex): when the server's answer is lost, the entry is sent again
with it, and the server adds it only once.

Each plant and care type has a colour from a fixed palette (butter, lime,
mint, teal, sky, periwinkle, lavender, orchid). In the app a plant's colour
is the stripe on its card and the dot before its name, a care type's colour
is its chip, and only late (rose) and today (peach) colour the due label.

## Notes

Quick reminders and notes (`src/api_notes.c`, `public/notes/`). Reminders
are one line each (200 bytes), added and ticked off. Notes have no title,
up to 20000 bytes of text with a little Markdown (`#` headings, `**bold**`,
`*italic*`, `` `code` ``, lists, `- [ ]` tasks ticked in place, `>`
quotes, ```` ``` ```` code blocks; never HTML). The app is the list
(search, the reminders, then the notes, newest first, each its first line
as a title) and a note beside it on a wide screen, or on its own on a
phone: read, its tasks ticked in place, Edit, Delete. Ticking a reminder
off has Undo (it adds it again, as a new one). The look follows the
device: paper by day, ink when it is dark. (Notes had tags until notes
migration 2 removed them.)

Each device keeps everything in the browser (IndexedDB) and works on that,
with or without the server; logging out clears it. One call,
`POST /api/notes/sync {since, changes}`, sends what changed on the device
and brings back every row changed since the device's last sync, 100 at a
time. Ids are made by the device (32 hex characters) and every row has a
rev, the value of one counter when it last changed. When two devices
changed the same thing: a removed reminder stays removed; a note
edited from an older rev keeps the server's note and comes back as a new
note next to it (nothing is lost), and removing such a note does nothing.
A change sent twice changes nothing. Removed rows stay, emptied, so other
devices learn of them.

## Library and Music

Tag editor for the music folder `NYLM_MUSIC` (`src/api_music.c`, API under
`/api/music`). The files are the truth: `music.db` caches their tags. A
track is any file below the folder with a music extension (mp3, mp2,
flac, ogg, oga, opus, m4a, m4b, m4p, mp4, aac, wav, aif, aiff, aifc, afc,
ape, wv, tta, mpc, spx, wma, asf, shn, mka, dsf, dff, dsdiff; any case).
An album is the tracks that share ALBUM and ALBUMARTIST. Dot files are
skipped and symlinks never followed. Only TagLib opens the files, and only
these tags are read or written: TITLE ALBUM ARTIST ALBUMARTIST TRACKNUMBER
DISCNUMBER DATE GENRE COMPOSER COMPILATION ISRC ASIN BPM COPYRIGHT
ENCODEDBY MOOD MEDIA LABEL CATALOGNUMBER BARCODE TITLESORT ALBUMSORT
ARTISTSORT ALBUMARTISTSORT COMPOSERSORT MUSICBRAINZ_TRACKID
MUSICBRAINZ_ALBUMID NAVIDROME_ID. Genre and composer keep several values,
in order; another tag with several values shows them joined by `"; "` and
is written back as one. Stray tags, the copies of the disc and track
numbers and the date other taggers write (DISC DISCC DISCTOTAL TOTALDISCS,
TRACK TRACKC TRACKTOTAL TOTALTRACKS, YEAR ORIGINALDATE), are only noted
(`tracks.strays`) and removed, never written: Navidrome reads DISC before
DISCNUMBER, TRACK before TRACKNUMBER and YEAR as the release date, so a
stale one hides nylm's value.

The server never opens a music file. It reads the cache, queues changes
and scans, and starts the three services that do work on the files, each its
own process, started by hand or from the web app (password again,
recorded in the `audit` table) through the root action `job-start`, which
only starts its unit:

- `nylm music-scan [PATH]` (`nylm-music-scan.service`): with a path (the
  folder, or a folder or file in it) scans that; without, runs the scans
  the web app queued (the whole library, or an album's files to read them
  again), or the whole library if none is queued. A folder's new and
  changed files are read (size, or ctime after the last scan), a single
  file always; tracks no longer there leave the cache. A scan of the whole
  library also counts the other files by extension (`[blank]`: none), and
  removes the stored pictures no track has.
  Without a path it first places the uploads that are ready (below) in
  the music folder's `Uploads` folder, each under its name made safe
  (`" (2)"` and on when it is taken, never over a file), and scans them.

  Upload (Music's Upload tab): `POST /api/music/upload/start {name, size}`
  (a music extension, 1 byte to 200 MiB; at most 1 GiB received or
  waiting) -> `{id}`, then `POST /api/music/upload/chunk {id, offset,
  data}` (base64 of at most 512 KiB, at the bytes received so far, else
  409 says where to go on) into `$NYLM_DATA/music/uploads/ID.part`; the
  last makes it `ID.EXT`, ready, and starts the scan (audited as
  `music-upload`) unless a service runs. `GET /api/music/uploads`: the
  latest 50 (`uploads` table). The server never opens an uploaded file;
  one half-received for a day is dropped.
- `nylm music-write` (`nylm-music-write.service`): writes the pending
  changes, track by track, then reads each track back into the cache.
  An album's Save (`POST /api/music/save {track}`) lists its tracks in
  `write_scope` and the write does only theirs; without the password for
  up to 100 tracks, with it for more (a massive write). Writing
  everything (`POST /api/music/write`, the password) clears the list.
  Each change keeps the value it replaced (`changes.old`, as the file
  had it) and the write that took it (`changes.run`, one number a run).
  The album page's Saved before and History list them, a write
  then an album, with Undo (`POST /api/music/undo {run, track}`): the
  replaced values of that write for the album of `track` are queued, as
  one batch like any edit, to save again; a tag changed since or with a
  pending change is left (`skipped`), and covers and stray tags are not
  undone. `GET /api/music/history?track=N`: the album's written changes.
- `nylm music-move` (`nylm-music-move.service`): moves each track to where
  the naming rule puts it (below), never over an existing file, and puts
  its new path in the cache; each move is recorded (`moves` table). The
  web app starts it only when no change is pending.

They never run together: each holds `$NYLM_DATA/music/library.lock`
exclusively. The server holds it shared for its own writes to `music.db`,
and refuses to queue or discard anything while a service runs (409).

The tags are edited in the Library app (`public/library/`): Inbox, Albums,
Unsaved and Tools (Names, Duplicates, Fixes, Files, History, Stats).
Music (`public/music/`) has Upload, Qobuz, Navidrome, DAP and Automation. Inbox (`GET
/api/music/albums`): the last scan with Scan again, then MusicBrainz's
suggestions (below) with Accept and Dismiss, then the albums with
unsaved changes, those that break the minimum (a required tag missing or
invalid, the date or compilation differing between tracks, a track
without a cover, covers that differ, several artists without being a
compilation), newest first (Navidrome's `nd_added`, else `added`), then those without a genre
(encouraged, not required); each opens its album. The album page: the
cover, the names and what is wrong; Save to files (that album's changes
only) and Discard; the album's tags, set for every track at once, genres
and composers with Copy and Paste (kept on the device; the list popup
adds the copied values); the tracks (disc, track, title, artist, and each
shared tag their values differ in); and, folded, every tag of every file
(below); Next opens the next album of the list it came from. Editing
never moves a file: that is Files, a job of its own. Albums finds an
album: a search (album, album artist, year, genres, composers), a filter
(all, needs work, not saved, no genre, no cover, new) and an order (A-Z,
newest, by year); each opens its page. The album page also has buttons that search RateYourMusic, Wikipedia and MusicBrainz for it
(in a new tab), Change cover… under the cover (and Use this cover on all
tracks while the tracks' pictures differ), Remove stray tags at the foot
of the album's form when its files have some, a read-only ★ on what is
starred in Navidrome, and every track with every tag, edited in place, under an album line
that sets a tag for every track at once (not the tags each track has its
own: disc, track, title, BPM, ISRC, MusicBrainz track; for BPM it has
Clear all, which removes the BPM of every track);
a value that differs from the rest of the album is outlined in red. Change
cover reads a picture file in the browser, scales it to at most 1200
pixels on a canvas and makes it a JPEG of at most 700 KiB, shows it, and
queues it.
Artist and album artist are typed in the cell, which lists the library's
names holding what is typed: choosing one saves it, else what is typed is
saved. Genres, composers and disc and track numbers are set in a popup in
the middle of the screen. Disc and track numbers: X first and Y worked out:
saving numbers the whole album again (Y per disc for track numbers; a
missing X gets the lowest free number). Every edit is queued at once as
one batch (`changes` table), and colours what will change. Unsaved: the
pending changes by album, then track, each opening on its own (those of tracks a scan removed in
one group), a search over every field, Discard for an album, a track or
all, and Write (everything, with the password); a change the write would refuse (its tag breaks a rule,
after the write's own fixes such as the disc number) is marked ⚠ with
why, and its track has ⚠, a button to its album: a track's changes are
written together, so none of them is written. Names (`GET /api/music/names?field=`, by
the planned tags, at most 20000): every artist, album artist, composer or
genre with how many tracks and albums have it, by name or by count, with a
search; one opens on its albums (`&name=`, each a button to it), Rename
(`POST /api/music/rename {field, from, to}`: to any name that passes the
rules) and, for a genre or composer, Remove (`POST /api/music/remove
{field, name}`). Each queues, as one batch, the change on every track
with that name; a track whose list would still break the rules (another
invalid genre, or no composer left) is left alone and counted. Duplicates (`GET /api/music/duplicates`, by the planned
tags; at most 500 rows a list): tracks with the same MusicBrainz track
id, or artist and title; albums (the tracks of one album and album artist
in one folder) with the same MusicBrainz album id, or album and album
artist (one album in several folders); the spellings of an artist, album
artist, composer or genre; and People: one name spelled several ways
across artist, album artist and composer, whose Use this one merges the
others into it in each field that has them. Names are the same when their
keys are (`src/dupes.c`): lower case, without accents on Latin letters,
punctuation, symbols and spaces, `&` read as "and", a leading "The "
dropped. A track or album has Copy path (or folder) and Open album; nylm
never removes a file. A spelling has Use this one (`POST
/api/music/merge`), which queues, as one batch, the change of the other
spellings to it on every track. Fixes: changes for every album that needs
them (`POST /api/music/fix/...`), by the planned tags, queued as one
batch like any edit; `"dry": true` works them out and queues nothing
(Preview, then Queue). The reply lists the albums it changes (the first
500, each with its tracks and new value) and those it leaves alone,
breaking the rules (the first 50), with Open album. They are for a new
batch. Date to year (`fix/years`): a date that is more than a year
("2011-05-03") becomes the year it starts with; an album with a date that
does not start with one is left alone. Compilation from the artists
(`fix/compilations`): an album whose tracks have different artists (case
aside) is marked a compilation. BPM from the audio (`fix/bpm`): each track
without a BPM gets the one `nylm music-bpm` found in its audio. That job
(`nylm-music-bpm.service`; Analyze…, `POST /api/music/bpm/start`, the
password, audited; how far it is: `GET /api/music/bpm`) holds the library
lock shared and, for each track without a BPM not analysed yet, has
ffmpeg decode its first 2 minutes to 11025 Hz mono, then finds the beat
(the rise of each 93 ms frame's loudness, 12 ms apart, and its
autocorrelation from 60 to 200 BPM, the tempo nearer 120 preferred), and
keeps it in `bpm_results` (none, with why, for a track shorter than 10 s
or without a steady beat). It reads the files and writes none. Composer from the album artist
(`fix/composers`): each track without a composer gets its album artist;
compilations are not changed, an album without an album artist is left
alone. The album page's
Remove stray tags (`POST /api/music/fix/strays {album}`) queues, as one
batch, a change (field `strays`) that removes all the stray tags of each
of its tracks that has some, only when the album has no pending change
and no missing or invalid tag (else 409, why). The album's track list
shows each track's picture (or "none"): what is embedded in the file. Files: the naming
rule, the tracks that can not move (why, Open album), those that move by
folder (each opening on its files, now and becoming), Move files (a job
of its own, only with no unsaved change; editing never moves a file),
and what the moves did (`GET /api/music/moves`). Checks (`src/checks.c`,
`warnings` of each row of `GET /api/music/albums`, by the planned tags):
what breaks no rule but is worth a look, never in the Inbox: a track's
genres hold no language and not "instrumental" (the languages are those
MusicBrainz proposes, `src/languages.c`); a title, artist, album, album
artist or composer in another script than Latin (to spell by hand); a
disc missing a track number or having one twice; tracks of more than one
file format; a track without a picture in its file; a compilation whose tracks
all have one artist; a year after this one. The Checks tool lists the
albums by check; an album's page shows a small warning with Checks.
Duplicates shows a chip
per list with its count. Qobuz: connect, download albums,
and what came of each download. History: the
written changes with their results, by save (by day before saves were
numbered), then album (Open album and a red Undo at the right of its
pill), then track. Stats: library counts,
albums by genre (a donut of the 12 largest, the rest as "other", and
every genre in a table) and by year (`GET /api/music/charts`, from the
files' tags), and the rules.

The rules for a value: required are title, album, artist, album artist,
track and disc number, date, composer and compilation (genre may be left
out); text is UTF-8 without control characters, at most 500 bytes; track
and disc number `X/Y`, positive whole numbers, X at most Y; date (the year)
and BPM positive whole numbers; compilation `0` or `1` (absent reads as
`0`); genres are words of lowercase `a-z`, `0-9`, `-`, `&` and `/` with one
space between them (`pop rock`, `r&b`).

The write service, per track, only through TagLib (`src/tags.c`): applies
the track's pending changes to the cached tags; mirrors TITLESORT,
ALBUMSORT, ARTISTSORT, ALBUMARTISTSORT and COMPOSERSORT (the composers
joined by `"; "`) from the tags that change, cutting them to 500 bytes;
sets a missing or invalid disc number to `1/1`; removes the stray tags of
the disc number, track number and date when it sets that tag (a warning
names them); checks the tags it sets
against the rules (those the changes set, and those it changes itself:
the sort tags, the disc number), not the track's others, which stay as
they are, valid or not; checks that the file still has the cached tags
(stray tags included: after upgrading, scan the library before writing);
writes what differs and reads the file back. A track's changes are
written together: when one fails, they all do. Each change ends `done`,
`warning` (done, and what nylm also changed, e.g. the disc number) or
`failed` (with the cause: an invalid tag, a file changed since the scan, a
file that does not read back as written).

The naming rule, from the cached tags: `ALBUMARTIST/ALBUM/NN - TITLE.ext`
below the music folder, or `D-NN - TITLE.ext` when the disc total is more
than 1 (NN: the track number, zero-padded to 2 digits or to the digits of
the track total; the extension in lower case). In each name
`/ \ : * ? " < > |` and control characters become `_`, spaces around and
dots at the end go, a leading dot becomes `_`, and it is cut to 255 bytes.
A track without album artist, album, title or an `X/Y` track number (or
with a disc number that is not `X/Y`) stays, and so do two tracks that
would get the same name. When all the tracks of a folder went to one
folder, the folder's other files go there too; emptied folders are
removed. Navidrome keeps a moved file's plays, stars and playlists when it
has read the file's tags before the move and they did not change in the
same scan (see Navidrome below).

TagLib writes in place. It saves MP3 tags as ID3v2.4 (upgrading ID3v2.3)
and adds an ID3v1 tag; both stay as TagLib writes them.

Album art: the scan reads every picture of a track (at most 32) with its
type ("Front Cover", ...) and description, and stores each picture once,
named by the SHA-256 of its bytes, in `$NYLM_DATA/music/art/`
(`track_pictures` and `art` tables). JPEG and PNG pictures also get a
thumbnail of at most 256 pixels, made by the scan with libjpeg-turbo and
libpng; the server never decodes a picture. `GET /api/music/art?hash=H&size=full|thumb`
sends one (the only API answer that is not JSON): the type from the
`art` table, cached by the browser for a year.

A new album cover is a JPEG of at most 700 KiB, sent as base64 in JSON
(`POST /api/music/cover`; the browser scales it down first). The server
checks only that it is base64 and starts like a JPEG, stores it in the
art folder, and queues a `picture` change (its hash) for every track of
the album. A picture already stored can be used the same way by its hash
(`{album, hash}`, Use this cover on all tracks) when it is a JPEG of at
most 700 KiB, as it is; any other the browser makes a JPEG and sends like
an upload. The write service checks that the stored bytes still have
that hash and decode completely (which makes the thumbnail), then
replaces all of the track's pictures with it as the front cover, and
checks it reads back.

Qobuz (`nylm-qobuz`, `nylm-qobuz.service`): one of
the two parts of nylm that talk to the internet (with MusicBrainz, below),
each a binary of its own so that only they link libssl (`src/https.c`:
TLS 1.2+, certificates checked, 30 s timeouts; the server never links it). The web app queues what it should do (`POST
/api/music/qobuz/start`, password again, audited) and shows how it went
(`GET /api/music/qobuz`); each run:

1. reads the Qobuz web player's `bundle.js` for its app id, OAuth key and
   the secrets that sign download requests;
2. finishes a login: the user opens the login link (with that app id),
   logs in, and pastes the `http://localhost/?code=...` address Qobuz
   then opens; the service exchanges the code for a token, kept in
   `music.db` (`qobuz_account`) and never sent to the browser;
3. downloads each queued album (`qobuz_downloads`; links like
   `https://www.qobuz.com/us-en/album/name/ID`, at most 50 at a time): the
   best FLAC Qobuz has, track by track, into `.nylm-qobuz/` in the music
   folder (scans skip dot folders); tags each through TagLib from Qobuz's
   data (title and album with their version, artist, album artist, track
   `N/tracks on its disc`, disc `D/discs`, year, composer, copyright,
   label, ISRC, barcode, compilation 0; no genre: the user's own) with the
   album cover; then, holding the library lock, moves the tracks where the
   naming rule puts them (never over a file) and scans those folders.

It holds `$NYLM_DATA/music/qobuz.lock`, not the library's, while it
downloads, so the library can be edited meanwhile. The signing scheme is
Qobuz's own and may change; then the service says that no secret signs
downloads.

MusicBrainz (`nylm-musicbrainz ids|genres`, `nylm-musicbrainz@.service`;
Music's Automation tab): two jobs, each started
with the password again (`POST /api/music/musicbrainz/start {password,
what}`, audited), what they did in `GET /api/music/musicbrainz` (the
latest 100 searches and lookups). Both ask musicbrainz.org (one request a
second) about 10 albums a run, the newest first (by `tracks.added`), and
propose what they find (`proposals` table), holding the library lock as
the server does; they never queue a change or touch the files. They also
run every night (`nylm-musicbrainz-ids.timer` at 03:40,
`nylm-musicbrainz-genres.timer` at 03:55), after the nightly scan
(`nylm-music-scan.timer`, 03:10); `install.sh` enables the three only when
`NYLM_MUSIC` is set. Qobuz scans its downloads itself.

A proposal (one per track and field while open) waits in the Library's
Inbox, under Suggestions, and on its album page: `GET
/api/music/proposals[?track=N]` lists the open ones a track still needs
(a genre while it has none, an id while it has no valid one), by album,
field and value, the newest first. `POST /api/music/proposals/decide
{track, field, accept}` decides those of the album of `track` for `field`
(`genre` or `musicbrainz_albumid`): accepted ones are queued as one batch,
like any edit, for the tracks that still need them; dismissed ones are
not. Decided proposals are kept (`accepted`, `dismissed`).

Album ids (`ids`): the next 10 albums, by their planned album and album
artist (both present), none of whose tracks has a valid planned
MusicBrainz album id (a release id, lowercase `8-4-4-4-12` hex; anything
else counts as none), the newest first, then in the order of the albums
list. Each is searched
for (`release:"album" AND artist:"album artist"`, the first 25 releases;
again without a leading "The " in the artist when that finds nothing
sure). Only a release whose title and artist credit are the same names
once normalised (ASCII case and punctuation, typographic quotes and
dashes, spaces, a leading "the" aside) is taken, an Official one first;
its id is proposed for the tracks still without a valid one. Recorded in
`musicbrainz_searches`: queued (proposed), unsure (releases found, none with these
names), not_found, failed, skipped (the album got an id meanwhile). An
album searched by the same names with queued, unsure or not_found is not
searched again; failed and skipped are.

Genres (`genres`): the next 10 albums without a planned genre, the newest
first, then in the order of the albums list, whose tracks without a genre
all have one planned MusicBrainz album id (an accepted one counts). It asks for
the release, then its release group: the genres MusicBrainz's users voted
for the group, else for the release; the 3 with the most votes that fit
the genre rule (and are at most 100 bytes), then the languages of the
lyrics as genres (`spanish`, `japanese`): those of the tracks' works (the
same request), any sung on at least one track, the 3 on the most tracks;
`instrumental` when no track is sung and a work has no lyrics. When no
work says, the release's language instead (that of its titles, so
English-titled albums sung in Japanese say only `english`). Languages
not in nylm's list or "several" are left out, and all of them when
`instrumental` is among the voted genres. They are proposed for the tracks
that still have no genre. Recorded in `musicbrainz_lookups`: queued
(proposed), none,
not_found, failed, skipped (the album got a genre meanwhile). An album
whose id was queued (proposed), none or not_found is not asked again; failed and
skipped are.

The service holds `$NYLM_DATA/music/musicbrainz.lock` while it runs (one
job at a time), so the library can be edited meanwhile; it does not need
`NYLM_MUSIC`.

Navidrome (`src/navidrome.c`, `src/api_navidrome.c`, API under
`/api/music/navidrome`), optional: the music server on this machine that
reads the same music folder. Set `NYLM_NAVIDROME` to its address, an
address in 127.0.0.0/8 (`http://127.0.0.1:4533`, a path after it if it
has one), and `NYLM_NAVIDROME_MUSIC` to the music folder as its container
sees it when that is not the path of `NYLM_MUSIC` (`/music`). nylm uses its
Subsonic API over plain HTTP, never off the machine (10 s timeouts), as
the player `nylm`, with a login of a Navidrome admin: the Navidrome tab
keeps it (`POST /api/music/navidrome/login`, nylm's password again,
audited) once Navidrome accepts it, in `music.db` (`navidrome_account`),
as the token login needs the password itself; it never goes to the
browser, the log or Navidrome (each call sends MD5(password + a new
salt)). A song is matched to nylm's library by its path (turn on Report
Real Path for the player `nylm` in Navidrome: Settings, Players).

The sync (`nylm navidrome-sync`, `nylm-navidrome-sync.service`, every
night at 04:50 by `nylm-navidrome-sync.timer`, which `install.sh`
enables with both `NYLM_MUSIC` and `NYLM_NAVIDROME`, or Scan in
Navidrome on the tab: `POST /api/music/navidrome/sync`, nylm's password
again, audited) holds the library lock, has Navidrome scan, then reads
every song (`search3`, 500 a call) and album (`getAlbumList2`) into
`music.db` (`navidrome_songs`, `navidrome_albums`, `navidrome_sync`),
with when each was added and starred. The tab shows from it how the two
compare (`GET /api/music/navidrome`: in both, only in nylm, only in
Navidrome, starred, Navidrome's last scan) and what differs (`GET
/api/music/navidrome/differences`, the first 200 each way). The Library
shows a read-only star on an album or track starred in Navidrome, and
orders "newest" by when Navidrome added the album (`nd_added`), else by
when nylm first saw it. The DAP still asks Navidrome live for its
starred albums and songs and playlists (`GET
/api/music/navidrome/starred`, `.../playlists`).

Navidrome's scans (`navidrome_scans`): Navidrome matches a moved file to
the one it knew by its tags (its persistent id: the MusicBrainz track id,
else album, disc, track number and title), so it must read new tags
before the files move, and a move needs a scan of its own. With
Navidrome set up, the write service first checks that it answers, and
has it scan after writing; the move service has it scan before and after
moving; nylm-qobuz after saving downloads. Each scan waits for one
Navidrome runs already, then asks for its own (`startScan`) and waits
until `getScanStatus` says it ended (at most an hour). When Navidrome
does not answer, the server refuses Write and Move (502; 409 without a
login) and the services change nothing; a scan after the files changed
that fails is recorded, and the Files and Unsaved tabs say to start one
in Navidrome by hand. Each sync scans too. The Navidrome tab lists the
last 20.

DAP (`src/dap.c`, `src/api_dap.c`, API under `/api/music/dap`): a digital
audio player plugged into the server as a USB drive (mass storage). The
DAP tab lists the file systems that are FAT or exFAT on a disk below a USB
port (`/sys/block`, udev's `/run/udev/data`, `/proc/self/mountinfo`; no
root): label, maker, model, size, UUID. One at a time is mounted at
`/mnt/nylm-dap` (`install.sh` makes the folder) by the root action
`dap-mount UUID`, which checks it all again (a `/dev/sd*` disk on USB, FAT
or exFAT, mounted nowhere, the mount point free) and mounts it for user
`nylm` with `nosuid,nodev,noexec`; `dap-umount` writes out what is cached
and unmounts it, so it can be unplugged. Both are recorded in the audit
table. A DAP can be given a name (`daps`, by its UUID; its capacity is
kept when it is named while plugged in). The DAP tab lists the DAPs nylm
knows, plugged in or not, and the drives it does not know yet; one is
chosen, and what goes on it can be changed whether it is plugged in or
not. The actions use
`blkid`, `findmnt`, `mountpoint`, `mount` and `umount` (util-linux).

Sync when plugged in (the DAP's switch; `POST /api/music/dap/auto {uuid,
auto}`, a named DAP only, `daps.auto`): udev (`/etc/udev/rules.d/90-nylm-dap.rules`,
from `deploy/`) starts `nylm-dap-plug@UUID.service` when a USB drive with
a FAT or exFAT file system and a `XXXX-XXXX` UUID is plugged in. As user
`nylm`, `nylm dap-plug UUID` does nothing unless that DAP is set to sync;
then it mounts it (`dap-mount`), waits for the library to be idle (at
most 30 min), queues a sync and starts `nylm-dap-sync.service`
(`job-start`), waits for it and unmounts it (`dap-umount`), without the
password; each is in the audit table (client `udev`, `dap-autosync`).
Any drive with that UUID gets the selection. The Sync button stays.

What goes on a DAP (`dap_items`, by its UUID) is a list of rules, added
from one panel, each list searched and in pages of 25: albums (by album
and album artist), tracks (all of them: `GET /api/music/tracks?q=&offset=`,
searched by title, artist, album and album artist, by the server), songs
(Navidrome's starred ones, one at a time), Navidrome playlists
(they follow their changes at each sync), and recipes, worked out again
at each sync (`{recipe, count}`, one of each a DAP): `starred` (Navidrome's
starred albums and songs then), `random-starred` (count of those songs,
others each sync, 1 to 2000), `random` (count albums, others each sync)
and `newest` (the count albums nylm saw last), 1 to 200 albums (`GET
/api/music/dap/items?uuid=`, `POST .../items/add`, `.../items/remove`).
The list says what each comes to now and the whole against the DAP's
capacity: albums and songs exactly, recipes about (newest exactly, random
as an average album, the starred ones from the last Navidrome sync), a
playlist's songs when it syncs. The DAP's Syncs page lists the latest
10 syncs: what each copied, kept and deleted, and each file that failed. Sync (`POST /api/music/dap/sync`, the password
again, audited) starts `nylm dap-sync`
(`nylm-dap-sync.service`), which brings the folder `Music` on the DAP
to the selection (`dap_syncs` records each, with its progress):

- the files of the selected albums and tracks and each playlist's songs
  that the library has (only music: a DAP shows the pictures embedded in
  the tracks; a picture file there is deleted), at their paths in the library with each name made safe for FAT (as
  the naming rule does); each playlist as `Music/NAME.m3u8`, paths
  relative to `Music`;
- a file already there with the same size and time (2 s) stays; one
  that is not is copied to `.nylm-part` in its folder, given the
  source's time, and renamed; what is in `Music` but not selected is
  deleted, and the folders left empty;
- it stops before changing anything when a playlist can not be read
  (Navidrome), when the DAP has no room for the copies (after the
  deletions), or when the drive mounted is not the DAP the sync is for;
  a file that fails (4 GiB or more on FAT, two names FAT can not tell
  apart, a source it can not read) is listed and the rest goes on.

Nothing outside `Music` is touched, and the sync can write nowhere else:
its unit lets it write only to `/mnt/nylm-dap` and nylm's music data
(`install.sh` writes that path in `nylm-dap-sync.service.d/data.conf`;
the music folder is read-only for it); it checks that `/mnt/nylm-dap`
is a FAT or exFAT mount of that DAP and not the music folder's file
system; and it copies and deletes only through folder handles opened
below `Music` without following links. While it runs it holds
`$NYLM_DATA/music/dap.lock` and the library lock shared: tags can be
edited, but scans, writes, moves, Qobuz and unmounting wait (409).

Automation (Music's tab; `GET /api/music/automation`): what runs by
itself: the nightly scan, MusicBrainz album ids and genres, the Navidrome
sync, each with its timer's next run and whether it is on
(`systemctl show` of the timer), how its last run went (its service, as
the Jobs panel reads it), and its failures of the last 7 days with the
latest one's note (failed or incomplete scans and unreadable files,
failed MusicBrainz searches and lookups, failed Navidrome syncs); Run now
starts it with the password, through the same route as before. What a
MusicBrainz task looked up (the latest 100) is a page of its own, searched
and in pages. Then the
DAPs set to sync when plugged in: when each last was, and how it went
(the audit table's `dap-autosync`).

## Server

Maintenance of the machine nylm runs on (`src/api_server.c`, API under
`/api/server`). Reads never ask for anything; everything that changes the
machine asks for the password again and is recorded in the `audit` table
of `server.db` (shown on Maintenance). nylm never updates or reboots the
machine: do that over SSH. Status that needs no root
comes from `/proc`, `/sys` and `statvfs()` (parsed by `src/sysinfo.c`);
what needs root goes through a root action.

The app has five tabs. Overview, read only: whether each service and
container is up (nylm's own jobs only when one failed), the ports open
beyond this machine, the latest SSH logins, and the machine in figures
(uptime, load, memory, disks, the hottest sensor, the newest backup, and
what SMART worries about). Services: the units and the containers.
Network: WireGuard, the open ports and the SSH logins. Storage: disks,
their health, what takes the room, and the backups. Maintenance: what
nylm did, newest first, by app: the actions recorded in Server's and in
Library and Music's audit tables (`GET /api/server/audit`,
`GET /api/music/audit`), and each job's last run. Each section shows a
spinner until its answer comes. Every list is rows of status (a dot and
a word), name, details and buttons; a log opens in a sheet over the
page, and a root action asks for the password in a dialog
(`public/server/server.css` has the look).

SSH logins (`GET /api/server/ssh`, action `ssh-logins`: sshd's latest
2000 journal lines, read only): the latest 50 accepted and failed logins,
newest first: who (and whether that user exists), from which address,
how and when.

Host: host name, kernel, uptime, load, memory and swap, and temperatures
(`/sys/class/hwmon`). Disks: each filesystem on a disk (ext4, btrfs, xfs,
vfat, ...; each device once), its size and free space; network and pseudo
filesystems are left out (a network mount that is gone would hang the
server). Red from 90 % used, amber from 80 %. Disk health: each disk's
SMART data (action `smart`: `smartctl -j -a -n standby` for every disk
`lsblk` lists, so a disk that is asleep is not woken): pass or fail,
temperature, hours on, and the signs of wear: reallocated, pending and
uncorrectable sectors (SATA), % used, spare and media errors (NVMe).

Long work is a job: a root script in `/usr/local/lib/nylm/jobs/` (from
`deploy/jobs/`) run by its own systemd unit, which `job-start` starts.
Every job holds an exclusive flock on that folder while it runs, so only
one runs at a time (the web app answers 409 meanwhile). The page shows the
unit's state (`systemctl show`, no root). systemd unloads a unit that has
stopped and forgets its run, so then the last run (when it started and
ended, and its result; "interrupted" if it never ended) comes from the
journal (action `unit-runs`: systemd's last 2 messages on starting each
unit nylm shows). Log: the last 100 lines of the unit's journal, from any
run (action `unit-journal`). A job's results are read back from its last
run's log (action `unit-log`, which finds that run in the journal when
systemd has forgotten it). All three show only nylm's own units, those in
`NYLM_UNITS` and the backup jobs. The actions and jobs read `/etc/nylm.conf` through
`deploy/lib.sh` (installed as `/usr/local/lib/nylm/lib.sh`), which checks
its values by the same rules as nylm; nylm refuses to start when a value
is invalid.

Services: the units in `NYLM_UNITS` and nylm itself (nylm's jobs are in
the Jobs panel and on their own tabs): state, since when or how the last
run ended (failed, or a service that is stopped, is wrong), and Log (the
last 100 lines of its journal). A name without a unit type is a service,
as systemd reads it (`docker` is `docker.service`).

Disk usage (`nylm-disk-usage.service`): Measure (password) sizes nylm's
data, the music, the backups, `/var/lib/docker` and each backup entry
with `du -sxb`, one line each in the journal, which the page reads back.

Containers (on Services, by compose project): every Docker container (action `docker-list`, which prints
only the fields shown, never a container's environment): state, health,
up since or exit code, restarts, published ports, CPU and memory; Log
(action `docker-logs NAME`: its last 500 lines) and Restart (password,
action `docker-restart NAME`: `docker restart`, not while a job runs).
A name is checked by Docker's rule in nylm and in the action, which also
checks that the container exists. nylm is never in the `docker` group.

Network: WireGuard (action `wg-show`: `wg show all dump` without the
private and preshared keys, which never leave the action): each
interface and its port, and each peer: where it last connected from (its
public address), its last handshake (connected while it is less than 3
minutes old), its VPN address and traffic, and a name you give it
(`wg_peers` in `server.db`, by public key; no password: a label). Open
ports: the listening TCP and unconnected UDP sockets of
`/proc/net/{tcp,udp}{,6}` (no root), each with what it is: nylm,
WireGuard, the container that publishes it, or a well-known service.

Backups: by hand, one entry at a time: `nylm` (nylm's data) and each
entry of `NYLM_BACKUP` (an app: its folders). Back up now (password;
`nylm-backup@NAME.service`, a root job) stops the running containers that
use any of the entry's folders, archives them (`tar --numeric-owner`,
each path without its leading `/`, through `zstd -19 --long=27`), starts
the containers again (also when something failed), checks the archive
(`zstd -t`), writes its SHA-256 and only then gives it its name:
`$NYLM_BACKUP_DIR/NAME/NAME-YYYYMMDDTHHMMSSZ.tar.zst` (UTC) and `.sha256`.
Then the entry's backups beyond the newest `NYLM_BACKUP_KEEP` go. nylm's
databases are copied with `sqlite3 .backup` (as user nylm, safe while it
runs) and archived under their own names; lock files are left out.
Archives are owned by root, readable by `NYLM_BACKUP_GROUP` (mode 640),
else by root only. The backup folder is on the data drive: it protects
against mistakes, not against that drive failing; keep a copy on your PC.

Settings in `/etc/nylm.conf` (restart nylm after changing them):

```sh
NYLM_UNITS="wg-quick@wg0 docker sshd"   # more units to show
NYLM_BACKUP="davis=/var/lib/docker/volumes/davis_data/_data immich=/srv/immich,/srv/immich-db compose=/home/you/docker"
NYLM_BACKUP_DIR=/mnt/data/backups       # must exist; not inside NYLM_DATA or an entry
NYLM_BACKUP_KEEP=2                      # backups kept of each entry, 1 to 100
NYLM_BACKUP_GROUP=you                   # may read the backups (for the copy to your PC)
```

Units are named as systemd names them (A-Z a-z 0-9 @ . _ : -). A backup
entry is `name=/path[,/path...]`: a name of a-z 0-9 - (not `nylm`, which is
nylm's own data) and absolute paths of A-Z a-z 0-9 / . _ - only. Put an
app and its database in one entry: they are stopped and archived together.
Back up the folder with your compose file and its `.env` as an entry too.

### Copying the backups to your PC

The PC pulls them over SSH with a key that may only read the backup
folder (`rrsync -ro`): the server never needs access to the PC, and the
key can not change anything on the server. Once, on the PC:

```sh
ssh-keygen -t ed25519 -f ~/.ssh/nylm-backups -N '' -C nylm-backups
cat ~/.ssh/nylm-backups.pub            # copy this line
```

On the server, as the user in `NYLM_BACKUP_GROUP`, add a line to
`~/.ssh/authorized_keys` (one line; paste the key):

```
command="/usr/bin/rrsync -ro /mnt/data/backups",restrict ssh-ed25519 AAAA... nylm-backups
```

Then, on the PC, whenever you want the new backups (without `--delete`
the PC keeps every backup it ever got), and check them:

```sh
rsync -av -e 'ssh -i ~/.ssh/nylm-backups' you@server: ~/nylm-backups/
cd ~/nylm-backups/davis && sha256sum -c davis-*.sha256
```

(With `rrsync` the remote path is relative to the backup folder: `you@server:`
is all of it, `you@server:davis/` one entry.)

### Restoring a backup

By hand, one entry at a time. The archive holds each path without its
leading `/`, with numeric owners, so it unpacks into place from `/`:

```sh
cd /mnt/data/backups/davis
sha256sum -c davis-20261004T123015Z.tar.zst.sha256    # it is whole
tar --zstd -tvf davis-20261004T123015Z.tar.zst | less  # what it holds
docker stop davis                                     # what uses it (nylm: sudo systemctl stop nylm)
sudo mv /var/lib/docker/volumes/davis_data/_data /var/lib/docker/volumes/davis_data/_data.old
sudo tar --zstd --numeric-owner -xpf davis-20261004T123015Z.tar.zst -C /
docker start davis                                    # check it works, then remove _data.old
```

From the PC: copy the archive back first (`rsync -av davis-....tar.zst
you@server:/tmp/` with a normal key), or unpack it on the PC with `-C`
into another folder to take single files out.

## Commands

On the server (the deployed app, run as user `nylm` by systemd):

```sh
sudo deploy/install.sh                 # install or update (after git pull)
sudo -u nylm env NYLM_DATA=/mnt/data/nylm nylm set-password
journalctl -u nylm -f                  # server logs
sudo systemctl start nylm-music-scan   # scan the music folder (or what is queued)
sudo systemctl start nylm-music-write  # write the pending tag changes
sudo systemctl start nylm-music-move   # move the files where their tags put them
sudo systemctl start nylm-qobuz        # Qobuz: what the web app queued
sudo systemctl start nylm-dap-sync     # copy the queued selection to the mounted DAP
sudo systemctl start nylm-musicbrainz@ids     # MusicBrainz album ids, 10 albums
sudo systemctl start nylm-musicbrainz@genres  # genres from MusicBrainz, 10 albums
sudo systemctl start nylm-navidrome-sync      # Navidrome scans; nylm reads its songs
sudo systemctl start nylm-music-bpm  # find the BPM of the tracks without one
systemctl list-timers 'nylm-*'         # the nightly scan, lookups and Navidrome sync
journalctl -u 'nylm-dap-plug@*'        # what a DAP did when it was plugged in
sudo -u nylm env NYLM_DATA=/mnt/data/nylm NYLM_MUSIC=/mnt/data/music \
    nylm music-scan /mnt/data/music/Some/Album   # scan one folder or file
journalctl -u nylm-music-scan -u nylm-music-write -u nylm-music-move -u nylm-qobuz \
    -u nylm-dap-sync -u 'nylm-musicbrainz@*'
sudo systemctl start nylm-disk-usage    # measure the folders (see the Storage tab)
journalctl -u nylm-disk-usage
sudo systemctl start nylm-backup@davis  # back up an entry (nylm: nylm's data)
journalctl -u nylm-backup@davis
```

In a checkout (a debug build with sanitizers, data in `./dev-data`):

```sh
make test                              # unit + end-to-end tests
NYLM_DATA=dev-data ./nylm-debug set-password   # once, before make run
make run                               # server on http://127.0.0.1:9004 (no TLS)
# The services by hand (the web app's buttons need the deployed root
# actions); NYLM_MUSIC is the music folder to use:
NYLM_DATA=dev-data NYLM_MUSIC=/path/to/music ./nylm-debug music-scan
NYLM_DATA=dev-data NYLM_MUSIC=/path/to/music ./nylm-debug music-write
NYLM_DATA=dev-data NYLM_MUSIC=/path/to/music ./nylm-debug music-move
NYLM_DATA=dev-data NYLM_MUSIC=/path/to/music ./nylm-qobuz-debug
NYLM_DATA=dev-data NYLM_MUSIC=/path/to/music ./nylm-debug dap-sync  # a DAP at /mnt/nylm-dap
NYLM_DATA=dev-data NYLM_MUSIC=/path/to/music ./nylm-debug dap-plug ABCD-1234  # as udev does
NYLM_DATA=dev-data ./nylm-musicbrainz-debug ids      # or genres
```

Configuration is environment variables; `nylm --help` lists them.
Build needs `gcc`, `make` and the system libraries `sqlite` (3.44+), `cjson`,
`openssl` (4.0+; the `openssl` command makes the certificate),
`taglib` (2.0+),
`libjpeg-turbo`, `libpng` and `zlib`, linked dynamically: `pacman -Syu` brings their
fixes. `make` builds `nylm`, `nylm-qobuz` and `nylm-musicbrainz`. The server app's root
actions also use `smartmontools`, `wireguard-tools`, `zstd`, and `rsync` for
the copy to your PC, and the BPM job `ffmpeg` (`install.sh` installs them; it also removes the
actions, jobs and units of nylm's that are no longer in `deploy/`).
