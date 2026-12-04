/*
 * Music app, a module of nylm's one page (public/common.js): music in and
 * out of the library. Its tags are edited in Library (public/library/).
 * Sections, after #/music:
 *   #/upload       music files from this device into the library (its
 *                  Uploads folder), and the latest uploads
 *   #/qobuz        connect to Qobuz, download albums into the library
 *   #/navidrome    the Navidrome login; how its library compares with
 *                  nylm's (as the last sync read it), what differs, and
 *                  Scan in Navidrome (the sync); its scans
 *   #/dap          the DAPs (USB drives): pick one, plugged in or not; its
 *                  switch to sync by itself when plugged in; mount,
 *                  unmount, name, sync; what goes on it (albums, songs,
 *                  playlists, and rules worked out at each sync) against
 *                  its capacity; what to add (each list searched and in
 *                  pages)
 *   #/dap/syncs    how the syncs went
 *   #/automation   what runs by itself (the nightly scan, MusicBrainz,
 *                  the Navidrome sync, DAPs synced when plugged in): when
 *                  next, how the last run went, its failures, Run now
 */

function shell(active, overview, ...content) {
  const tabs = [["upload", "Upload"], ["qobuz", "Qobuz"], ["navidrome", "Navidrome"],
                ["dap", "DAP"], ["automation", "Automation"]];
  return appPage("Music", tabs, active, ...content);
}

/* ---- the logs ---------------------------------------------------------------- */

/* Chip colours by state: green done, amber a problem, red failed, blue on
 * its way. */
const TONE = { done: "ok", placed: "ok", warning: "edit", failed: "bad", receiving: "edit",
               queued: "new", ready: "new", running: "new" };

/*
 * One line of a log (downloads, uploads, syncs, scans): the state as a
 * chip, what it is and its details, when; a note below. -> li of ul.log
 */
function logRow(state, label, title, details, time, note, action) {
  return el("li", { class: "log-row" },
    el("span", { class: `chip ${TONE[state] || "soft"}` }, label),
    el("span", { class: "log-what" },
      el("strong", {}, title),
      details ? el("span", { class: "muted" }, details) : null),
    el("span", { class: "muted log-when" }, showTime(time)),
    note ? el("p", { class: "note log-note" }, note) : null,
    action ? el("div", { class: "log-action" }, action) : null);
}

/* How many rows a paged list shows at once. */
const PAGE_ROWS = 25;

/*
 * A list with a search and pages: items, render(item) -> li, text(item)
 * -> what the search looks in (lower case is not needed), listClass the
 * list's class; placeholder for the search box, empty when nothing is
 * there (or found).
 */
function pagedList({ items, render, text, listClass, placeholder, empty }) {
  const search = el("input", { type: "search", placeholder, autocomplete: "off", spellcheck: "false",
                               "aria-label": "Search" });
  const list = el("ul", { class: listClass });
  const where = el("span", { class: "muted small" });
  const prev = el("button", { class: "btn mini", type: "button" }, "← Previous");
  const next = el("button", { class: "btn mini", type: "button" }, "Next →");
  let page = 0;
  const show = () => {
    const q = search.value.trim().toLowerCase();
    const hits = q ? items.filter((x) => text(x).toLowerCase().includes(q)) : items;
    const pages = Math.max(1, Math.ceil(hits.length / PAGE_ROWS));
    page = Math.min(page, pages - 1);
    const from = page * PAGE_ROWS;
    list.replaceChildren(...hits.slice(from, from + PAGE_ROWS).map(render));
    if (!hits.length) list.append(el("li", { class: "empty" }, q ? "Nothing found." : empty));
    where.textContent = hits.length ? `${from + 1}–${Math.min(from + PAGE_ROWS, hits.length)} of ${hits.length}` : "";
    prev.disabled = page === 0;
    next.disabled = page >= pages - 1;
  };
  search.addEventListener("input", () => { page = 0; show(); });
  prev.addEventListener("click", () => { page--; show(); });
  next.addEventListener("click", () => { page++; show(); });
  show();
  return el("div", { class: "stack paged" }, search, list,
            el("div", { class: "pager" }, prev, where, next));
}

/* A button to an album in the Library (another app: not navButton). */
function libraryAlbum(track) {
  return el("a", { class: "btn mini", href: `#/library/album/${track}` }, "Open album");
}

/* ---- upload ---------------------------------------------------------------- */

const UPLOAD_CHUNK = 512 * 1024;         /* bytes a request (the server's limit) */
const UPLOAD_MAX = 200 * 1024 * 1024;    /* bytes in one file (the server's limit) */
const UPLOAD_EXTS = ["mp3", "mp2", "flac", "ogg", "oga", "opus", "m4a", "m4b", "m4p", "mp4",
                     "aac", "wav", "aif", "aiff", "aifc", "afc", "ape", "wv", "tta", "mpc",
                     "spx", "wma", "asf", "shn", "mka", "dsf", "dff", "dsdiff"];
const UPLOAD_STATE = { receiving: "Not finished", ready: "Waiting for a scan",
                       placed: "In the library", failed: "Failed" };

/* Why file can not be uploaded, or null. */
function uploadProblem(file) {
  const ext = file.name.includes(".") ? file.name.split(".").pop().toLowerCase() : "";
  if (!UPLOAD_EXTS.includes(ext)) return "not a music file nylm reads";
  if (file.name.startsWith(".") || file.name.includes("/")) return "its name can not be used";
  if (!file.size) return "it is empty";
  if (file.size > UPLOAD_MAX) return "it is over 200 MB";
  return null;
}

/* Sends file in chunks, showing how far it is in bar and text. Resolves
 * to the last answer ({state, scanning}). */
async function sendFile(file, bar, text) {
  const { id } = await api("POST", "/api/music/upload/start", { name: file.name, size: file.size });
  let r = null;
  for (let offset = 0; offset < file.size; offset += UPLOAD_CHUNK) {
    const data = await base64Of(file.slice(offset, offset + UPLOAD_CHUNK));
    r = await api("POST", "/api/music/upload/chunk", { id, offset, data });
    bar.value = r.received;
    text.textContent = `${showSize(r.received)} of ${showSize(file.size)}`;
  }
  return r;
}

/* One upload in the log: its name, how it went, where it went. */
function uploadItem(u) {
  return logRow(u.state, UPLOAD_STATE[u.state] || u.state, u.name,
    [u.state === "receiving" ? `${showSize(u.received)} of ${showSize(u.size)}` : showSize(u.size),
     u.path ? relative(u.path) : null].filter(Boolean).join(" · "),
    u.finished || u.created, u.note, u.track != null ? libraryAlbum(u.track) : null);
}

/* A path relative to the music folder. */
let musicRoot = "";
function relative(path) {
  return musicRoot && path.startsWith(musicRoot + "/") ? path.slice(musicRoot.length + 1) : path;
}

async function uploadPage() {
  const [o, uploads] = await Promise.all([api("GET", "/api/music"),
                                          api("GET", "/api/music/uploads")]);
  musicRoot = o.root || "";
  const input = el("input", { type: "file", multiple: true, hidden: true,
                              accept: UPLOAD_EXTS.map((e) => `.${e}`).join(",") });
  const choose = el("button", { class: "btn go", type: "button", disabled: !o.configured },
                    "Choose files…");
  const zone = el("div", { class: "drop" },
    el("p", {}, "Drop music files here, or"), choose, input);
  const sending = el("ul", { class: "sending" });
  const send = async (files) => {
    choose.disabled = true;
    let placed = 0, scanning = false;
    for (const file of files) {
      const bar = el("progress", { max: String(file.size || 1), value: "0" });
      const text = el("span", { class: "muted small" });
      sending.append(el("li", {}, el("strong", { class: "path" }, file.name), bar, text));
      const why = uploadProblem(file);
      if (why) {
        text.textContent = `Not sent: ${why}.`;
        text.className = "differs-text small";
        continue;
      }
      try {
        const r = await sendFile(file, bar, text);
        text.textContent = `Sent: ${showSize(file.size)}`;
        placed++;
        scanning = scanning || r.scanning;
      } catch (err) {
        text.textContent = `Not sent: ${err.message}`;
        text.className = "differs-text small";
        if (err instanceof ApiError && err.status === 401) handleError(err);
      }
    }
    choose.disabled = false;
    if (placed) {
      setStatus(scanning ? `${plural(placed, "file", "files")} sent: the scan puts them in the library`
                         : `${plural(placed, "file", "files")} sent: the next scan puts them in the library`);
      /* Once the scan is done, the list shows where they went. */
      const poll = async () => {
        if (!sending.isConnected) return;
        try {
          const now = await api("GET", "/api/music");
          if (now.busy) setTimeout(poll, POLL_MS);
          else if (sending.isConnected) refresh();
        } catch (err) {
          handleError(err);
        }
      };
      setTimeout(poll, POLL_MS);
    }
  };
  choose.addEventListener("click", () => input.click());
  input.addEventListener("change", () => {
    const files = [...input.files];
    input.value = "";
    if (files.length) send(files);
  });
  zone.addEventListener("dragover", (e) => {
    e.preventDefault();
    zone.classList.add("over");
  });
  zone.addEventListener("dragleave", () => zone.classList.remove("over"));
  zone.addEventListener("drop", (e) => {
    e.preventDefault();
    zone.classList.remove("over");
    const files = [...e.dataTransfer.files];
    if (files.length && o.configured) send(files);
  });
  return shell("upload", o,
    el("section", { class: "card stack" },
      el("h2", {}, "Upload"),
      el("p", {}, "Music files from this device go into the library's Uploads folder, " +
                  "as they are; a scan reads them in, and they show in the Library's Inbox. " +
                  "Fix their tags there, then Files moves them where they belong."),
      el("p", { class: "muted small" }, "Up to 200 MB a file; a name already there gets " +
                                        "\" (2)\": nothing is written over."),
      o.configured ? zone : el("p", { class: "warn" }, "Music is not set up."),
      sending),
    el("section", { class: "section" },
      el("header", {}, el("h2", {}, "Latest uploads ", el("span", { class: "count" }, uploads.length))),
      uploads.length ? el("ul", { class: "log" }, uploads.map(uploadItem))
                     : el("p", { class: "empty" }, "Nothing uploaded yet.")));
}

/* ---- qobuz --------------------------------------------------------------- */

const DOWNLOAD_STATE = { queued: "Waiting", running: "Downloading", done: "Done",
                         warning: "Done, with a problem", failed: "Failed" };

/* A form that starts the Qobuz service with the password and what
 * inputs() gives (it throws invalid() if something is missing). */
function qobuzForm(intro, inputs, submitLabel, started, ...fields) {
  const password = el("input", { type: "password", name: "password", required: true,
                                 autocomplete: "current-password" });
  return form({ class: "raised" }, async () => {
    const extra = inputs();
    try {
      await api("POST", "/api/music/qobuz/start", { ...extra, password: password.value });
    } finally {
      password.value = "";
    }
    setStatus(started);
    refresh();
  },
    el("p", {}, intro),
    ...fields,
    field("Password", password, "Starting the Qobuz service needs your password again."),
    el("div", { class: "actions" }, el("button", { class: "btn go", type: "submit" }, submitLabel)));
}

/* One download in the log: the album, how it went. */
function downloadItem(d) {
  return logRow(d.state, DOWNLOAD_STATE[d.state] || d.state, d.title || `Album ${d.album_id}`,
    [d.artist, d.tracks ? `${d.saved} of ${plural(d.tracks, "track", "tracks")} saved` : null]
      .filter(Boolean).join(" · "),
    d.finished || d.started || d.requested, d.note);
}

async function qobuzPage() {
  const [o, qb] = await Promise.all([api("GET", "/api/music"), api("GET", "/api/music/qobuz")]);
  const status = el("p", {}, qb.running ? "The Qobuz service is running…" : "");
  if (qb.running) watchRunning("/api/music/qobuz", status, "Qobuz finished");
  const ready = o.available && !qb.running;

  const pasted = el("input", { type: "text", name: "login", required: true, autocomplete: "off",
                               spellcheck: "false", maxlength: 2048 });
  const connect = qb.login_url
    ? qobuzForm("Log in at Qobuz. Qobuz then opens an address on localhost that does not load: " +
                "copy that whole address from the address bar and paste it here.",
                () => ({ login: pasted.value.trim() }), "Connect", "Connecting to Qobuz",
                el("div", { class: "actions" },
                  el("button", { class: "btn", type: "button",
                                 onclick: () => window.open(qb.login_url, "_blank", "noopener") },
                     "Open the Qobuz login")),
                field("Address Qobuz opened", pasted))
    : qobuzForm("First nylm reads the Qobuz web player's app id, which the login link needs.",
                () => ({}), "Get the login link", "Getting the login link");

  const links = el("textarea", { name: "urls", rows: 4, required: true, spellcheck: "false",
                                 placeholder: "https://www.qobuz.com/us-en/album/name/0123456789" });
  const download = qobuzForm(
    "Album links, one per line (at most 50). Each album is downloaded in the best FLAC Qobuz " +
    "has, tagged from Qobuz (no genre: add your own), saved where the naming rule puts it " +
    "(never over a file) and scanned.",
    () => {
      const urls = links.value.split("\n").map((l) => l.trim()).filter(Boolean);
      if (!urls.length) throw invalid("Paste at least one album link.");
      return { urls };
    }, "Download", "Downloading started", field("Album links", links));

  const account = el("section", { class: "card stack" },
    el("h2", {}, "Qobuz"),
    el("p", {}, qb.connected ? `Connected${qb.label ? ` (${qb.label})` : ""}.`
                             : "Not connected."),
    qb.login_pending ? el("p", { class: "muted" }, "A login waits for the Qobuz service.") : null,
    qb.error ? el("p", { class: "differs-text" }, qb.error) : null,
    !o.available ? el("p", { class: "warn" }, "The music folder is not available (is the " +
                                              "drive mounted?).") : null,
    status);
  const connectSection = qb.connected
    ? el("details", { class: "fold-section" }, el("summary", {}, "Connect again"), connect)
    : el("section", { class: "section" }, el("header", {}, el("h2", {}, "Connect")), connect);
  return shell("qobuz", o, account,
    ready && qb.connected ? el("section", { class: "section" },
                              el("header", {}, el("h2", {}, "Download")), download) : null,
    ready ? connectSection : null,
    el("section", { class: "section" },
      el("header", {}, el("h2", {}, "Downloads ", el("span", { class: "count" }, qb.downloads.length))),
      qb.downloads.length
        ? el("ul", { class: "log" }, qb.downloads.map(downloadItem))
        : el("p", { class: "empty" }, "Nothing downloaded yet.")));
}

/* ---- navidrome ----------------------------------------------------------- */

const REAL_PATH_HINT = "nylm finds Navidrome's songs in the library by their paths: turn on " +
  "Report Real Path for the player nylm in Navidrome (Settings → Players).";

const SCAN_STATE_TEXT = { running: "Scanning", done: "Done", failed: "Failed" };

/* One of Navidrome's scans (or a refused check). Rose: failed. */
function navidromeScan(sc) {
  const check = sc.reason.startsWith("before-") && sc.state === "failed" &&
                sc.note.includes("nothing was");
  return logRow(sc.state, SCAN_STATE_TEXT[sc.state] || sc.state,
    `${check ? "Check" : "Scan"} ${NAVIDROME_REASON[sc.reason] || sc.reason}`,
    sc.finished && sc.state === "done" ? `took ${Math.max(0, sc.finished - sc.started)} s` : null,
    sc.finished || sc.started, sc.note);
}

/* The figures of the last sync: [label, value, small]. */
function syncFigures(sy) {
  return [
    ["In both", String(sy.both_have), `of ${plural(sy.tracks, "track", "tracks")} in nylm`],
    ["Only in nylm", String(sy.only_nylm), sy.only_nylm ? "Navidrome does not have them" : "none"],
    ["Only in Navidrome", String(sy.only_navidrome), sy.only_navidrome ? "nylm does not have them" : "none"],
    ["Starred", `${sy.starred_albums} · ${sy.starred_songs}`, "albums · songs"],
    ["Navidrome has", plural(sy.songs, "song", "songs"), plural(sy.albums, "album", "albums")],
    ["Navidrome's last scan", sy.last_scan ? showTime(sy.last_scan) : "unknown", null],
  ];
}

function figureList(list) {
  return el("dl", { class: "figures" }, list.map(([label, value, small]) =>
    el("div", {}, el("dt", {}, label), el("dd", {}, value),
       small ? el("dd", { class: "muted small" }, small) : null)));
}

/* One difference: what it is, where, and Open album for nylm's. */
function differenceRow(d) {
  return el("li", { class: "log-row" },
    el("span", { class: "log-what" },
      el("strong", {}, d.title || "No title"),
      el("span", { class: "muted" }, [d.artist, d.album].filter(Boolean).join(" · "))),
    el("p", { class: "note log-note" }, d.path ? relative(d.path) : "Not in the music folder"),
    d.track != null ? el("div", { class: "log-action" }, libraryAlbum(d.track)) : null);
}

/* What differs, both ways, loaded when opened. */
function differences(sy) {
  const body = el("div", { class: "stack" }, loadingNote());
  const side = (title, list, total, empty) => el("section", { class: "section" },
    el("header", {}, el("h3", {}, title, " ", el("span", { class: "count" }, total))),
    list.length ? el("ul", { class: "log" }, list.map(differenceRow)) : el("p", { class: "empty" }, empty),
    total > list.length ? el("p", { class: "muted" }, `The first ${list.length} of ${total}.`) : null);
  api("GET", "/api/music/navidrome/differences").then((d) => body.replaceChildren(...[
    side("Only in nylm", d.only_nylm, sy.only_nylm, "Navidrome has every track nylm has."),
    side("Only in Navidrome", d.only_navidrome, sy.only_navidrome, "nylm has every song Navidrome has."),
    sy.only_navidrome && d.only_navidrome.every((x) => !x.path)
      ? el("p", { class: "warn" }, REAL_PATH_HINT) : null,
  ].filter(Boolean))).catch((err) => {
    if (err instanceof ApiError && err.status === 401) handleError(err);
    else body.replaceChildren(el("p", { class: "differs-text" }, err.message));
  });
  return body;
}

/* The sync: the figures, Scan in Navidrome, and what differs. busy: a
 * service holds the library (o.busy). */
function syncSection(nd, o) {
  const sy = nd.sync;
  const running = o.busy === "navidrome";
  const scan = passwordForm("/api/music/navidrome/sync", {},
    "Navidrome scans the music folder, then nylm reads what it has: every song and album, " +
    "when each was added and whether it is starred. It runs every night too.",
    "Scan in Navidrome", "Navidrome is scanning…");
  const button = el("button", { class: "btn go", type: "button", disabled: Boolean(o.busy) || !nd.connected,
                                onclick: () => scan.open() }, "Scan in Navidrome…");
  const head = el("header", {}, el("h2", {}, "In sync?"),
    el("div", { class: "actions" }, button));
  const status = el("p", { class: running ? "loading" : "muted" },
    running ? [el("span", { class: "spin", "aria-hidden": "true" }), "Navidrome is scanning, then nylm reads it…"]
      : sy ? `Read ${showTime(sy.synced)}.`
        : "Not read yet: Scan in Navidrome to compare.");
  if (running) {
    const poll = async () => {
      if (!status.isConnected) return;
      try {
        const now = await api("GET", "/api/music");
        if (!status.isConnected) return;
        if (now.busy === "navidrome") setTimeout(poll, POLL_MS);
        else {
          setStatus("Navidrome sync finished");
          refresh();
        }
      } catch (err) {
        handleError(err);
      }
    };
    setTimeout(poll, POLL_MS);
  }
  const content = [head, status, scan];
  if (sy) {
    const allGood = !sy.only_nylm && !sy.only_navidrome;
    content.push(
      el("p", { class: allGood ? "good" : "warn" },
         allGood ? "Navidrome and nylm have the same files." : "Navidrome and nylm differ: see below."),
      figureList(syncFigures(sy)),
      allGood ? null : el("details", { class: "fold-section" },
        el("summary", {}, "What differs"), differences(sy)));
  }
  return el("section", { class: "section" }, ...content);
}

async function navidromePage() {
  const [o, nd] = await Promise.all([api("GET", "/api/music"), api("GET", "/api/music/navidrome")]);
  musicRoot = o.root || "";
  if (!nd.configured) {
    return shell("navidrome", o, el("section", { class: "card stack" },
      el("h2", {}, "Navidrome"),
      el("p", {}, "Navidrome is not set up. To use it, set its address on this machine in " +
                  "/etc/nylm.conf, like NYLM_NAVIDROME=http://127.0.0.1:4533, and, when its " +
                  "container sees the music folder at another path, that path, like " +
                  "NYLM_NAVIDROME_MUSIC=/music. Then restart nylm."),
      el("p", { class: "muted" }, "With Navidrome set up, nylm has it scan the library after " +
                                  "a write and before and after a move, so that it keeps its " +
                                  "plays, stars and playlists when files move.")));
  }
  const user = el("input", { type: "text", name: "user", required: true, autocomplete: "off",
                             maxlength: 64, value: nd.user || "" });
  const ndPassword = el("input", { type: "password", name: "navidrome_password", required: true,
                                   autocomplete: "off", maxlength: 256 });
  const password = el("input", { type: "password", name: "password", required: true,
                                 autocomplete: "current-password" });
  const login = form({ class: "raised" }, async () => {
    try {
      const r = await api("POST", "/api/music/navidrome/login",
                          { user: user.value, navidrome_password: ndPassword.value,
                            password: password.value });
      setStatus(`Navidrome login kept: ${r.user}`);
    } finally {
      ndPassword.value = "";
      password.value = "";
    }
    refresh();
  },
    el("p", {}, "An admin of Navidrome: starting its scans needs one. nylm checks the login " +
                "with Navidrome before it keeps it; the password stays on the server."),
    field("Navidrome user", user),
    field("Navidrome password", ndPassword),
    field("Password", password, "Changing the login needs your nylm password again."),
    el("div", { class: "actions" }, el("button", { class: "btn go", type: "submit" }, "Keep login")));
  const state = el("section", { class: "card stack" },
    el("h2", {}, "Navidrome"),
    el("p", {}, `At ${nd.url}, its music folder ${nd.music}.`),
    el("p", {}, !nd.user ? "No login yet: add one below."
                : nd.connected ? `Connected as ${nd.user}` +
                                 (nd.version ? ` (Navidrome ${nd.version}).` : ".")
                : `Not connected as ${nd.user}.`),
    nd.error ? el("p", { class: "differs-text" }, nd.error) : null);
  const scans = el("section", { class: "section" },
    el("header", {}, el("h2", {}, "Scans ", el("span", { class: "count" }, nd.scans.length))),
    el("p", { class: "muted" }, "Navidrome scans the library after a write and before and " +
                                "after a move: it matches a moved file to the one it knew by " +
                                "its tags, and keeps its plays, stars and playlists. With " +
                                "Navidrome not answering, nothing is written or moved. It " +
                                "scans for each sync too."),
    nd.scans.length ? el("ul", { class: "log" }, nd.scans.map(navidromeScan))
                    : el("p", { class: "empty" }, "No scans yet."));
  return shell("navidrome", o, state,
    nd.user ? syncSection(nd, o) : null,
    scans,
    nd.user ? el("details", { class: "fold-section" }, el("summary", {}, "Change the login"), login)
            : el("section", { class: "section" }, el("header", {}, el("h2", {}, "Login")), login));
}

/* ---- dap ------------------------------------------------------------------- */

/* A drive's name: the one given in nylm, else its label, else its device. */
function driveName(d) {
  return d.name || (d.label ? d.label.replaceAll("_", " ") : `USB drive ${d.dev}`);
}

/* What a drive is: maker, model, file system, size, UUID. */
function driveFacts(d) {
  return [[d.vendor, d.model].filter(Boolean).join(" ").replaceAll("_", " "),
          d.fstype === "vfat" ? "FAT" : "exFAT", showSize(d.size), d.uuid]
    .filter(Boolean).join(" · ");
}

/* A form that names the drive, hidden until opened. */
function nameForm(d) {
  const name = el("input", { type: "text", name: "name", required: true, maxlength: 64,
                             value: d.name || "" });
  const node = form({ class: "raised", hidden: true }, async () => {
    await api("POST", "/api/music/dap/name", { uuid: d.uuid, name: name.value.trim() });
    setStatus(`Named ${name.value.trim()}`);
    refresh();
  },
    field("Name", name, "How nylm shows this DAP, plugged in or not."),
    el("div", { class: "actions" },
      el("button", { class: "btn go", type: "submit" }, "Save"),
      el("button", { class: "btn", type: "button", onclick: () => { node.hidden = true; } },
         "Cancel")));
  node.open = () => {
    node.hidden = false;
    name.focus();
  };
  return node;
}

/* Runs a mount or unmount, then shows the page again. */
async function dapAction(button, path, body, done) {
  button.disabled = true;
  try {
    await api("POST", path, body);
    setStatus(done);
    refresh();
  } catch (err) {
    button.disabled = false;
    handleError(err);
  }
}

const SYNC_STATE = { queued: "Waiting", running: "Copying", done: "Done",
                     warning: "Done, with problems", failed: "Failed" };

/* One sync in the log: the DAP, how it went. */
function syncItem(sy, drives) {
  const drive = drives.find((d) => d.uuid === sy.uuid);
  const counts = [
    sy.state === "running" && sy.total ? `${showSize(sy.bytes)} of ${showSize(sy.total)} copied…`
      : sy.copied ? `${plural(sy.copied, "file", "files")} copied (${showSize(sy.bytes)})` : null,
    sy.kept ? `${sy.kept} there already` : null,
    sy.deleted ? `${sy.deleted} deleted` : null,
    sy.failed ? `${sy.failed} failed` : null,
    sy.missing ? `${sy.missing} not in the library` : null,
  ].filter(Boolean);
  return logRow(sy.state, SYNC_STATE[sy.state] || sy.state, drive ? driveName(drive) : sy.uuid,
    counts.join(" · "), sy.finished || sy.started || sy.requested, sy.note);
}

/* Adds something to what goes on the DAP uuid, then shows the page again. */
async function addItem(button, uuid, what, label) {
  button.disabled = true;
  try {
    const r = await api("POST", "/api/music/dap/items/add", { uuid, ...what });
    setStatus(r.added ? `On the DAP: ${label}` : `${label} is on the DAP already`);
    refresh();
  } catch (err) {
    button.disabled = false;
    handleError(err);
  }
}

/* The rules worked out at each sync (Navidrome's for starred ones). */
const RECIPES = {
  starred: { title: () => "Everything starred", unit: null, navidrome: true,
             about: "The albums and songs starred in Navidrome" },
  "random-starred": { title: (n) => `${plural(n, "random starred song", "random starred songs")}`,
                      unit: "songs", max: 2000, start: 100, navidrome: true,
                      about: "Others each sync, from the songs starred in Navidrome" },
  random: { title: (n) => `${plural(n, "random album", "random albums")}`, unit: "albums",
            max: 200, start: 10, about: "Others each sync: something to rediscover" },
  newest: { title: (n) => `The ${plural(n, "newest album", "newest albums")}`, unit: "albums",
            max: 200, start: 10, about: "By when they came into the library" },
};

const KIND_LABEL = { album: "Album", track: "Song", playlist: "Playlist" };

/* s with its first letter in upper case. */
function capitalized(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/* "1.2 GB", or "about 1.2 GB" when it is an estimate. */
function sizeText(bytes, estimate) {
  return `${estimate ? "about " : ""}${showSize(bytes)}`;
}

/* One rule of the DAP: what it is, what it comes to now, Remove. */
function ruleItem(it) {
  const remove = el("button", { class: "btn mini", type: "button", "aria-label": "Remove",
                                onclick: () => working(remove, async () => {
    await api("POST", "/api/music/dap/items/remove", { id: it.id });
    setStatus("Taken off: the next sync deletes it from the DAP");
    refresh();
  }).catch(handleError) }, "Remove");
  const recipe = RECIPES[it.kind];
  const gone = !recipe && it.kind !== "playlist" && it.track == null;
  const title = recipe ? recipe.title(it.count)
              : it.kind === "playlist" ? it.name : it.kind === "album" ? it.album : it.title;
  const facts = [
    recipe ? recipe.about : it.kind === "playlist" ? "Follows the playlist in Navidrome"
      : it.kind === "track" ? it.artist : it.albumartist,
    gone ? null : it.tracks != null ? plural(it.tracks, "track", "tracks") : null,
    gone || it.size == null ? null : sizeText(it.size, it.estimate),
  ].filter(Boolean).join(" · ");
  return el("li", { class: "rule" },
    el("span", { class: `chip ${recipe || it.kind === "playlist" ? "new" : "soft"}` },
       recipe ? "Each sync" : KIND_LABEL[it.kind]),
    el("div", { class: "rule-text" },
      el("strong", {}, title || "No name"),
      el("span", { class: "muted small" }, facts),
      gone ? el("span", { class: "differs-text small" }, "No longer in the library") : null),
    el("div", { class: "actions" },
      !gone && !recipe && it.kind !== "playlist" ? libraryAlbum(it.track) : null, remove));
}

/* How full the DAP would be: the selection against its capacity. */
function capacityBar(sel, capacity) {
  if (!capacity) {
    return el("p", { class: "muted" }, `${plural(sel.tracks, "track", "tracks")}, ` +
              `${sizeText(sel.size, sel.estimate)}: plug it in once to know its size.`);
  }
  const f = Math.min(1, sel.size / capacity);
  const fill = el("span");
  fill.style.width = `${(f * 100).toFixed(1)}%`;
  const over = sel.size > capacity;
  return el("div", { class: "capacity" },
    el("div", { class: `capacity-bar ${over ? "over" : f > 0.9 ? "near" : ""}`, role: "img",
                "aria-label": `${Math.round(f * 100)} % of the DAP` }, fill),
    el("p", { class: over ? "differs-text small" : "muted small" },
       `${sizeText(sel.size, sel.estimate)} of ${showSize(capacity)}` +
       ` · ${plural(sel.tracks, "track", "tracks")}` +
       (over ? ": more than fits, the sync would stop" : "") +
       (sel.items.some((it) => it.kind === "playlist") ? " · and the playlists' songs" : "")));
}

/* The smart rules: each with how many (counted ones), Add or Change. */
function recipeRows(uuid, items, navidrome) {
  return el("ul", { class: "recipes" }, Object.entries(RECIPES)
    .filter(([, r]) => navidrome || !r.navidrome)
    .map(([kind, r]) => {
      const on = items.find((it) => it.kind === kind);
      const count = r.unit ? el("input", { type: "number", min: "1", max: String(r.max), step: "1",
                                           inputmode: "numeric", value: on ? on.count : r.start,
                                           "aria-label": `How many ${r.unit}` }) : null;
      const set = el("button", { class: "btn go", type: "button", disabled: Boolean(on) && !r.unit },
                     on ? (r.unit ? "Change" : "On") : "Add");
      set.addEventListener("click", () => {
        const n = r.unit ? Number(count.value) : 0;
        if (r.unit && !(Number.isInteger(n) && n >= 1 && n <= r.max)) {
          setStatus(`A whole number of ${r.unit} from 1 to ${r.max}.`, true);
          return;
        }
        addItem(set, uuid, r.unit ? { recipe: kind, count: n } : { recipe: kind }, r.title(n));
      });
      return el("li", { class: "recipe" },
        el("div", { class: "recipe-text" },
          el("strong", {}, r.unit ? capitalized(r.title(2).replace(/^(The )?2 /, "$1")) : r.title()),
          el("span", { class: "muted small" }, r.about)),
        el("div", { class: "actions" }, count, r.unit ? el("span", { class: "muted small" }, r.unit) : null, set));
    }));
}

/* Where to add from: a chip each; one shown at a time. */
const ADD_FROM = [["smart", "Each sync"], ["albums", "Albums"], ["tracks", "All tracks"],
                  ["playlists", "Playlists"], ["songs", "Starred songs"]];
let addFrom = "smart";

/* Every track of the library, searched and paged by the server (GET
 * /api/music/tracks): a search box, the page (render(track) -> li), pages. */
function trackSearch(render) {
  const search = el("input", { type: "search", placeholder: "Title, artist or album",
                               autocomplete: "off", spellcheck: "false", "aria-label": "Search" });
  const list = el("ul", { class: "rules" });
  const where = el("span", { class: "muted small" });
  const prev = el("button", { class: "btn mini", type: "button" }, "← Previous");
  const next = el("button", { class: "btn mini", type: "button" }, "Next →");
  let offset = 0, asked = 0, timer = null;
  const show = async () => {
    const mine = ++asked;
    const q = search.value.trim();
    const r = await api("GET", `/api/music/tracks?q=${encodeURIComponent(q)}&offset=${offset}`);
    if (mine !== asked) return; /* a newer search answers instead */
    list.replaceChildren(...r.tracks.map(render));
    if (!r.tracks.length) list.append(el("li", { class: "empty" }, q ? "Nothing found." : "The library has no tracks."));
    where.textContent = r.total ? `${offset + 1}–${offset + r.tracks.length} of ${r.total}` : "";
    prev.disabled = offset === 0;
    next.disabled = offset + r.tracks.length >= r.total;
  };
  const again = () => show().catch(handleError);
  search.addEventListener("input", () => {
    clearTimeout(timer);
    offset = 0;
    timer = setTimeout(again, 250);
  });
  prev.addEventListener("click", () => { offset = Math.max(0, offset - PAGE_ROWS); again(); });
  next.addEventListener("click", () => { offset += PAGE_ROWS; again(); });
  again();
  return el("div", { class: "stack paged" }, search, list, el("div", { class: "pager" }, prev, where, next));
}

/* What can be added to the DAP uuid: the rules worked out at each sync,
 * library albums and tracks by search, and with Navidrome its playlists
 * and starred songs (each loaded when its chip is chosen), all in pages. */
function addPanel(uuid, items, navidrome) {
  const have = new Set(items.map((it) => it.kind === "album" ? `a${it.album}\u0000${it.albumartist}`
                                       : it.kind === "track" ? `t${it.track}` : `p${it.playlist}`));
  const addButton = (key, what, label) => {
    if (have.has(key)) return el("span", { class: "muted small" }, "On it");
    const b = el("button", { class: "btn go mini", type: "button",
                             onclick: () => addItem(b, uuid, what, label) }, "Add");
    return b;
  };
  const line = (title, facts, button) => el("li", { class: "rule" },
    el("div", { class: "rule-text" }, el("strong", {}, title),
       facts ? el("span", { class: "muted small" }, facts) : null),
    el("div", { class: "actions" }, button));
  const body = el("div", { class: "stack" });
  const show = async () => {
    body.replaceChildren(loadingNote());
    try {
      if (addFrom === "smart") {
        body.replaceChildren(el("p", { class: "muted" }, "Worked out again at every sync, so the " +
                                     "DAP follows the library."), recipeRows(uuid, items, navidrome));
      } else if (addFrom === "albums") {
        const albums = await api("GET", "/api/music/albums");
        body.replaceChildren(pagedList({
          items: albums, listClass: "rules", placeholder: "Album or album artist",
          empty: "The library has no albums.",
          text: (a) => `${a.album ?? ""} ${a.albumartist ?? ""}`,
          render: (a) => line(a.album || "No album name",
            `${a.albumartist || "No album artist"} · ${plural(a.tracks, "track", "tracks")}`,
            addButton(`a${a.album}\u0000${a.albumartist}`, { album: a.track }, a.album || "the album")),
        }));
      } else if (addFrom === "tracks") {
        body.replaceChildren(trackSearch((x) => line(x.title || "No title",
          [x.artist, x.album].filter(Boolean).join(" · "),
          addButton(`t${x.id}`, { track: x.id }, x.title || "the track"))));
      } else if (addFrom === "playlists") {
        const { playlists } = await api("GET", "/api/music/navidrome/playlists");
        body.replaceChildren(el("p", { class: "muted" }, "A playlist follows its changes in " +
                                     "Navidrome at each sync, and goes on the DAP as an M3U8."),
          pagedList({
            items: playlists, listClass: "rules", placeholder: "Playlist",
            empty: "Navidrome has no playlists.", text: (pl) => pl.name || "",
            render: (pl) => line(pl.name || "No name", plural(pl.songs ?? 0, "song", "songs"),
              addButton(`p${pl.id}`, { playlist: pl.id, name: pl.name || pl.id }, pl.name || "the playlist")),
          }));
      } else {
        const { songs } = await api("GET", "/api/music/navidrome/starred");
        body.replaceChildren(el("p", { class: "muted" }, "One song at a time; for all of them, " +
                                     "use Everything starred."),
          pagedList({
            items: songs.filter((x) => x.track != null), listClass: "rules",
            placeholder: "Title, artist or album", empty: "No starred song is in the library.",
            text: (x) => `${x.title ?? ""} ${x.artist ?? ""} ${x.album ?? ""}`,
            render: (x) => line(x.title || "No title", [x.artist, x.album].filter(Boolean).join(" · "),
              addButton(`t${x.track}`, { track: x.track }, x.title || "the song")),
          }));
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) throw err;
      body.replaceChildren(el("p", { class: "differs-text" }, err.message));
    }
  };
  const from = ADD_FROM.filter(([key]) => navidrome || key === "smart" || key === "albums");
  if (!from.some(([key]) => key === addFrom)) addFrom = "smart";
  const chips = from.map(([key, label]) => {
    const chip = el("button", { type: "button", class: "dupe-chip", "aria-pressed": String(key === addFrom) },
                    label);
    chip.addEventListener("click", () => {
      addFrom = key;
      chips.forEach((c) => c.setAttribute("aria-pressed", String(c === chip)));
      show().catch(handleError);
    });
    return chip;
  });
  show().catch(handleError);
  return el("section", { class: "section" },
    el("header", {}, el("h2", {}, "Add")),
    el("div", { class: "dupe-chips", role: "group", "aria-label": "Add from" }, chips),
    body);
}

/* While a sync runs, checks back every few seconds: the syncs list shows
 * its progress; when it ends the page is shown again. */
function watchSync(node, list, drives) {
  const poll = async () => {
    if (!node.isConnected) return;
    try {
      const now = await api("GET", "/api/music/dap");
      if (!node.isConnected) return;
      list.replaceChildren(...now.syncs.map((sy) => syncItem(sy, drives)));
      if (now.syncing) setTimeout(poll, POLL_MS);
      else {
        setStatus("The sync finished: see how it went below");
        refresh();
      }
    } catch (err) {
      handleError(err);
    }
  };
  setTimeout(poll, POLL_MS);
}

/* The DAP shown (its UUID); kept while the page is drawn again. */
let dapShown = null;

/* The DAPs to choose from: those nylm knows (named), plugged in or not,
 * and the USB drives plugged in that it does not know yet. */
function dapChoices(dap) {
  const plugged = new Map(dap.drives.map((d) => [d.uuid, d]));
  const known = dap.daps.map((k) => ({ ...k, drive: plugged.get(k.uuid) || null }));
  const fresh = dap.drives.filter((d) => !d.name)
    .map((d) => ({ uuid: d.uuid, name: null, auto: false, capacity: d.size, drive: d }));
  return [...known, ...fresh];
}

/* The chosen DAP: whether it is here, the switch for syncing when it is
 * plugged in, mount and unmount, name, sync. */
function dapHead(c, dap, o, sync) {
  const d = c.drive;
  const here = dap.mounted && dap.mounted.uuid === c.uuid;
  const naming = nameForm(d || { uuid: c.uuid, name: c.name });
  const mount = el("button", { class: "btn go", type: "button",
                               onclick: () => dapAction(mount, "/api/music/dap/mount", { uuid: c.uuid },
                                                        `Mounted ${c.name || driveName(d)}`) }, "Mount");
  const unmount = el("button", { class: "btn", type: "button",
                                 onclick: () => dapAction(unmount, "/api/music/dap/unmount", {},
                                                          "Unmounted: it can be unplugged") }, "Unmount");
  const autoSwitch = c.name ? switchButton({
    label: "Sync when plugged in", on: c.auto, showLabel: true,
    onToggle: async (on) => {
      try {
        await api("POST", "/api/music/dap/auto", { uuid: c.uuid, auto: on });
        setStatus(on ? `${c.name} mounts, syncs and unmounts by itself when it is plugged in`
                     : `${c.name} syncs only from here now`);
        refresh();
        return true;
      } catch (err) {
        handleError(err);
        return false;
      }
    },
  }) : null;
  const where = here ? `Mounted at ${dap.mount}` + (dap.mounted.free != null
                         ? ` · ${showSize(dap.mounted.free)} free of ${showSize(dap.mounted.total)}` : "")
    : d && d.mounted ? `Mounted at ${d.mounted} by something else: unmount it there to use it here`
    : d ? "Plugged in" : "Not plugged in";
  return el("section", { class: "card stack" },
    el("h2", {}, c.name || driveName(d)),
    el("p", { class: "muted" }, [where, d ? driveFacts(d) : c.capacity ? showSize(c.capacity) : null,
                                 c.last_sync ? `last synced ${showTime(c.last_sync)}` : null]
      .filter(Boolean).join(" · ")),
    c.name ? el("div", { class: "auto-line" }, autoSwitch,
                el("span", { class: "muted small" }, c.auto
                  ? "Plugged in, it mounts, syncs this selection and unmounts by itself."
                  : "Off: sync it from here.")) : null,
    c.name ? null : el("p", { class: "warn" }, "Name it to choose what goes on it."),
    el("div", { class: "actions" },
      d && !here && !dap.mounted && !dap.other && !d.mounted ? mount : null,
      here && !dap.syncing ? unmount : null,
      here && c.name ? el("button", { class: "btn go", type: "button", disabled: dap.syncing || Boolean(o.busy),
                                      onclick: () => sync.open() }, "Sync now…") : null,
      el("button", { class: "btn", type: "button", onclick: () => naming.open() },
         c.name ? "Rename…" : "Name…")),
    here && o.busy ? el("p", { class: "muted" }, "The library is busy: sync when it is done.") : null,
    naming, sync);
}

async function dapPage() {
  const [o, dap] = await Promise.all([api("GET", "/api/music"), api("GET", "/api/music/dap")]);
  const choices = dapChoices(dap);
  if (!choices.some((c) => c.uuid === dapShown)) {
    dapShown = (dap.mounted && dap.mounted.uuid) || (choices.find((c) => c.drive) || choices[0] || {}).uuid || null;
  }
  const c = choices.find((x) => x.uuid === dapShown) || null;
  const sel = c && c.name ? await api("GET", `/api/music/dap/items?uuid=${encodeURIComponent(c.uuid)}`) : null;
  const sync = passwordForm("/api/music/dap/sync", {},
    "Copies the selection into the DAP's Music folder: what is missing or changed is copied, " +
    "and what is in Music but not chosen is deleted from it. Nothing outside Music changes, " +
    "and the library is only read.", "Sync", "Sync started");

  const picker = el("div", { class: "dupe-chips", role: "group", "aria-label": "DAPs" },
    choices.map((x) => {
      const chip = el("button", { type: "button", class: "dupe-chip", "aria-pressed": String(x === c) },
        x.name || driveName(x.drive), x.drive ? el("span", { class: "count" }, " · here") : null,
        x.auto ? el("span", { class: "count" }, " · auto") : null);
      chip.addEventListener("click", () => {
        dapShown = x.uuid;
        refresh();
      });
      return chip;
    }));

  const capacity = c && dap.mounted && dap.mounted.uuid === c.uuid ? dap.mounted.total : c && c.capacity;
  return shell("dap", o, dapNav("selection", dap),
    el("section", { class: "section" },
      el("header", {}, el("h2", {}, "DAPs")),
      choices.length ? picker
        : el("p", { class: "empty" }, "Plug the DAP into the server as a USB drive (mass storage) " +
                                     "with a FAT or exFAT file system: nylm lists it here.")),
    dap.other ? el("p", { class: "warn" }, `Something nylm does not know is mounted at ${dap.mount}: ` +
                                           "unmount it to mount a DAP.") : null,
    dap.syncing ? el("p", { class: "warn" }, "A sync is running: unmount the DAP when it is done.") : null,
    c ? dapHead(c, dap, o, sync) : null,
    sel ? el("section", { class: "section" },
      el("header", {}, el("h2", {}, "On it ", el("span", { class: "count" }, sel.items.length))),
      capacityBar(sel, capacity),
      sel.items.length ? el("ul", { class: "rules" }, sel.items.map(ruleItem))
        : el("p", { class: "empty" }, "Nothing yet: add below. A sync with nothing chosen empties " +
                                     "its Music folder.")) : null,
    sel ? addPanel(c.uuid, sel.items, o.navidrome) : null);
}

/* The DAP's two pages: what goes on it, and how its syncs went. */
function dapNav(active, dap) {
  const last = dap.syncs[0];
  return el("nav", { class: "tool-nav", "aria-label": "DAP" },
    el("a", { href: appHref("#/dap"), "aria-current": active === "selection" ? "page" : null },
       "Selection"),
    el("a", { href: appHref("#/dap/syncs"), "aria-current": active === "syncs" ? "page" : null },
       dap.syncing ? "Syncs · running" : last && last.state !== "done" && last.state !== "queued"
         ? `Syncs · ${SYNC_STATE[last.state] || last.state}` : "Syncs"));
}

/* Every DAP's latest syncs; while one runs it checks back. */
async function dapSyncsPage() {
  const [o, dap] = await Promise.all([api("GET", "/api/music"), api("GET", "/api/music/dap")]);
  const syncList = el("ul", { class: "log" }, dap.syncs.map((sy) => syncItem(sy, dap.drives)));
  const syncs = el("section", { class: "section" },
    el("header", {}, el("h2", {}, "Syncs ", el("span", { class: "count" }, dap.syncs.length))),
    el("p", { class: "muted" }, "The latest 10, newest first: what each copied, kept and " +
                                "deleted, and each file that failed, with why."),
    dap.syncs.length ? syncList : el("p", { class: "empty" }, "No syncs yet."));
  if (dap.syncing) watchSync(syncs, syncList, dap.drives);
  return shell("dap", o, dapNav("syncs", dap), syncs);
}

/* ---- automation ------------------------------------------------------------ */

const MB_ALBUMS = 10; /* albums one MusicBrainz run looks up (the service's) */
const MB_GENRES = 3;  /* genres taken from MusicBrainz's votes, at most */

/* How a MusicBrainz lookup or search went: [log state, label]. */
const MB_STATE = {
  queued: ["done", "Proposed"], none: ["warning", "No genres"], unsure: ["warning", "No sure match"],
  not_found: ["warning", "Not on MusicBrainz"], failed: ["failed", "Failed"],
  skipped: ["queued", "Skipped"],
};

/* One MusicBrainz lookup or search: the album, what it found. */
function mbRow(l, found) {
  const [state, label] = MB_STATE[l.state] || ["queued", l.state];
  return logRow(state, label, l.album ?? "No album name",
    [l.albumartist ?? "No album artist", found].filter(Boolean).join(" · "), l.looked, l.note,
    el("a", { class: "btn mini", href: `#/library/album/${l.track}` }, "Open album"));
}

/* What each automated task is, and how to run it now. */
const AUTOMATED = {
  scan: { title: "Library scan", when: "Every night at 03:10",
          about: "Reads new and changed files into the Library; new albums come into the Inbox.",
          run: () => passwordForm("/api/music/scan", {}, "Scans the whole library now.",
                                  "Scan", "The scan is running") },
  "musicbrainz-ids": {
    title: "MusicBrainz album ids", when: "Every night at 03:40",
    about: `Searches MusicBrainz for the next ${MB_ALBUMS} albums without a valid album id, by ` +
           "album and album artist (exactly these names, an Official release first). What it " +
           "finds is proposed in the Inbox, to accept or dismiss; a failed search is tried again.",
    run: () => passwordForm("/api/music/musicbrainz/start", { what: "ids" },
      `Looks up the next ${plural(MB_ALBUMS, "album", "albums")} on musicbrainz.org now.`,
      "Find ids", "The MusicBrainz service is running"),
    list: (mb) => mb.searches, row: (l) => mbRow(l, l.mbid) },
  "musicbrainz-genres": {
    title: "MusicBrainz genres", when: "Every night at 03:55",
    about: `Looks up the next ${MB_ALBUMS} albums without a genre whose tracks share a ` +
           `MusicBrainz album id: the ${MB_GENRES} genres with the most votes, and up to 3 ` +
           "languages of the lyrics (\"spanish\", \"instrumental\"), proposed in the Inbox.",
    run: () => passwordForm("/api/music/musicbrainz/start", { what: "genres" },
      `Looks up the next ${plural(MB_ALBUMS, "album", "albums")} on musicbrainz.org now.`,
      "Look up genres", "The MusicBrainz service is running"),
    list: (mb) => mb.lookups, row: (l) => mbRow(l, l.genres.join("; ")) },
  "navidrome-sync": {
    title: "Navidrome sync", when: "Every night at 04:50", navidrome: true,
    about: "Navidrome scans the music folder, then nylm reads what it has: stars and added " +
           "dates for the Library, and what differs (the Navidrome tab).",
    run: () => passwordForm("/api/music/navidrome/sync", {}, "Navidrome scans now, then nylm " +
                            "reads it.", "Scan in Navidrome", "Navidrome is scanning") },
};

/* How the last run went: [log state, label, line]. */
function lastRun(job) {
  if (jobRunning(job)) return ["running", "Running", `since ${showTime(job.started)}`];
  if (!job.started) return ["queued", "Not run yet", null];
  const when = showTime(job.ended || job.started);
  if (job.result === "success") return ["done", "Done", when];
  return ["failed", "Failed", `${when}: ${job.result}${job.status ? `, exit status ${job.status}` : ""}`];
}

/* One automated task: when it runs, how it went, its failures, Run now. */
function automatedItem(t, mb) {
  const a = AUTOMATED[t.id];
  const [state, label, line] = lastRun(t.job);
  const on = t.timer.enabled === "enabled";
  const start = a.run();
  const runNow = el("button", { class: "btn", type: "button", disabled: jobRunning(t.job),
                                onclick: () => start.open() }, "Run now…");
  const list = a.list && mb ? a.list(mb) : [];
  return el("li", { class: "card stack" },
    el("div", { class: "auto-head" },
      el("strong", {}, a.title),
      el("span", { class: `chip ${TONE[state] || "soft"}` }, label)),
    el("p", { class: "muted small" }, a.about),
    el("dl", { class: "auto-facts" },
      el("div", {}, el("dt", {}, "Next"),
         el("dd", {}, on ? (t.timer.next ? showTime(t.timer.next) : "—") : "Off: not scheduled"),
         on ? el("dd", { class: "muted small" }, a.when) : null),
      el("div", {}, el("dt", {}, "Last run"), el("dd", {}, line || "—")),
      el("div", {}, el("dt", {}, "Last 7 days"),
         el("dd", { class: t.failures ? "differs-text" : "" },
            t.failures ? plural(t.failures, "failure", "failures") : "No failures"))),
    t.failures ? el("p", { class: "note" }, `Latest, ${showTime(t.last_failure)}: ${t.note || "see the log"}`)
               : null,
    el("div", { class: "actions" }, runNow),
    start,
    list.length ? el("div", { class: "actions" },
      el("a", { class: "btn", href: appHref(`#/automation/${t.id}`) },
         `What it looked up (${list.length})`)) : null);
}

/* What a MusicBrainz task looked up lately (the latest 100), on a page of
 * its own: a search and pages. */
async function lookupsPage(id) {
  const a = AUTOMATED[id];
  const [o, mb] = await Promise.all([api("GET", "/api/music"), api("GET", "/api/music/musicbrainz")]);
  return shell("automation", o,
    el("div", { class: "actions" }, el("a", { class: "btn", href: appHref("#/automation") }, "← Automation")),
    el("section", { class: "section" },
      el("header", {}, el("h2", {}, `${a.title}: what it looked up`)),
      el("p", { class: "muted" }, "The latest 100, newest first. A failed one is tried again next time."),
      pagedList({ items: a.list(mb), render: a.row, listClass: "log",
                  text: (l) => `${l.album ?? ""} ${l.albumartist ?? ""} ${l.note}`,
                  placeholder: "Album or album artist", empty: "Nothing looked up yet." })));
}

/* A DAP set to sync when plugged in: when it last was, how it went. */
function automatedDap(d) {
  const ok = d.result && d.result.startsWith("ok");
  return el("li", { class: "card stack" },
    el("div", { class: "auto-head" },
      el("strong", {}, d.name),
      el("span", { class: `chip ${d.last ? (ok ? "ok" : "bad") : "soft"}` },
         d.last ? (ok ? "Done" : "Failed") : "Not plugged in yet")),
    el("p", { class: "muted small" }, "Plugged in, it mounts, syncs and unmounts by itself."),
    d.last ? el("p", {}, `Last plugged in ${showTime(d.last)}`) : null,
    d.last && !ok ? el("p", { class: "note" }, d.result) : null,
    el("div", { class: "actions" }, el("a", { class: "btn", href: appHref("#/dap") }, "Open its DAP page")));
}

async function automationPage() {
  const [o, auto, mb] = await Promise.all([api("GET", "/api/music"), api("GET", "/api/music/automation"),
                                           api("GET", "/api/music/musicbrainz")]);
  const tasks = auto.tasks.filter((t) => o.navidrome || !AUTOMATED[t.id].navidrome);
  const failing = tasks.filter((t) => t.failures || lastRun(t.job)[0] === "failed").length;
  return shell("automation", o,
    el("section", { class: "card stack" },
      el("h2", {}, "Automation"),
      el("p", {}, "What runs by itself, when it runs next, and how it went. Run now starts it " +
                  "with your password; the Jobs panel shows it running."),
      el("p", { class: failing ? "warn" : "good" },
         failing ? `${plural(failing, "task has", "tasks have")} failed lately: see below.`
                 : "Everything ran without failures in the last 7 days.")),
    el("ul", { class: "list cols" }, tasks.map((t) => automatedItem(t, mb))),
    el("section", { class: "section" },
      el("header", {}, el("h2", {}, "DAPs synced when plugged in ",
                          el("span", { class: "count" }, auto.daps.length))),
      auto.daps.length ? el("ul", { class: "list cols" }, auto.daps.map(automatedDap))
        : el("p", { class: "empty" }, "None: turn on Sync when plugged in on the DAP tab.")));
}

/* ---- routing ------------------------------------------------------------- */

/* Old tag-editing paths, now in Library. */
const IN_LIBRARY = ["albums", "album", "changes", "names", "duplicates", "fixes", "files", "info"];

/* ["dap"] -> the DAP, etc. Anything else goes to Upload. */
export function route(parts) {
  const [section, rawId] = parts;
  if (IN_LIBRARY.includes(section)) {
    location.hash = "#/library/" + parts.join("/");
    return null;
  }
  if (section === "upload" && rawId === undefined) return uploadPage();
  if (section === "qobuz" && rawId === undefined) return qobuzPage();
  if (section === "navidrome" && rawId === undefined) return navidromePage();
  if (section === "dap" && rawId === undefined) return dapPage();
  if (section === "dap" && rawId === "syncs") return dapSyncsPage();
  if (section === "automation" && rawId === undefined) return automationPage();
  if (section === "automation" && AUTOMATED[rawId] && AUTOMATED[rawId].list) return lookupsPage(rawId);
  go("#/upload");
  return null;
}
