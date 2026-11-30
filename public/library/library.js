/*
 * Library app, a module of nylm's one page (public/common.js): the music
 * library's tags. Sections, after #/library:
 *   #/inbox        what needs a look: MusicBrainz's suggestions (accept or
 *                  dismiss each), albums with unsaved changes, then
 *                  albums missing a required tag (new ones first), then
 *                  albums without a genre; and the library scan
 *   #/album/ID     the album of track ID: its shared tags, its tracks, its
 *                  pictures, Save to files (this album only), every tag of
 *                  every track under "Every tag"
 *   #/albums       every album in an editable table with filters
 *   #/changes      every unsaved change by album and track: search them,
 *                  discard them, write them all
 *   #/tools        the tools below:
 *   #/names        every artist, album artist, composer and genre with
 *                  its tracks and albums: rename one, remove a genre or
 *                  composer, open its albums
 *   #/duplicates   possible duplicate tracks, albums and names
 *   #/fixes        changes made for a few albums at a time: split genres,
 *                  composers from the album artist, album ids and genres
 *                  from MusicBrainz
 *   #/files        where the move service puts each file, and starting it
 *   #/info         library counts, genres and years charts, the rules,
 *                  the written changes
 *
 * The server never touches the files: it keeps a cache of their tags and a
 * queue of changes. Every edit is queued as soon as it is made; an album's
 * changes go into its files with Save (the password only for a massive
 * save), all of them from Unsaved (with the password). Editing never moves
 * a file: moving is a separate job, in Files. What the pages show is
 * planned: the files' values with the queued changes applied.
 */

/* Every tag the pages show: label, kind of editor, whether required. */
const FIELDS = {
  discnumber: { label: "Disc", kind: "number", required: true },
  tracknumber: { label: "Track", kind: "number", required: true },
  title: { label: "Title", kind: "text", required: true },
  artist: { label: "Artist", kind: "combo", required: true },
  album: { label: "Album", kind: "text", required: true },
  albumartist: { label: "Album artist", kind: "combo", required: true },
  date: { label: "Date", kind: "whole", required: true },
  composer: { label: "Composer", kind: "list", required: true },
  genre: { label: "Genres", kind: "list" },
  compilation: { label: "Compilation", kind: "switch", required: true },
  bpm: { label: "BPM", kind: "whole" },
  isrc: { label: "ISRC", kind: "text" },
  asin: { label: "ASIN", kind: "text" },
  copyright: { label: "Copyright", kind: "text" },
  encodedby: { label: "Encoded by", kind: "text" },
  mood: { label: "Mood", kind: "text" },
  media: { label: "Media", kind: "text" },
  label: { label: "Label", kind: "text" },
  catalognumber: { label: "Catalog no.", kind: "text" },
  barcode: { label: "Barcode", kind: "text" },
  musicbrainz_trackid: { label: "MusicBrainz track", kind: "text" },
  musicbrainz_albumid: { label: "MusicBrainz album", kind: "text" },
};
/* The albums table's columns; also the tags an album's tracks share. */
const ALBUM_COLUMNS = ["album", "albumartist", "date", "composer", "genre", "compilation"];
/* The album page's tag columns (the sort tags and Navidrome id are not shown). */
const TRACK_COLUMNS = Object.keys(FIELDS);
/* Tags each track has its own: the album line leaves them blank. */
const PER_TRACK = ["discnumber", "tracknumber", "title", "bpm", "isrc", "musicbrainz_trackid"];

const MAX_BYTES = 500;
const MAX_VALUES = 64;
const MAX_SUGGESTIONS = 50;
const SUGGEST_ROOM = 200; /* pixels a cell's suggestions need under it */
const GENRE_SLICES = 12;  /* genres in the donut; the rest are "other" */
const YEAR_BAR = 6;       /* pixels per year in the years chart */
const GENRE_RE = /^[a-z0-9&/-]+( [a-z0-9&/-]+)*$/; /* words, one space between */
const WHOLE_RE = /^(?!0+$)\d{1,4}$/; /* a positive whole number, at most 9999 */
const encoder = new TextEncoder();
const COVER_SIDE = 1200;            /* pixels: the longer side of a new cover, at most */
const COVER_BYTES = 700 * 1024;     /* a new cover's JPEG, at most (the server's limit) */
const COVER_FIELD = "picture";      /* the change that sets the cover */
const STRAYS_FIELD = "strays";      /* the change that removes the stray tags */

/* ---- values -------------------------------------------------------------- */

/* "X/Y": two positive whole numbers, X at most Y. */
function numberValid(s) {
  const m = /^(\d{1,4})\/(\d{1,4})$/.exec(s);
  return Boolean(m) && Number(m[1]) >= 1 && Number(m[1]) <= Number(m[2]);
}

/* The X of "X/Y" or "X" (Y is a separate number); null if there is none. */
function firstNumber(s) {
  const m = /^(\d{1,4})(\/\d*)?$/.exec(s || "");
  return m && Number(m[1]) >= 1 ? Number(m[1]) : null;
}

function textProblem(s) {
  if (encoder.encode(s).length > MAX_BYTES) return "is too long (at most 500 bytes)";
  if (/[\u0000-\u001f\u007f]/.test(s)) return "can not contain control characters";
  return null;
}

/* What is wrong with a new value (a string, or a list for genre and
 * composer), or null. The server checks the same rules. */
function problem(field, v) {
  const spec = FIELDS[field];
  if (spec.kind === "list") {
    if (!v.length) return spec.required ? "needs at least one value" : null;
    if (v.length > MAX_VALUES) return "has too many values (at most 64)";
    for (const x of v) {
      if (x === "") return "can not have an empty value";
      const p = textProblem(x);
      if (p) return p;
      if (field === "genre" && !GENRE_RE.test(x)) return `"${x}": only lowercase a-z, 0-9, -, & and /, one space between words`;
    }
    return null;
  }
  if (v === "") return spec.required ? "is required" : null;
  const p = textProblem(v);
  if (p) return p;
  if (spec.kind === "whole" && !WHOLE_RE.test(v)) {
    return field === "date" ? "must be a year: a positive whole number" : "must be a positive whole number";
  }
  if (spec.kind === "number" && !numberValid(v)) return "must be like 3/12 (the first at most the second)";
  if (field === "compilation" && v !== "0" && v !== "1") return "must be 0 or 1";
  return null;
}

/* A value for people. */
function showValue(field, v) {
  if (v == null || (Array.isArray(v) && !v.length)) return "—";
  if (field === "compilation") return v === "1" ? "yes" : "no";
  return Array.isArray(v) ? v.join("; ") : v;
}

/* A value as the changes table stores it (genre and composer as JSON). */
function fromStored(field, s) {
  if (s == null) return null;
  if (FIELDS[field] && FIELDS[field].kind === "list") {
    try {
      return JSON.parse(s);
    } catch (err) {
      return s;
    }
  }
  return s;
}

function sameValue(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/* A tag's name, "Cover" for a new cover, "Stray tags" for their removal. */
function fieldLabel(field) {
  if (field === COVER_FIELD) return "Cover";
  if (field === STRAYS_FIELD) return "Stray tags";
  return FIELDS[field] ? FIELDS[field].label : field;
}

/* ---- pictures ------------------------------------------------------------- */

function artUrl(hash, size) {
  return `/api/music/art?hash=${encodeURIComponent(hash)}&size=${size}`;
}

/* A stored picture's thumbnail; if it can not be shown (no longer stored),
 * it is swapped for a muted note. */
function thumbImage(hash, alt, className) {
  const img = el("img", { src: artUrl(hash, "thumb"), alt, class: className, loading: "lazy",
                          decoding: "async" });
  img.addEventListener("error", () => {
    img.replaceWith(el("span", { class: `${className} no-art`, title: "Not stored any more" },
                       "gone"));
  });
  return img;
}

/* A list of pictures as small thumbnails, or "none". */
function thumbList(hashes, alt) {
  if (!hashes || !hashes.length) return el("span", { class: "muted" }, "none");
  return el("span", { class: "thumbs" }, hashes.map((h) => thumbImage(h, alt, "thumb small")));
}

/* "600 × 600 · JPEG · 2.4 KB" */
function pictureFacts(p) {
  const type = p.mime ? p.mime.replace("image/", "").toUpperCase() : "unknown type";
  const size = p.width ? `${p.width} × ${p.height} · ` : "";
  return `${size}${type} · ${showSize(p.size)}`;
}

/*
 * A new cover from a picture file: scaled to at most COVER_SIDE pixels and
 * made a JPEG of at most COVER_BYTES (scaledJpeg()). Resolves to
 * {canvas, blob}.
 */
async function makeCover(file) {
  const bitmap = await loadBitmap(file);
  try {
    const made = await scaledJpeg(bitmap, COVER_SIDE, COVER_BYTES);
    made.canvas.classList.add("cover-preview");
    return made;
  } finally {
    bitmap.close();
  }
}

/* A path relative to the music folder. */
let musicRoot = "";
function relative(path) {
  if (path == null) return "(no longer in the library)";
  return musicRoot && path.startsWith(musicRoot + "/") ? path.slice(musicRoot.length + 1) : path;
}

/* ---- shell --------------------------------------------------------------- */


function changesLabel(pending) {
  return pending ? `Unsaved (${pending})` : "Unsaved";
}

/* The tools, each its own section; their pages show the Tools tab. */
const TOOLS = [
  ["names", "Names", "Every artist, composer and genre: rename one, remove one, open its albums."],
  ["duplicates", "Duplicates", "Tracks, albums and names that may be the same."],
  ["fixes", "Fixes", "Changes for many albums at once, and MusicBrainz."],
  ["files", "Files", "Where each file goes, and moving them: a job of its own."],
  ["info", "Info", "Counts, charts, the rules, and what was written."],
];

function shell(active, overview, ...content) {
  musicRoot = overview.root || "";
  const tool = TOOLS.some(([key]) => key === active);
  const tabs = [["inbox", "Inbox"], ["albums", "Albums"],
                ["changes", changesLabel(overview.pending)], ["tools", "Tools"]];
  return appPage("Library", tabs, tool ? "tools" : active,
    tool ? el("nav", { class: "tool-nav", "aria-label": "Tools" },
             TOOLS.map(([key, label]) => el("a", { href: appHref(`#/${key}`),
                                                   "aria-current": key === active ? "page" : null },
                                            label)))
         : null,
    ...content);
}

/* Tools: each one and what it is for. */
async function toolsPage() {
  const o = await api("GET", "/api/music");
  return shell("tools", o,
    el("ul", { class: "tools" },
      TOOLS.map(([key, label, about]) => el("li", {},
        el("a", { class: "tool", href: appHref(`#/${key}`) },
          el("strong", {}, label), el("span", { class: "muted" }, about))))));
}

/* Updates the Unsaved tab's count after a change was queued. */
async function updatePendingCount() {
  const o = await api("GET", "/api/music");
  const tab = app.querySelector('nav.tabs a[data-tab="changes"]');
  if (tab) {
    tab.textContent = changesLabel(o.pending);
  }
}

/* Queues changes (one batch); the suggestions are fetched again after. */
async function queue(body) {
  const result = await api("POST", "/api/music/queue", body);
  valueCache.clear();
  updatePendingCount().catch(handleError);
  if (result.dropped && !result.queued) setStatus("Back to the files' value");
  else if (result.queued) setStatus(`Queued: ${plural(result.queued, "change", "changes")}`);
  return result;
}

/* ---- services ------------------------------------------------------------ */

function busyText(o) {
  const nd = o.navidrome_scan;
  if (o.busy && nd && nd.state === "running") {
    return `Waiting for Navidrome's scan ${NAVIDROME_REASON[nd.reason] || ""}…`;
  }
  if (o.busy === "scan") {
    const r = o.running;
    return r ? `Scanning ${r.path ? relative(r.path) : "the library"}… ` +
               `${plural(r.files, "file", "files")} so far.`
             : "Scanning…";
  }
  if (o.busy === "write") return "Writing changes to the files…";
  if (o.busy === "move") return "Moving files…";
  if (o.busy === "qobuz") return "Saving downloaded files…";
  return o.busy ? "Starting…" : "";
}

/*
 * While a service runs, checks back every few seconds: text shows the
 * progress; when it ends the page is shown again. Stops when node is no
 * longer on the page.
 */
function watchBusy(o, node, text) {
  if (!o.busy) return;
  const poll = async () => {
    if (!node.isConnected) return;
    try {
      const now = await api("GET", "/api/music");
      if (!node.isConnected) return;
      if (now.busy) {
        text.textContent = busyText(now);
        setTimeout(poll, POLL_MS);
      } else {
        setStatus(o.busy === "write" ? "Writing finished: see the results in Info"
                  : o.busy === "move" ? "Moving finished: see the results below"
                  : "Scan finished");
        refresh();
      }
    } catch (err) {
      handleError(err);
    }
  };
  setTimeout(poll, POLL_MS);
}

const SCAN_STATE = {
  done: "done",
  incomplete: "incomplete: something could not be read, so nothing was removed (see the server log)",
  failed: "failed (see the server log)",
  running: "did not finish",
};

function scanSummary(s) {
  if (!s) return "Never scanned.";
  return `Last scan ${showTime(s.finished || s.started)}, ${SCAN_STATE[s.state] || s.state}: ` +
         `${plural(s.files, "music file", "music files")}, ${s.parsed} read, ` +
         `${s.removed} removed${s.failed ? `, ${s.failed} could not be read` : ""}.`;
}

function othersText(s) {
  if (!s || !s.others || !s.others.length) return "No other files.";
  return "Other files: " + s.others.map((x) => `${x.ext} ${x.count}`).join(", ") + ".";
}

/* The folder, the last scan and the scan button. */
function scanCard(o) {
  const text = el("p", {}, o.busy ? busyText(o) : scanSummary(o.scan));
  const scan = passwordForm("/api/music/scan", {},
    "The scan reads new and changed files into nylm. It changes no file.",
    "Start scan", "Scan started");
  const card = el("section", { class: "card stack" },
    el("h2", {}, "Library"),
    el("p", { class: "path muted" }, o.root),
    o.available ? null
                : el("p", { class: "warn" },
                     "The music folder is not available (is the drive mounted?). The albums " +
                     "below are from the last scan; nothing can be scanned or written now."),
    text,
    o.busy ? null : el("p", { class: "muted" }, othersText(o.scan)),
    o.busy || !o.available ? null
      : el("div", { class: "actions" },
          el("button", { class: "btn", type: "button", onclick: () => scan.open() },
             "Scan again…")),
    scan);
  watchBusy(o, card, text);
  return card;
}

/* ---- editors ------------------------------------------------------------- */

/* The values in use for a field, fetched once until something is queued. */
const valueCache = new Map();
function knownValues(field) {
  if (!valueCache.has(field)) {
    valueCache.set(field, api("GET", `/api/music/values?field=${field}`).catch((err) => {
      valueCache.delete(field);
      throw err;
    }));
  }
  return valueCache.get(field);
}

/*
 * A popup in the middle of the screen over a dimmed page, so its buttons
 * are never cut off. It closes on Escape or a press outside. onClose(refocus)
 * is called once. Returns {pop, close}.
 */
function modalPopup(label, onClose) {
  const pop = el("div", { class: "popover floating modal", role: "dialog", "aria-modal": "true",
                          "aria-label": label });
  const backdrop = el("div", { class: "modal-backdrop" }, pop);
  const owner = { contains: (n) => pop.contains(n) };
  let closed = false;
  const close = (refocus) => {
    if (closed) return;
    closed = true;
    backdrop.remove();
    popoverClosed(owner);
    onClose(refocus);
  };
  document.body.append(backdrop);
  popoverOpened(owner, pop, close);
  return { pop, close };
}

/*
 * Suggestions for input from the library's values of field (combobox):
 * the values holding what is typed. onPick(value) when one is chosen with
 * Enter or a press (Enter without a choice picks what is typed); exclude()
 * lists values not to suggest. Returns the list; list.refresh() draws it
 * again.
 */
function suggest(input, field, onPick, exclude) {
  const listId = uniqueId("suggest");
  const list = el("ul", { class: "listbox suggestions", role: "listbox", id: listId,
                          "aria-label": "Suggestions" });
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");
  input.setAttribute("aria-controls", listId);
  let known = [];
  let shown = [];
  let active = -1;

  function render() {
    const q = input.value.toLowerCase();
    const skip = exclude ? exclude() : [];
    shown = known.filter((v) => !skip.includes(v) && (!q || v.toLowerCase().includes(q)))
                 .slice(0, MAX_SUGGESTIONS);
    active = Math.min(active, shown.length - 1);
    list.replaceChildren(...shown.map((v, i) => el("li", {
      role: "option", id: `${listId}-${i}`, class: i === active ? "option active" : "option",
      "aria-selected": String(i === active),
      onpointerdown: (e) => e.preventDefault(), /* keep the focus in the input */
      onclick: () => onPick(v),
    }, v)));
    input.setAttribute("aria-expanded", String(shown.length > 0 && list.isConnected));
    if (active >= 0) input.setAttribute("aria-activedescendant", `${listId}-${active}`);
    else input.removeAttribute("aria-activedescendant");
  }
  input.addEventListener("input", () => { active = -1; render(); });
  input.addEventListener("keydown", (e) => {
    if (!list.isConnected) return; /* a cell's list that is closed */
    if (e.key === "ArrowDown" && shown.length) active = Math.min(active + 1, shown.length - 1);
    else if (e.key === "ArrowUp" && shown.length) active = Math.max(active - 1, -1);
    else if (e.key === "Enter") onPick(active >= 0 ? shown[active] : input.value);
    else return;
    e.preventDefault();
    render();
  });
  list.refresh = () => { active = -1; render(); };
  knownValues(field).then((values) => {
    known = values;
    render();
  }).catch(handleError);
  return list;
}

/* A text input with suggestions under it, inside a popup. Returns {input, list}. */
function suggestInput(field, label, onPick, exclude) {
  const input = el("input", { placeholder: "Type or choose…", "aria-label": label });
  return { input, list: suggest(input, field, onPick, exclude) };
}

/*
 * Suggestions for a table cell's input (artist, album artist): from the
 * first key typed, the matching values in a list under the input (fixed,
 * so a scrolling table does not cut it off), or over it when there is
 * more room there. pick(value) when one is chosen.
 */
function cellSuggestions(input, field, pick) {
  let list = null;
  const owner = { contains: (n) => input.contains(n) || (list !== null && list.contains(n)) };
  const close = () => {
    if (list === null || !list.isConnected) return;
    list.remove();
    input.setAttribute("aria-expanded", "false");
    popoverClosed(owner);
  };
  input.addEventListener("input", () => {
    if (list === null) {
      list = suggest(input, field, (v) => {
        close();
        pick(v);
      });
      list.classList.add("floating", "cell-suggestions");
    }
    if (!list.isConnected) {
      document.body.append(list);
      popoverOpened(owner, list, close);
    }
    list.refresh();
    /* Positioned with the CSS object model: not an inline style attribute. */
    const r = input.getBoundingClientRect();
    const below = window.innerHeight - r.bottom;
    list.style.top = list.style.bottom = "";
    if (below < SUGGEST_ROOM && r.top > below) {
      list.style.bottom = `${Math.round(window.innerHeight - r.top + 4)}px`;
    } else {
      list.style.top = `${Math.round(r.bottom + 4)}px`;
    }
    list.style.minWidth = `${Math.round(r.width)}px`;
    list.style.left = `${Math.round(Math.max(8, Math.min(r.left,
                                                         window.innerWidth - 8 - list.offsetWidth)))}px`;
  });
  input.addEventListener("blur", close);
}

/* Save and Cancel for a popup. */
function popupActions(save, close) {
  return el("div", { class: "actions" },
    el("button", { class: "btn go", type: "button", onclick: save }, "Save"),
    el("button", { class: "btn", type: "button", onclick: () => close(true) }, "Cancel"));
}

/*
 * An ordered list of values (genres, composers): reorder, remove, add from
 * the library's values or typed in. onSave(list) resolves true when queued.
 */
function listEditor({ field, values, mixed, onSave, onDone }) {
  const spec = FIELDS[field];
  let chosen = [...values];
  let touched = false;
  const { pop, close } = modalPopup(spec.label, onDone);
  const items = el("ol", { class: "ordered", "aria-label": `${spec.label} in order` });
  const error = el("p", { class: "form-error", role: "alert" });

  function move(i, by) {
    const [v] = chosen.splice(i, 1);
    chosen.splice(i + by, 0, v);
    touched = true;
    render();
  }
  function render() {
    items.replaceChildren(...chosen.map((v, i) => el("li", {},
      el("span", { class: "value" }, v),
      el("button", { type: "button", class: "btn mini", "aria-label": `Move ${v} up`,
                     disabled: i === 0, onclick: () => move(i, -1) }, "↑"),
      el("button", { type: "button", class: "btn mini", "aria-label": `Move ${v} down`,
                     disabled: i === chosen.length - 1, onclick: () => move(i, 1) }, "↓"),
      el("button", { type: "button", class: "btn mini danger", "aria-label": `Remove ${v}`,
                     onclick: () => { chosen.splice(i, 1); touched = true; render(); } }, "×"))));
    if (!chosen.length) {
      items.append(el("li", { class: "muted" }, mixed && !touched ? "Differs between tracks" : "None"));
    }
    list.refresh();
  }
  const add = (v) => {
    const why = v === "" ? "Type a value first." : problem(field, [...chosen, v]);
    if (why) {
      error.textContent = v === "" ? why : `${spec.label} ${why}.`;
      return;
    }
    error.textContent = "";
    if (!chosen.includes(v)) chosen.push(v);
    touched = true;
    input.value = "";
    render();
    input.focus();
  };
  const { input, list } = suggestInput(field, `Add ${spec.label.toLowerCase()}`, add,
                                       () => chosen);
  /* Adds the values copied from another album that are not in the list. */
  const copied = copiedValues(field);
  const addCopied = copied.length
    ? el("button", { class: "btn mini", type: "button", onclick: () => {
        const more = copied.filter((v) => !chosen.includes(v));
        const why = problem(field, [...chosen, ...more]);
        if (why) {
          error.textContent = `${spec.label} ${why}.`;
          return;
        }
        chosen.push(...more);
        touched = true;
        render();
      } }, `Add copied: ${copied.join("; ")}`)
    : null;
  const save = async () => {
    if (!touched) {
      close(true);
      return;
    }
    const why = problem(field, chosen);
    if (why) {
      error.textContent = `${spec.label} ${why}.`;
      return;
    }
    if (await onSave(chosen)) close(true);
  };
  pop.append(...[el("strong", {}, spec.label), items, input, list, addCopied,
    field === "genre" ? el("p", { class: "hint" }, "Lowercase a-z, 0-9, -, & and /; one space between words. None is allowed.") : null,
    mixed ? el("p", { class: "hint" }, "The tracks differ: the list saved here goes on every track.") : null,
    error, popupActions(save, close)].filter(Boolean));
  render();
  input.focus();
}

/* Disc or track number X/Y: X first, Y worked out but changeable.
 * onSave(x, y) resolves true when queued. */
function numberEditor({ field, x, y, onSave, onDone }) {
  const spec = FIELDS[field];
  const { pop, close } = modalPopup(spec.label, onDone);
  const number = (value, label) => el("input", { type: "number", min: "1", max: "9999", step: "1",
                                                 inputmode: "numeric", value, "aria-label": label });
  const xs = number(x ?? "", spec.label);
  const ys = number(y, `${spec.label}s in all`);
  const error = el("p", { class: "form-error", role: "alert" });
  const save = async () => {
    const a = xs.value.trim();
    const b = ys.value.trim();
    if (!WHOLE_RE.test(a) || !WHOLE_RE.test(b)) {
      error.textContent = "Both must be whole numbers from 1 to 9999.";
      return;
    }
    if (Number(a) > Number(b)) {
      error.textContent = `${spec.label} ${a} of ${b}: the first can not be the larger.`;
      return;
    }
    if (await onSave(Number(a), Number(b))) close(true);
  };
  for (const input of [xs, ys]) {
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        save();
      }
    });
  }
  pop.append(el("strong", {}, spec.label),
    el("div", { class: "number-pair" }, xs, el("span", {}, "/"), ys),
    el("p", { class: "hint" },
       field === "discnumber" ? "Every track of the album gets the same number of discs; a " +
                                "track without a disc number gets disc 1."
                              : "Every track on this disc gets the same total; tracks without a " +
                                "number get the free ones."),
    error, popupActions(save, close));
  xs.focus();
  xs.select();
}

/* A switch (on / off). onToggle(on) resolves true when done. */
function switchButton({ label, on, mixed, disabled, showLabel, onToggle }) {
  const button = el("button", {
    type: "button", class: "switch", role: "switch", disabled,
    "aria-checked": mixed ? "mixed" : String(Boolean(on)),
    "aria-label": showLabel ? null : label,
  }, el("span", { class: "track", "aria-hidden": "true" }, el("span", { class: "knob" })),
     showLabel ? el("span", {}, label) : null);
  button.addEventListener("click", async () => {
    const next = button.getAttribute("aria-checked") !== "true";
    button.disabled = true;
    try {
      if (await onToggle(next)) button.setAttribute("aria-checked", String(next));
    } finally {
      button.disabled = Boolean(disabled);
    }
  });
  return button;
}

/* Runs save(value); shows its error and resolves false if it fails. */
async function attempt(label, save, value) {
  try {
    await save(value);
    return true;
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401 && handleError(err))) {
      setStatus(`${label}: ${err.message}`, true);
    }
    return false;
  }
}

/*
 * A table cell that edits one tag. value: the planned value (string, list
 * or null); mixed: tracks differ; marks: extra classes ("edited", ...);
 * key: to find the control again after the row is drawn anew; save(value)
 * queues it; number: {x, y, save(x, y)} for disc and track numbers.
 */
function editCell({ field, value, mixed, marks, key, disabled, save, number, summary }) {
  const spec = FIELDS[field];
  const td = el("td", { class: [`col-${field}`, ...(marks || [])].join(" ") });
  const label = spec.label;
  const run = (v) => attempt(label, save, v);
  const shown = mixed ? "mixed" : summary ? summary(value) : showValue(field, value);

  if (spec.kind === "text" || spec.kind === "whole" || spec.kind === "combo") {
    const whole = spec.kind === "whole";
    const input = el("input", {
      class: "cell-input", "data-key": key, disabled, value: mixed ? "" : value ?? "",
      placeholder: mixed ? "mixed" : value == null ? "missing" : "", "aria-label": label,
      /* Text, not type="number": that shows a value that is not a number
       * (a date like 2023-10-27) as empty. */
      ...(whole ? { inputmode: "numeric" } : {}),
    });
    const initial = input.value;
    let saving = false;
    const commit = async (v) => {
      if (saving || v === initial) return;
      if (mixed && v === "") return; /* nothing typed for differing tracks: keep each */
      const why = problem(field, v);
      if (why) {
        setStatus(`${label} ${why}.`, true);
        input.value = initial;
        return;
      }
      saving = true;
      input.disabled = true;
      if (!(await run(v))) {
        input.value = initial;
        input.disabled = false;
        saving = false;
      }
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        input.value = initial;
        input.blur();
      }
    });
    input.addEventListener("change", () => commit(input.value));
    if (spec.kind === "combo") {
      cellSuggestions(input, field, (v) => {
        input.value = v;
        commit(v);
      });
    }
    td.append(input);
    return td;
  }
  if (spec.kind === "switch") {
    td.append(switchButton({ label, on: value === "1", mixed, disabled,
                             onToggle: (on) => run(on ? "1" : "0") }));
    td.firstChild.setAttribute("data-key", key);
    return td;
  }
  const absent = value == null || (Array.isArray(value) && !value.length);
  const button = el("button", {
    type: "button", class: absent || mixed ? "cell empty" : "cell", "data-key": key,
    disabled, "aria-label": `${label}: ${absent && !mixed ? "missing" : shown}`,
  }, absent && !mixed ? "missing" : shown);
  let open = false;
  button.addEventListener("click", () => {
    if (open) return;
    open = true;
    const onDone = (refocus) => {
      open = false;
      if (refocus && button.isConnected) button.focus();
    };
    if (spec.kind === "list") {
      listEditor({ field, values: mixed ? [] : value || [], mixed, onSave: run, onDone });
    } else {
      numberEditor({ field, x: number.x, y: number.y,
                     onSave: (x, y) => attempt(label, () => number.save(x, y)), onDone });
    }
  });
  td.append(button);
  return td;
}

/* Focuses the control with this key again after its row was drawn anew,
 * unless the focus has moved on to something else meanwhile. */
function refocus(container, key) {
  const now = document.activeElement;
  if (now && now !== document.body && !container.contains(now)) return;
  const c = container.querySelector(`[data-key="${CSS.escape(key)}"]`);
  if (c) c.focus();
}

/* ---- albums -------------------------------------------------------------- */

/* The albums table's filters; kept while the page is drawn again. */
const filters = { q: "", album: "", albumartist: "", date: "", composer: "", genre: "",
                  invalid: false, missing: false, artists: false, noArt: false,
                  mixedArt: false, mixedGenres: false, invalidGenres: false,
                  none: { album: false, albumartist: false, date: false, composer: false,
                          genre: false } };
/* The fields with a text filter and a "no value" switch. */
const FILTER_FIELDS = ["album", "albumartist", "date", "composer", "genre"];

/* Composers in the albums table: the first, and how many more. */
function composerSummary(v) {
  if (!v || !v.length) return "—";
  return v.length > 1 ? `${v[0]} +${v.length - 1}` : v[0];
}

function albumText(a, f) {
  return showValue(f, a[f]).toLowerCase();
}

function albumMatches(a) {
  const q = filters.q.trim().toLowerCase();
  if (q && !ALBUM_COLUMNS.some((f) => albumText(a, f).includes(q))) return false;
  for (const f of FILTER_FIELDS) {
    const v = filters[f].trim().toLowerCase();
    if (v && !albumText(a, f).includes(v)) return false;
    if (filters.none[f] && !a.empty.includes(f)) return false;
  }
  return !(filters.invalid && !a.invalid.length) && !(filters.missing && !a.missing.length) &&
         !(filters.artists && !a.several_artists) && !(filters.noArt && !a.no_art) &&
         !(filters.mixedArt && !a.mixed_art) &&
         !(filters.mixedGenres && !a.mixed.includes("genre")) &&
         !(filters.invalidGenres && !a.invalid.includes("genre"));
}

/* One album as a table row, editable unless readOnly. */
function albumRow(a, readOnly) {
  const tr = el("tr", { class: a.changed.length ? "pending" : "" });
  const save = (f) => async (value) => {
    await queue({ album: a.track, set: { [f]: value } });
    const [row] = await api("GET", `/api/music/albums?track=${a.track}`);
    Object.assign(a, row);
    const next = albumRow(a, readOnly);
    tr.replaceWith(next);
    refocus(next, `${a.track}:${f}`);
  };
  const coverMarks = [a.changed.includes(COVER_FIELD) ? "edited" : "",
                      a.mixed_art ? "differs" : ""].filter(Boolean);
  tr.append(
    el("td", { class: ["col-cover", ...coverMarks].join(" ") },
      a.cover ? thumbImage(a.cover, "", "thumb")
              : el("span", { class: "thumb no-art", title: "No picture" }, "none")),
    ...ALBUM_COLUMNS.map((f) => editCell({
      field: f,
      value: a[f],
      mixed: a.mixed.includes(f),
      marks: [a.changed.includes(f) ? "edited" : "",
              a.missing.includes(f) || a.invalid.includes(f) ? "bad" : ""].filter(Boolean),
      key: `${a.track}:${f}`,
      disabled: readOnly,
      save: save(f),
      summary: f === "composer" ? composerSummary : null,
    })),
    el("td", { class: "col-tracks" },
      navButton(String(a.tracks), `#/album/${a.track}`, "count-btn")));
  tr.lastChild.firstChild.setAttribute("aria-label", `${plural(a.tracks, "track", "tracks")}: open the album`);
  return tr;
}

function filterBar(show) {
  const text = (key, label) => {
    const input = el("input", { type: "search", value: filters[key], "aria-label": label,
                                placeholder: label });
    input.addEventListener("input", () => {
      filters[key] = input.value;
      show();
    });
    return input;
  };
  const toggle = (set, key, label) => switchButton({ label, on: set[key], showLabel: true,
                                                     onToggle: (on) => {
                                                       set[key] = on;
                                                       show();
                                                       return true;
                                                     } });
  const LABELS = { album: "Album", albumartist: "Album artist", date: "Date",
                   composer: "Composer", genre: "Genre" };
  return el("div", { class: "filters stack" },
    text("q", "Search every column"),
    el("div", { class: "filter-fields" },
      FILTER_FIELDS.map((f) => el("div", { class: "filter-field" },
        text(f, LABELS[f]),
        toggle(filters.none, f, `No ${LABELS[f].toLowerCase()}`)))),
    el("div", { class: "filter-switches" },
      toggle(filters, "invalid", "Invalid tags"),
      toggle(filters, "missing", "Missing tags"),
      toggle(filters, "invalidGenres", "Invalid genres"),
      toggle(filters, "mixedGenres", "Genres differ between tracks"),
      toggle(filters, "artists", "Several artists, not a compilation"),
      toggle(filters, "noArt", "Tracks without art"),
      toggle(filters, "mixedArt", "Art differs between tracks")));
}

function legend() {
  return el("p", { class: "legend hint" },
    el("span", { class: "mark edited" }, "Changed, not written yet"),
    el("span", { class: "mark differs" }, "Differs from the album"),
    el("span", { class: "mark bad" }, "Missing or invalid"),
    " Changes are kept as you edit; save them from the album or Unsaved.");
}

async function albumsPage() {
  const o = await api("GET", "/api/music");
  if (!o.configured) return notSetUp();
  backTo = "albums";
  const albums = await api("GET", "/api/music/albums");
  const readOnly = Boolean(o.busy);
  const body = el("tbody");
  const count = el("span", { class: "count" });
  const more = el("button", { class: "btn", type: "button" }, "Show more");
  let limit = LIST_STEP;
  const show = () => {
    const shown = albums.filter(albumMatches);
    count.textContent = shown.length === albums.length ? albums.length
                                                       : `${shown.length} of ${albums.length}`;
    body.replaceChildren(...shown.slice(0, limit).map((a) => albumRow(a, readOnly)));
    more.hidden = shown.length <= limit;
  };
  more.addEventListener("click", () => {
    limit += LIST_STEP;
    show();
  });
  const table = el("div", { class: "grid-wrap" },
    el("table", { class: "grid" },
      el("thead", {}, el("tr", {},
        el("th", { scope: "col", class: "col-cover" }, "Cover"),
        ...ALBUM_COLUMNS.map((f) => el("th", { scope: "col", class: `col-${f}` }, FIELDS[f].label)),
        el("th", { scope: "col" }, "Tracks"))),
      body));
  const filterNode = filterBar(() => {
    limit = LIST_STEP;
    show();
  });
  show();
  return shell("albums", o,
    el("section", { class: "section" },
      el("header", {}, el("h2", {}, "Albums ", count)),
      albums.length
        ? [filterNode,
           readOnly ? el("p", { class: "warn" }, "A scan or write is running: editing is " +
                                                 "possible again when it is done.") : null,
           legend(), table, el("div", { class: "actions" }, more)]
        : el("p", { class: "empty" }, "No albums yet. Scan the library.")));
}

/* ---- inbox --------------------------------------------------------------- */

/* Tags an album's tracks may differ in without anything being wrong. */
const MAY_DIFFER = ["composer", "genre"];
/* An album is new for this long after its newest track was first seen. */
const NEW_SECONDS = 14 * 86400;
/* The albums the inbox showed, in its order: for Next on the album page. */
let inboxOrder = [];
/* The list the album page goes back to: "inbox" or "albums". */
let backTo = "inbox";

function fieldNames(fields) {
  return fields.map((f) => fieldLabel(f).toLowerCase()).join(", ");
}

/*
 * What is wrong with an album (a row of /api/music/albums), worst first:
 * [{tone, text}]. tone "bad" breaks the minimum (a required tag missing
 * or invalid, a shared tag differing, no cover or differing covers,
 * several artists without being a compilation); "soft" is encouraged
 * only (a genre).
 */
function albumIssues(a) {
  const out = [];
  if (a.missing.length) out.push({ tone: "bad", text: `No ${fieldNames(a.missing)}` });
  if (a.invalid.length) out.push({ tone: "bad", text: `Invalid ${fieldNames(a.invalid)}` });
  const differ = a.mixed.filter((f) => ALBUM_COLUMNS.includes(f) && !MAY_DIFFER.includes(f));
  if (differ.length) out.push({ tone: "bad", text: `${fieldNames(differ)} differ` });
  if (a.no_art) out.push({ tone: "bad", text: a.cover ? "A track has no cover" : "No cover" });
  if (a.mixed_art) out.push({ tone: "bad", text: "Covers differ" });
  if (a.several_artists) out.push({ tone: "bad", text: "Several artists, not a compilation" });
  if (a.empty.includes("genre") && !a.invalid.includes("genre")) {
    out.push({ tone: "soft", text: a.mixed.includes("genre") ? "A track has no genre" : "No genre" });
  }
  return out;
}

function issueChips(list) {
  return el("ul", { class: "chips" },
    list.map((i) => el("li", { class: `chip ${i.tone}` }, i.text)));
}

/* The first time any album was seen: the library's first scan. Albums seen
 * then are not new, however recent it was. */
let firstSeen = 0;
function isNew(a) {
  return a.added > firstSeen && Date.now() / 1000 - a.added < NEW_SECONDS;
}

/* One album in the inbox: its cover, names, what is wrong; it opens the album. */
function inboxItem(a, issues) {
  return el("li", {},
    el("a", { class: "inbox-item", href: appHref(`#/album/${a.track}`) },
      a.cover ? thumbImage(a.cover, "", "thumb")
              : el("span", { class: "thumb no-art", "aria-hidden": "true" }, "no cover"),
      el("span", { class: "inbox-text" },
        el("strong", {}, a.album ?? "No album name"),
        el("span", { class: "muted" },
           `${a.albumartist ?? "No album artist"}${a.date ? ` · ${a.date}` : ""} · ` +
           plural(a.tracks, "track", "tracks")),
        issueChips([...(a.changed.length ? [{ tone: "edit", text: "Not saved" }] : []),
                    ...(isNew(a) ? [{ tone: "new", text: "New" }] : []), ...issues]))));
}

/* ---- proposals -------------------------------------------------------------- */

/* What a proposal sets, for people: the genres, or the release id with a
 * button that opens the release on MusicBrainz (to check it). */
function proposalValue(p) {
  if (p.field === "genre") {
    const v = fromStored("genre", p.value);
    return el("p", { class: "proposal-value" }, Array.isArray(v) ? v.join("; ") : String(v));
  }
  return el("p", { class: "proposal-value" }, el("span", { class: "mbid" }, p.value), " ",
    el("a", { class: "btn mini", target: "_blank", rel: "noopener",
              href: `https://musicbrainz.org/release/${encodeURIComponent(p.value)}` },
       "Check it on MusicBrainz"));
}

/* Accepts (queues) or dismisses proposal p; buttons are off meanwhile. */
async function decide(p, accept, buttons) {
  buttons.forEach((b) => { b.disabled = true; });
  try {
    const r = await api("POST", "/api/music/proposals/decide",
                        { track: p.track, field: p.field, accept });
    setStatus(!accept ? "Dismissed"
              : r.queued ? `Accepted for ${plural(r.queued, "track", "tracks")}: not saved yet`
                         : "Accepted: the tracks no longer need it");
    valueCache.clear();
    refresh();
  } catch (err) {
    handleError(err);
    buttons.forEach((b) => { b.disabled = false; });
  }
}

/*
 * One proposal: who suggests what, for how many tracks, Accept and
 * Dismiss. In the inbox (album: the album's row, or null) also the album
 * and a button to it.
 */
function proposalItem(p, inInbox, album) {
  const accept = el("button", { class: "btn go", type: "button" }, "Accept");
  const dismiss = el("button", { class: "btn", type: "button" }, "Dismiss");
  accept.addEventListener("click", () => decide(p, true, [accept, dismiss]));
  dismiss.addEventListener("click", () => decide(p, false, [accept, dismiss]));
  const what = p.field === "genre" ? "Genres" : "Album id";
  return el("li", { class: "proposal" },
    inInbox ? (album && album.cover ? thumbImage(album.cover, "", "thumb")
                                    : el("span", { class: "thumb no-art", "aria-hidden": "true" },
                                         "no cover"))
            : null,
    el("div", { class: "proposal-text" },
      inInbox ? el("strong", {}, p.album ?? "No album name") : null,
      inInbox ? el("span", { class: "muted" }, p.albumartist ?? "No album artist") : null,
      el("p", {}, el("span", { class: "chip suggest" }, "MusicBrainz suggests"),
         ` ${what} for ${plural(p.tracks, "track", "tracks")}`),
      proposalValue(p),
      el("div", { class: "actions" }, accept, dismiss,
         inInbox ? navButton("Open album", `#/album/${p.track}`) : null)));
}

/* A group of the inbox: a heading with its count, the albums, Show more. */
function inboxGroup(title, about, list) {
  if (!list.length) return null;
  return el("section", { class: "inbox-group" },
    el("header", {}, el("h2", {}, title, " ", el("span", { class: "count" }, list.length)),
       about ? el("p", { class: "muted small" }, about) : null),
    steppedList("inbox-list", list, ({ a, issues }) => inboxItem(a, issues)));
}

async function inboxPage() {
  const o = await api("GET", "/api/music");
  if (!o.configured) return notSetUp();
  backTo = "inbox";
  const [albums, proposals] = await Promise.all([api("GET", "/api/music/albums"),
                                                 api("GET", "/api/music/proposals")]);
  const byName = new Map(albums.map((a) => [JSON.stringify([a.album, a.albumartist]), a]));
  firstSeen = albums.reduce((min, a) => Math.min(min, a.added || Infinity), Infinity);
  const rows = albums.map((a) => ({ a, issues: albumIssues(a) }));
  const newest = (x, y) => (y.a.added || 0) - (x.a.added || 0) ||
                           String(x.a.albumartist).localeCompare(String(y.a.albumartist));
  const unsaved = rows.filter((r) => r.a.changed.length).sort(newest);
  const rest = rows.filter((r) => !r.a.changed.length);
  const broken = rest.filter((r) => r.issues.some((i) => i.tone === "bad")).sort(newest);
  const genre = rest.filter((r) => r.issues.length && r.issues.every((i) => i.tone === "soft"))
                    .sort(newest);
  const done = rest.length - broken.length - genre.length;
  inboxOrder = [...unsaved, ...broken, ...genre].map((r) => r.a.track);
  return shell("inbox", o,
    scanLine(o),
    !albums.length ? el("p", { class: "empty" }, "No albums yet. Scan the library.") : null,
    proposals.length
      ? el("section", { class: "inbox-group suggestions-group" },
          el("header", {},
            el("h2", {}, "Suggestions ", el("span", { class: "count" }, proposals.length)),
            el("p", { class: "muted small" }, "Found by MusicBrainz. Nothing changes until you " +
                                              "accept; accepted ones wait in Not saved.")),
          steppedList("inbox-list", proposals, (p) =>
            proposalItem(p, true, byName.get(JSON.stringify([p.album, p.albumartist])))))
      : null,
    inboxGroup("Not saved", "Edited here, not in the files yet: open one and save it.", unsaved),
    inboxGroup("Needs work", "A required tag, the cover or the artists: newest first.", broken),
    inboxGroup("Could use a genre", "Nothing required is missing; a genre helps.", genre),
    albums.length
      ? el("p", { class: done === albums.length ? "all-done" : "muted done-line" },
           done === albums.length ? `All ${plural(albums.length, "album", "albums")} are complete.`
                                  : `${done} of ${plural(albums.length, "album", "albums")} complete.`)
      : null);
}

/* The page when no music folder is set. */
function notSetUp() {
  return el("section", { class: "page" },
    el("header", { class: "app-head" }, el("h1", {}, "Library")),
    el("div", { class: "empty" },
      el("p", {}, "The library is not set up. Set NYLM_MUSIC in /etc/nylm.conf to the music " +
                  "folder, restart nylm, then scan the library.")));
}

/* The last scan in a line, with Scan again (the scan card, closed). */
function scanLine(o) {
  const card = scanCard(o);
  card.classList.add("scan-card");
  const fold = el("details", { class: "scan-line" },
    el("summary", {}, o.busy ? busyText(o) : o.scan ? `Scanned ${showTime(o.scan.finished || o.scan.started)}`
                                                    : "Never scanned"),
    card);
  if (o.busy || !o.available) fold.open = true;
  return fold;
}

/* ---- copied values -------------------------------------------------------- */

/* Genres or composers copied from an album, to paste into another; kept
 * on this device. */
const COPY_KEY = "nylm.library.copied";
function copiedValues(field) {
  try {
    const all = JSON.parse(localStorage.getItem(COPY_KEY) || "{}");
    const v = all[field];
    return Array.isArray(v) && v.every((x) => typeof x === "string") && !problem(field, v) ? v : [];
  } catch (err) {
    return [];
  }
}

function copyValues(field, values) {
  try {
    const all = JSON.parse(localStorage.getItem(COPY_KEY) || "{}");
    all[field] = values;
    localStorage.setItem(COPY_KEY, JSON.stringify(all));
    setStatus(`Copied ${fieldLabel(field).toLowerCase()}: ${values.join("; ")}`);
  } catch (err) {
    setStatus("This browser keeps nothing: the values could not be copied.", true);
  }
}

/* ---- one album ----------------------------------------------------------- */

/* A track's value as it will be: the pending change, else the file's. */
function planned(t, f) {
  return f in t.pending ? t.pending[f] : t.tags[f];
}

function discOf(t) {
  return firstNumber(planned(t, "discnumber")) ?? 1;
}

/*
 * Numbering the album when track t gets x/y in field: every track's value
 * worked out again, X and Y as separate numbers. Disc: every track gets
 * Y discs; one without a disc number gets disc 1. Track: per disc, a track
 * keeps its number, one without gets the lowest free one (in file order),
 * Y is t's for t's disc and the larger of the count and the highest number
 * for the others. The edits for the tracks whose value changes.
 */
function renumber(tracks, t, field, x, y) {
  const edits = [];
  const set = (u, v) => {
    if (planned(u, field) !== v) edits.push({ track: u.id, field, value: v });
  };
  if (field === "discnumber") {
    for (const u of tracks) set(u, `${u === t ? x : discOf(u)}/${y}`);
    return edits;
  }
  const discs = new Map();
  for (const u of tracks) {
    const d = discOf(u);
    if (!discs.has(d)) discs.set(d, []);
    discs.get(d).push(u);
  }
  for (const list of discs.values()) {
    const numbers = new Map(list.map((u) => [u, u === t ? x : firstNumber(planned(u, field))]));
    const used = new Set([...numbers.values()].filter(Boolean));
    let next = 1;
    for (const u of list) {
      if (numbers.get(u)) continue;
      while (used.has(next)) next++;
      numbers.set(u, next);
      used.add(next);
    }
    const total = list.includes(t) ? y : Math.max(list.length, ...numbers.values());
    for (const u of list) set(u, `${numbers.get(u)}/${total}`);
  }
  return edits;
}

/* The Y the number popup starts with: discs in the album, or tracks on
 * t's disc (at least the highest number). */
function suggestedTotal(tracks, t, field) {
  if (field === "discnumber") return Math.max(1, ...tracks.map(discOf));
  const disc = tracks.filter((u) => discOf(u) === discOf(t));
  return Math.max(disc.length, ...disc.map((u) => firstNumber(planned(u, field)) ?? 0));
}

/* For each tag the tracks share, the value most of them have. */
function albumValues(tracks) {
  const common = {};
  for (const f of ALBUM_COLUMNS) {
    const counts = new Map();
    for (const t of tracks) {
      const k = JSON.stringify(planned(t, f) ?? null);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    let best = null;
    let most = 0;
    for (const [k, n] of counts) {
      if (n > most) {
        best = k;
        most = n;
      }
    }
    common[f] = counts.size > 1 ? best : null; /* null: all the same */
  }
  return common;
}

/* A track's pictures as they will be: the new cover alone, else the file's. */
function plannedPictures(t) {
  return COVER_FIELD in t.pending ? [t.pending[COVER_FIELD]] : t.pictures.map((p) => p.hash);
}

/*
 * The album's pictures: each stored picture once, with how many tracks have
 * it, and the new cover (not written yet) first if there is one.
 */
function albumPictures(tracks) {
  const found = new Map();
  for (const t of tracks) {
    for (const p of t.pictures) {
      if (!found.has(p.hash)) found.set(p.hash, { ...p, tracks: new Set() });
      found.get(p.hash).tracks.add(t.id);
    }
  }
  const pending = tracks.filter((t) => COVER_FIELD in t.pending);
  return {
    next: pending.length ? { hash: pending[0].pending[COVER_FIELD], tracks: pending.length } : null,
    stored: [...found.values()],
  };
}

/* One picture of the album: thumbnail, what it is, how many tracks have it;
 * useAll: null, or the button that makes it every track's cover. */
function pictureCard(p, total, isNew, useAll) {
  const on = isNew ? p.tracks : p.tracks.size;
  return el("li", { class: isNew ? "card stack picture new" : "card stack picture" },
    p.mime === null && !isNew
      ? el("span", { class: "picture-none muted" }, "A type nylm does not show")
      : thumbImage(p.hash, isNew ? "New cover" : p.type || "Picture", "picture-image"),
    el("strong", {}, isNew ? "New cover" : p.type || "Picture"),
    isNew ? el("p", { class: "edited-text small" }, "Not written yet: it replaces every picture.")
          : el("p", { class: "muted small" }, pictureFacts(p)),
    !isNew && p.description ? el("p", { class: "small note" }, p.description) : null,
    el("p", { class: on === total ? "small" : "small differs-text" },
       on === total ? `On every track` : `On ${on} of ${plural(total, "track", "tracks")}`),
    isNew || p.mime === null ? null
      : el("div", { class: "actions" },
          el("a", { class: "btn", href: artUrl(p.hash, "full"), target: "_blank",
                    rel: "noopener" }, "Full size"),
          useAll));
}

/*
 * The album's pictures, and Set cover: a picture file is made a JPEG here
 * (see makeCover), shown, and queued for every track of album id. A stored
 * picture that is not every track's only one has Use on all tracks: a
 * JPEG the write service takes as it is is queued by its hash; any other
 * is made a JPEG and shown first, like a file.
 */
function picturesSection(id, tracks, readOnly) {
  const { next, stored } = albumPictures(tracks);
  const file = el("input", { type: "file", accept: "image/*", hidden: true });
  const preview = el("div", { class: "card stack", hidden: true });
  const choose = el("button", { class: "btn", type: "button", onclick: () => file.click() },
                    "Set cover…");
  const queued = (r) => {
    setStatus(r.queued ? `Cover queued for ${plural(r.queued, "track", "tracks")}`
                       : "Every track has this cover already");
    refresh();
  };
  /* Shows source (a file or a stored picture) made a JPEG, with Use as cover. */
  const showPreview = async (source, back) => {
    const { canvas, blob } = await makeCover(source);
    const error = el("p", { class: "form-error", role: "alert" });
    const use = el("button", { class: "btn go", type: "button" }, "Use as cover");
    use.addEventListener("click", async () => {
      use.disabled = true;
      error.textContent = "";
      try {
        queued(await api("POST", "/api/music/cover", { album: id, image: await base64Of(blob) }));
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 401 && handleError(err))) {
          error.textContent = err.message;
        }
        use.disabled = false;
      }
    });
    preview.replaceChildren(
      el("h3", {}, "New cover"),
      canvas,
      el("p", { class: "muted small" },
         `${canvas.width} × ${canvas.height} · JPEG · ${showSize(blob.size)}`),
      el("p", { class: "hint" }, `Queued for every track of the album; writing makes it ` +
                                 "each track's only picture."),
      error,
      el("div", { class: "actions" }, use,
        el("button", { class: "btn", type: "button",
                       onclick: () => { preview.hidden = true; back.focus(); } }, "Cancel")));
    preview.hidden = false;
    use.focus();
  };
  file.addEventListener("change", async () => {
    const picked = file.files[0];
    file.value = "";
    if (!picked) return;
    choose.disabled = true;
    try {
      await showPreview(picked, choose);
    } catch (err) {
      setStatus(err.message, true);
    } finally {
      choose.disabled = false;
    }
  });
  const useAll = (p) => {
    if (readOnly || p.mime === null ||
        tracks.every((t) => JSON.stringify(plannedPictures(t)) === JSON.stringify([p.hash]))) {
      return null;
    }
    const button = el("button", { class: "btn", type: "button", onclick: async () => {
      button.disabled = true;
      try {
        if (p.mime === "image/jpeg" && p.size <= COVER_BYTES) {
          queued(await api("POST", "/api/music/cover", { album: id, hash: p.hash }));
        } else {
          const r = await fetch(artUrl(p.hash, "full"), { credentials: "same-origin" });
          if (!r.ok) throw new Error(`The picture could not be loaded (${r.status}).`);
          await showPreview(await r.blob(), button);
        }
      } catch (err) {
        handleError(err);
      } finally {
        button.disabled = false;
      }
    } }, "Use on all tracks");
    button.title = "Makes it every track's only picture (queued until written).";
    return button;
  };
  const list = el("ul", { class: "pictures" },
    next ? pictureCard(next, tracks.length, true, null) : null,
    stored.map((p) => pictureCard(p, tracks.length, false, useAll(p))));
  return el("section", { class: "section" },
    el("header", {}, el("h2", {}, "Pictures ", el("span", { class: "count" }, stored.length))),
    readOnly ? null : el("div", { class: "actions" }, choose, file),
    preview,
    next || stored.length ? list : el("p", { class: "empty" }, "No track has a picture."));
}

function trackOrder(a, b) {
  return discOf(a) - discOf(b) ||
         (firstNumber(planned(a, "tracknumber")) ?? 1e9) - (firstNumber(planned(b, "tracknumber")) ?? 1e9) ||
         a.path.localeCompare(b.path);
}

/* Tracks with more changes than this make a massive save: it needs the
 * password (the server's SAVE_FREE_TRACKS). */
const SAVE_FREE_TRACKS = 100;
/* Whether "Every tag" was open: it stays open while the page is drawn again. */
let everyTagOpen = false;

/* One track's cell for tag f; common: albumValues(tracks); saveEdits(edits,
 * key) queues them and draws the page again. */
function trackCell(tracks, t, f, readOnly, common, saveEdits) {
  const value = planned(t, f);
  const key = `${t.id}:${f}`;
  const marks = [f in t.pending ? "edited" : "",
                 common[f] != null && JSON.stringify(value ?? null) !== common[f] ? "differs" : "",
                 t.missing.includes(f) || t.invalid.includes(f) ? "bad" : ""].filter(Boolean);
  return editCell({
    field: f, value, mixed: false, marks, key, disabled: readOnly,
    save: (v) => saveEdits(sameValue(v, t.tags[f]) || !sameValue(v, value)
                             ? [{ track: t.id, field: f, value: v }] : [], key),
    number: FIELDS[f].kind === "number" ? {
      x: firstNumber(value),
      y: suggestedTotal(tracks, t, f),
      save: (x, y) => saveEdits(renumber(tracks, t, f, x, y), key),
    } : null,
  });
}

/*
 * The tags the tracks share, each edited for every track at once ("mixed"
 * where they differ); genres and composers with Copy and Paste (pasting
 * replaces the album's list with the copied one).
 */
function sharedTags(id, tracks, readOnly, redraw) {
  const rows = ALBUM_COLUMNS.map((f) => {
    const spec = FIELDS[f];
    const mixed = new Set(tracks.map((t) => JSON.stringify(planned(t, f) ?? null))).size > 1;
    const value = mixed ? null : planned(tracks[0], f);
    const key = `album:${f}`;
    const set = async (v) => {
      await queue({ album: id, set: { [f]: v } });
      await redraw(key);
    };
    const cell = editCell({
      field: f, value, mixed, key, disabled: readOnly, save: set,
      marks: [tracks.some((t) => f in t.pending) ? "edited" : "",
              mixed && !MAY_DIFFER.includes(f) ? "differs" : "",
              tracks.some((t) => t.missing.includes(f) || t.invalid.includes(f)) ? "bad" : ""]
             .filter(Boolean),
    });
    let tools = null;
    if (spec.kind !== "list") cell.setAttribute("colspan", "2");
    else {
      const copied = copiedValues(f);
      const paste = el("button", {
        class: "btn mini", type: "button", "data-key": `paste:${f}`,
        disabled: readOnly || !copied.length || (!mixed && sameValue(copied, value)),
        title: copied.length ? `Paste: ${copied.join("; ")}` : "Copy a list from another album first",
        onclick: () => attempt(spec.label, set, copied),
      }, "Paste");
      tools = el("td", { class: "copy" },
        el("button", { class: "btn mini", type: "button", disabled: mixed || !value || !value.length,
                       onclick: () => copyValues(f, value) }, "Copy"),
        paste);
    }
    return el("tr", {},
      el("th", { scope: "row" }, spec.label,
         spec.required ? null : el("span", { class: "encouraged" }, "encouraged")),
      cell, tools);
  });
  return el("section", { class: "shared" },
    el("h3", {}, "Album"),
    el("table", { class: "fields" }, el("tbody", {}, rows)),
    el("p", { class: "hint" }, "A change here goes on every track."));
}

/* The tracks: number, title, artist, and each shared tag the tracks differ in. */
function trackList(tracks, readOnly, saveEdits) {
  const common = albumValues(tracks);
  const differ = ALBUM_COLUMNS.filter((f) =>
    new Set(tracks.map((t) => JSON.stringify(planned(t, f) ?? null))).size > 1);
  const columns = ["discnumber", "tracknumber", "title", "artist", ...differ];
  return el("section", { class: "track-list" },
    el("h3", {}, "Tracks ", el("span", { class: "count" }, tracks.length)),
    el("div", { class: "grid-wrap" },
      el("table", { class: "grid tracks" },
        el("thead", {}, el("tr", {},
          columns.map((f) => el("th", { scope: "col", class: `col-${f}` }, FIELDS[f].label)))),
        el("tbody", {}, tracks.map((t) =>
          el("tr", { class: Object.keys(t.pending).length ? "pending" : "" },
            columns.map((f) => trackCell(tracks, t, f, readOnly, common, saveEdits))))))));
}

/* Every tag of every track, and each file: the full table, folded. */
function everyTag(id, tracks, readOnly, redraw, saveEdits) {
  const common = albumValues(tracks);
  const pictureCounts = new Map();
  for (const t of tracks) {
    const k = JSON.stringify(plannedPictures(t));
    pictureCounts.set(k, (pictureCounts.get(k) || 0) + 1);
  }
  const commonPictures = pictureCounts.size > 1
    ? [...pictureCounts].sort((x, y) => y[1] - x[1])[0][0] : null;
  const albumLine = el("tr", { class: "album-line" },
    ...TRACK_COLUMNS.map((f) => {
      if (f === "title") return el("th", { scope: "row", class: "col-title" }, "All tracks");
      if (f === "bpm") {
        return el("td", { class: "col-bpm" }, el("button", {
          type: "button", class: "btn mini", "data-key": "album:bpm",
          disabled: readOnly || !tracks.some((t) => (planned(t, "bpm") ?? "") !== ""),
          "aria-label": "Remove the BPM of every track",
          onclick: () => attempt("BPM", async () => {
            await queue({ album: id, set: { bpm: "" } });
            await redraw("album:bpm");
          }),
        }, "Clear all"));
      }
      if (PER_TRACK.includes(f)) return el("td", { class: `col-${f}` });
      const mixed = new Set(tracks.map((t) => JSON.stringify(planned(t, f) ?? null))).size > 1;
      const key = `every:${f}`;
      return editCell({
        field: f, value: mixed ? null : planned(tracks[0], f), mixed, key, disabled: readOnly,
        marks: tracks.some((t) => f in t.pending) ? ["edited"] : [],
        save: async (v) => {
          await queue({ album: id, set: { [f]: v } });
          await redraw(key);
        },
      });
    }),
    el("td", { colspan: "5", class: "muted small" }, "Edits here change every track."));
  const rows = tracks.map((t) => el("tr", { class: Object.keys(t.pending).length ? "pending" : "" },
    ...TRACK_COLUMNS.map((f) => trackCell(tracks, t, f, readOnly, common, saveEdits)),
    el("td", { class: "path muted" }, relative(t.path)),
    el("td", { class: "muted" }, t.ext),
    el("td", { class: "num muted" }, showSize(t.size)),
    el("td", { class: ["num", plannedPictures(t).length ? "muted" : "missing-art",
                       COVER_FIELD in t.pending ? "edited-text" : "",
                       commonPictures !== null && JSON.stringify(plannedPictures(t)) !== commonPictures
                         ? "differs-text" : ""]
                      .filter(Boolean).join(" ") },
       String(plannedPictures(t).length)),
    el("td", { class: "muted nowrap" }, showTime(t.scanned))));
  const fold = el("details", { class: "every-tag", open: everyTagOpen || null },
    el("summary", {}, "Every tag, every file"),
    legend(),
    el("div", { class: "grid-wrap" },
      el("table", { class: "grid tracks" },
        el("thead", {}, el("tr", {},
          ...TRACK_COLUMNS.map((f) => el("th", { scope: "col", class: `col-${f}` }, FIELDS[f].label)),
          el("th", { scope: "col" }, "File"),
          el("th", { scope: "col" }, "Type"),
          el("th", { scope: "col" }, "Size"),
          el("th", { scope: "col" }, "Pictures"),
          el("th", { scope: "col" }, "Scanned"))),
        el("tbody", {}, albumLine, rows))));
  fold.addEventListener("toggle", () => { everyTagOpen = fold.open; });
  return fold;
}

/*
 * What is not in the files yet, with Save to files (this album's changes
 * only; the password first for more than SAVE_FREE_TRACKS tracks) and
 * Discard. While a scan or write runs: what it does, until it ends.
 */
function saveBar(id, tracks, o) {
  if (o.busy) {
    const text = el("p", {}, busyText(o));
    const bar = el("div", { class: "save-bar busy", role: "status" }, text);
    watchBusy(o, bar, text);
    return bar;
  }
  const changed = tracks.filter((t) => Object.keys(t.pending).length);
  if (!changed.length) return null;
  const n = changed.reduce((sum, t) => sum + Object.keys(t.pending).length, 0);
  const massive = changed.length > SAVE_FREE_TRACKS;
  const password = massive
    ? passwordForm("/api/music/save", { track: id },
        `Saving ${plural(changed.length, "track", "tracks")} at once is a big write, so it ` +
        "needs your password. Each file is checked, written and read back.",
        "Save to files", "Saving to the files…")
    : null;
  const save = el("button", { class: "btn go", type: "button", disabled: !o.available },
                  massive ? "Save to files…" : "Save to files");
  save.addEventListener("click", async () => {
    if (password) {
      password.open();
      return;
    }
    save.disabled = true;
    try {
      await api("POST", "/api/music/save", { track: id });
      setStatus("Saving to the files…");
      refresh();
    } catch (err) {
      handleError(err);
      save.disabled = false;
    }
  });
  return el("div", { class: "save-bar" },
    el("p", {}, el("strong", {}, plural(n, "change", "changes")),
       ` to ${plural(changed.length, "track", "tracks")}, not in the files yet.`),
    navidromeWarning(o),
    o.available ? null : el("p", { class: "warn" }, "The music folder is not available (is the " +
                                                    "drive mounted?): nothing can be saved now."),
    el("div", { class: "actions" }, save, discardButton({ album: id }, "changes", n, false)),
    password);
}

/*
 * The album's saves, the latest first: when, how many changes, Undo, and
 * each change (track, tag, what it replaced, what it wrote). Folded.
 */
function savedBefore(history) {
  if (!history.length) return null;
  const runs = groupBy(history, (c) => c.run ?? `t${c.finished}`);
  return el("details", { class: "every-tag saved-before" },
    el("summary", {}, "Saved before ", el("span", { class: "count" }, runs.length)),
    el("ul", { class: "runs" }, runs.map(([, changes]) => {
      const failed = changes.filter((c) => c.state === "failed").length;
      return el("li", { class: "run" },
        el("header", {},
          el("strong", {}, showTime(Math.min(...changes.map((c) => c.finished || Infinity)))),
          el("span", { class: "muted" }, plural(changes.length, "change", "changes") +
                                         (failed ? `, ${failed} failed` : "")),
          undoable(changes) ? undoButton(changes[0].run, changes[0].track) : null),
        el("ul", { class: "run-changes" }, changes.map((c) => el("li", {},
          el("span", { class: "muted" }, `${c.title ?? relative(c.path)} · `),
          historyItem(c).querySelector(".was")))));
    })));
}

/* The album's cover, large; a box saying there is none. */
function bigCover(row) {
  if (!row.cover) return el("div", { class: "big-cover none" }, "No cover");
  const img = el("img", { class: "big-cover", src: artUrl(row.cover, "full"), alt: "Cover",
                          decoding: "async" });
  img.addEventListener("error", () => img.replaceWith(el("div", { class: "big-cover none" },
                                                         "Not stored any more")));
  return img;
}

async function albumPage(id) {
  const [o, list, [row], proposals, history] = await Promise.all([
    api("GET", "/api/music"),
    api("GET", `/api/music/album?track=${id}`),
    api("GET", `/api/music/albums?track=${id}`),
    api("GET", `/api/music/proposals?track=${id}`),
    api("GET", `/api/music/history?track=${id}`)]);
  musicRoot = o.root || "";
  const tracks = [...list].sort(trackOrder);
  const readOnly = Boolean(o.busy);
  const name = planned(tracks[0], "album");
  const artist = planned(tracks[0], "albumartist");
  const issues = albumIssues(row);
  const at = inboxOrder.indexOf(row.track);
  const next = at >= 0 && at + 1 < inboxOrder.length ? inboxOrder[at + 1] : null;

  /* After a change the page is drawn again, back on the same control. */
  const redraw = async (key) => {
    await refresh();
    refocus(app, key);
  };
  const saveEdits = async (edits, key) => {
    if (edits.length) await queue({ edits });
    await redraw(key);
  };
  const refreshForm = passwordForm("/api/music/scan", { track: id },
    `Reads the ${plural(tracks.length, "file", "files")} of this album again. It changes no file.`,
    "Read again", "Scan started");
  return shell(backTo, o,
    el("div", { class: "actions album-nav" },
      navButton(backTo === "inbox" ? "← Inbox" : "← Albums", `#/${backTo}`),
      next ? navButton("Next in inbox →", `#/album/${next}`) : null),
    el("header", { class: "album-top" },
      bigCover(row),
      el("div", { class: "album-title" },
        el("h2", {}, name ?? "No album name"),
        el("p", { class: "by" }, artist ?? "No album artist"),
        el("p", { class: "muted" },
           [planned(tracks[0], "date"), plural(tracks.length, "track", "tracks"),
            row.added ? `first seen ${showTime(row.added)}` : null].filter(Boolean).join(" · ")),
        issues.length ? issueChips(issues)
                      : el("ul", { class: "chips" }, el("li", { class: "chip ok" }, "Complete")),
        searchButtons(artist, name))),
    proposals.length
      ? el("section", { class: "album-suggestions" },
          el("ul", { class: "inbox-list" }, proposals.map((p) => proposalItem(p, false, null))))
      : null,
    saveBar(id, tracks, o),
    el("div", { class: "album-body" },
      sharedTags(id, tracks, readOnly, redraw),
      trackList(tracks, readOnly, saveEdits)),
    picturesSection(id, tracks, readOnly),
    straysSection(id, tracks, readOnly),
    savedBefore(history),
    everyTag(id, tracks, readOnly, redraw, saveEdits),
    readOnly || !o.available ? null
      : el("div", { class: "actions" },
          el("button", { class: "btn", type: "button", onclick: () => refreshForm.open() },
             "Read the files again…")),
    refreshForm);
}

/* What stray tags are, for the album page and Fixes. */
const STRAYS_ABOUT = "Stray tags are copies of the disc and track numbers and the date that " +
  "other taggers write (DISC, DISCC, DISCTOTAL, TOTALDISCS, TRACK, TRACKC, TRACKTOTAL, " +
  "TOTALTRACKS, YEAR, ORIGINALDATE). Navidrome reads some of them before the tags nylm " +
  "writes, so a stale one hides nylm's value. Writing a disc number, track number or date " +
  "removes that tag's stray copies.";

/* The album's stray tags, if its files have any: which, and a button that
 * queues their removal (the album must have no pending change and no
 * missing or invalid tag). */
function straysSection(id, tracks, readOnly) {
  const withStrays = tracks.filter((t) => t.strays);
  if (!withStrays.length) return null;
  const keys = [...new Set(withStrays.flatMap((t) => t.strays.split(" ")))];
  const queued = withStrays.every((t) => STRAYS_FIELD in t.pending);
  const clean = el("button", {
    class: "btn", type: "button", disabled: readOnly || queued,
    onclick: async () => {
      if (!sure("Remove the stray tags of this album's files? The change is queued; nothing " +
                "is written until you write it.")) return;
      clean.disabled = true;
      try {
        const r = await api("POST", "/api/music/fix/strays", { album: id });
        setStatus(`Queued: ${plural(r.queued, "track", "tracks")}. Save it from the album or Unsaved.`);
        await refresh();
      } catch (err) {
        handleError(err);
        clean.disabled = false;
      }
    },
  }, "Remove stray tags");
  return el("section", { class: "card stack" },
    el("h2", {}, "Stray tags"),
    el("p", {}, `${plural(withStrays.length, "track has", "tracks have")} stray tags: ` +
                `${keys.join(", ")}.`),
    el("p", { class: "muted small" }, STRAYS_ABOUT),
    queued ? el("p", { class: "edited-text" }, "Their removal is queued: save it from the album or Unsaved.")
           : el("div", { class: "actions" }, clean));
}

/* Buttons that search other sites for the album, each in a new tab. */
function searchButtons(artist, name) {
  const q = [artist, name].filter(Boolean).join(" ");
  if (!q) return null;
  const sites = [
    ["RateYourMusic", "https://rateyourmusic.com/search", { searchterm: q, searchtype: "l" }],
    ["Wikipedia", "https://en.wikipedia.org/w/index.php", { search: q }],
    ["MusicBrainz", "https://musicbrainz.org/search", { query: q, type: "release_group" }],
  ];
  return el("div", { class: "actions" },
    sites.map(([label, base, params]) => el("button", {
      class: "btn", type: "button", "aria-label": `Search ${label} for this album`,
      onclick: () => window.open(`${base}?${new URLSearchParams(params)}`, "_blank", "noopener"),
    }, label)));
}

/* ---- changes ------------------------------------------------------------- */

/* What blocks a tag: "Date must be a year: ...". */
function blockedText(b) {
  return `${fieldLabel(b.field)} ${b.why}`;
}

/* One pending change as a table row: tag, now, new. A cover shows as
 * pictures: the track's now, the new one. A change that breaks a rule
 * (bad: its entry of blocked, if any) is marked ⚠, with why. */
function pendingRow(c, bad) {
  const cover = c.field === COVER_FIELD;
  const now = cover ? JSON.parse(c.now || "[]") : fromStored(c.field, c.now);
  const next = cover ? c.value : fromStored(c.field, c.value);
  return el("tr", {},
    el("td", {}, bad ? el("span", { class: "due late" }, "⚠ ") : null, fieldLabel(c.field)),
    el("td", { class: cover ? "" : "old" }, cover ? thumbList(now, "Picture now") : showValue(c.field, now)),
    el("td", { class: "edited-text" },
       cover ? thumbList([next], "New cover") : next === "" ? "(removed)" : showValue(c.field, next),
       bad ? el("div", { class: "due late small" }, `Not written: ${blockedText(bad)}`) : null));
}

/* The text the pending search looks in: album, artist, track, file, tag,
 * now and new. */
function pendingText(c) {
  const show = (v) => (c.field === COVER_FIELD ? "" : showValue(c.field, fromStored(c.field, v)));
  return [c.album, c.albumartist, c.title, relative(c.path), fieldLabel(c.field), show(c.now),
          show(c.value)].filter(Boolean).join("\n").toLowerCase();
}

/* A button that discards body's pending changes (what names them). */
function discardButton(body, what, total, disabled) {
  const button = el("button", { class: "btn danger", type: "button", disabled,
                                onclick: async () => {
    if (!sure(`Discard ${what}: ${plural(total, "change", "changes")}?`)) return;
    button.disabled = true;
    try {
      const r = await api("POST", "/api/music/discard", body);
      setStatus(`Discarded ${plural(r.discarded, "change", "changes")}`);
      refresh();
    } catch (err) {
      handleError(err);
      button.disabled = false;
    }
  } }, `Discard ${what}`);
  return button;
}

/* A warning button that opens the album of a track the write would refuse
 * (bad: what blocks it). */
function blockedButton(track, bad) {
  const what = bad.map(blockedText).join("; ");
  const button = navButton("⚠", `#/album/${track}`, "warn");
  button.setAttribute("aria-label", `Not written (${what}): open the album`);
  button.title = `Not written: ${what}. Open the album to fix it.`;
  return button;
}

/* A group of pending changes that opens and closes (foldGroup): the label,
 * how many changes, and how many of them the write would not write (all of
 * a blocked track's: they are written together). */
function pendingGroup(label, changes, blocked, content) {
  const refused = changes.filter((c) => blocked.tracks.has(c.track)).length;
  return foldGroup([
    el("span", { class: "fold-label" }, label), " ",
    el("span", { class: "count" }, String(changes.length)),
    refused ? el("span", { class: "due late" },
                 ` ⚠ ${plural(refused, "change", "changes")} not written`) : null,
  ], content);
}

/* One track's pending changes (list): its file, ⚠ and Discard track
 * (total: all its changes), and the changes, each that breaks a rule
 * marked. A tag the write would set without a listed change (a mirrored
 * sort tag) is named here. */
function trackChanges(track, list, total, blocked, readOnly) {
  const removed = track == null;
  const bad = blocked.tracks.get(track);
  const unlisted = bad ? bad.filter((b) => !list.some((c) => c.id === b.change)) : [];
  return el("div", { class: "stack" },
    el("div", { class: "path muted small" }, relative(list[0].path)),
    removed ? null : el("div", { class: "actions" },
      bad ? blockedButton(track, bad) : null,
      discardButton({ track }, "track", total, readOnly)),
    bad
      ? el("p", { class: "warn small" },
           (unlisted.length ? `${unlisted.map(blockedText).join("; ")}. ` : "") +
           (unlisted.length < bad.length ? "A change marked ⚠ breaks a rule, so none" : "None") +
           " of this track's changes will be written (they are written together). Fix it in " +
           "the album.")
      : null,
    el("div", { class: "grid-wrap" },
      el("table", { class: "grid" },
        el("thead", {}, el("tr", {},
          el("th", { scope: "col" }, "Tag"), el("th", { scope: "col" }, "Now"),
          el("th", { scope: "col" }, "New"))),
        el("tbody", {}, list.map((c) => pendingRow(c, blocked.changes.get(c.id)))))));
}

/* One album's pending changes (shown: those the search finds) as a group
 * that opens on Discard album and a group per track, each opening on its
 * changes. The changes of tracks no longer in the library are one group.
 * blocked: {changes: change id -> what blocks it, tracks: track -> what
 * blocks it}. */
function albumChanges(changes, shown, blocked, readOnly) {
  const first = changes[0];
  const removed = first.track == null;
  const perTrack = new Map();
  for (const c of changes) perTrack.set(c.track, (perTrack.get(c.track) || 0) + 1);
  const label = removed ? "No longer in the library"
                        : `${first.album ?? "No album name"} · ${first.albumartist ?? "No album artist"}`;
  return pendingGroup(label, shown, blocked, () => el("div", { class: "stack" },
    removed ? el("p", { class: "muted small" },
                 "A scan removed these tracks; writing marks their changes failed.") : null,
    el("div", { class: "actions" },
      discardButton(removed ? { removed: true } : { album: first.track },
                    removed ? "these" : "album", changes.length, readOnly)),
    el("ul", { class: "fold-list" },
      groupBy(shown, (c) => c.track).map(([track, list]) => pendingGroup(
        removed ? relative(list[0].path) : list[0].title ?? relative(list[0].path), list, blocked,
        () => trackChanges(track, list, perTrack.get(track), blocked, readOnly))))));
}

/* The pending search; kept while the page is drawn again. */
let pendingSearch = "";

async function changesPage() {
  const [o, ch] = await Promise.all([api("GET", "/api/music"), api("GET", "/api/music/changes")]);
  musicRoot = o.root || "";
  /* By album: the server sends them in album order, removed tracks last. */
  const albums = new Map();
  for (const c of ch.pending) {
    const key = c.track == null ? "removed" : JSON.stringify([c.album, c.albumartist]);
    if (!albums.has(key)) albums.set(key, []);
    albums.get(key).push(c);
  }
  const tracks = new Set(ch.pending.map((c) => c.track)).size;
  const blocked = { changes: new Map(), tracks: new Map() };
  for (const b of ch.blocked) {
    if (b.change != null) blocked.changes.set(b.change, b);
    if (!blocked.tracks.has(b.track)) blocked.tracks.set(b.track, []);
    blocked.tracks.get(b.track).push(b);
  }
  const refused = ch.pending.filter((c) => blocked.tracks.has(c.track)).length;
  const write = passwordForm("/api/music/write", {},
    `Writes ${plural(ch.count, "change", "changes")} into the files, track by track. Each ` +
    "file is checked first (it must still be as scanned, and every tag the write sets valid; " +
    "the others are left as they are), then written and read back; each result is listed in " +
    "Info." + (o.navidrome ? " Navidrome must answer first; it scans the library after the " +
                             "write, so that it knows the new tags before a move." : ""),
    "Write changes", "Writing started");
  const text = el("p", {}, busyText(o));
  const panel = el("section", { class: "card stack" },
    el("h2", {}, "Pending ", el("span", { class: "count" }, ch.count)),
    o.busy ? text : null,
    navidromeWarning(o),
    !o.available ? el("p", { class: "warn" },
                      "The music folder is not available (is the drive mounted?): nothing can " +
                      "be written now.") : null,
    ch.count === 0
      ? el("p", { class: "muted" }, "Nothing is queued. Edit albums to queue changes.")
      : el("p", { class: "muted" },
           `${plural(ch.count, "change", "changes")} to ${plural(tracks, "track", "tracks")} ` +
           `in ${plural(albums.size, "group", "groups")}` +
           (ch.pending.length < ch.count ? ` (the first ${ch.pending.length} are listed)` : "") + "."),
    refused
      ? el("p", { class: "warn" },
           `${plural(refused, "change", "changes")} will not be written: a change breaks a ` +
           "rule (marked ⚠ below), and a track's changes are written together.")
      : null,
    ch.count === 0 || o.busy ? null
      : el("div", { class: "actions" },
          o.available ? el("button", { class: "btn go", type: "button",
                                       onclick: () => write.open() }, "Write changes…") : null,
          discardButton({ all: true }, "all", ch.count, false)),
    write);
  watchBusy(o, panel, text);
  if (!ch.pending.length) return shell("changes", o, panel);

  const texts = new Map(ch.pending.map((c) => [c, pendingText(c)]));
  const list = el("ul", { class: "fold-list" });
  const found = el("p", { class: "muted", "aria-live": "polite" });
  const empty = el("p", { class: "empty", hidden: true }, "No pending change matches.");
  const show = () => {
    const q = pendingSearch.trim().toLowerCase();
    const groups = [];
    let n = 0;
    for (const changes of albums.values()) {
      const shown = q ? changes.filter((c) => texts.get(c).includes(q)) : changes;
      n += shown.length;
      if (shown.length) groups.push(albumChanges(changes, shown, blocked, Boolean(o.busy)));
    }
    list.replaceChildren(...groups);
    found.textContent = q ? `${plural(n, "change", "changes")} found.` : "";
    empty.hidden = !q || n > 0;
  };
  const search = el("input", { type: "search", value: pendingSearch, "aria-label": "Search the changes",
                               placeholder: "Search the changes" });
  search.addEventListener("input", () => {
    pendingSearch = search.value;
    show();
  });
  show();
  return shell("changes", o, panel, el("div", { class: "filters stack" }, search, found),
               el("section", { class: "card" }, list, empty));
}

/* The latest of Navidrome's scans when it failed: what it means. */
function navidromeWarning(o) {
  const nd = o.navidrome_scan;
  if (!nd || nd.state !== "failed") return null;
  const before = nd.reason.startsWith("before-");
  return el("p", { class: "warn" },
    before ? `Navidrome did not answer ${NAVIDROME_REASON[nd.reason]}, so nothing happened ` +
             `(${showTime(nd.started)}): ${nd.note}`
           : `Navidrome's scan ${NAVIDROME_REASON[nd.reason]} failed (${showTime(nd.started)}): ` +
             `${nd.note}. Start a scan in Navidrome by hand before anything else changes, so ` +
             "that it sees the files as they are now.");
}

/* ---- files --------------------------------------------------------------- */

const MOVE_STATE = { done: "Moved", failed: "Not moved", kept: "Stayed" };

/* A table shown LIST_STEP rows at a time, with Show more. */
function steppedTable(head, rows) {
  const body = el("tbody");
  const more = el("button", { class: "btn", type: "button" }, "Show more");
  let limit = 0;
  const show = () => {
    limit += LIST_STEP;
    body.replaceChildren(...rows.slice(0, limit));
    more.hidden = rows.length <= limit;
  };
  more.addEventListener("click", show);
  show();
  return [el("div", { class: "grid-wrap" },
            el("table", { class: "grid" },
              el("thead", {}, el("tr", {}, head.map((h) => el("th", { scope: "col" }, h)))),
              body)),
          el("div", { class: "actions" }, more)];
}

/* "a/b/c.flac" -> ["a/b", "c.flac"] */
function splitPath(path) {
  const i = path.lastIndexOf("/");
  return i < 0 ? ["", path] : [path.slice(0, i), path.slice(i + 1)];
}

/*
 * The plan's moves by folder: each folder (from, and where its files go)
 * a group that opens on its files, old name -> new name.
 */
function moveGroups(moves) {
  const groups = groupBy(moves, (m) =>
    JSON.stringify([splitPath(relative(m.from))[0], splitPath(relative(m.to))[0]]));
  return el("ul", { class: "fold-list" }, groups.map(([key, list]) => {
    const [from, to] = JSON.parse(key);
    return foldGroup([
      el("span", { class: "fold-label path" }, from || "(the music folder)"),
      from === to ? null : el("span", { class: "edited-text path" }, ` → ${to}`), " ",
      el("span", { class: "count" }, String(list.length)),
    ], () => el("div", { class: "grid-wrap" }, el("table", { class: "grid" },
      el("thead", {}, el("tr", {}, el("th", { scope: "col" }, "Now"),
                                   el("th", { scope: "col" }, "Becomes"))),
      el("tbody", {}, list.map((m) => el("tr", {},
        el("td", { class: "path" }, splitPath(relative(m.from))[1]),
        el("td", { class: "path edited-text" }, splitPath(relative(m.to))[1])))))));
  }));
}

/* One thing the move service did. Rose: not moved; peach: stayed. */
function moveItem(m) {
  const tone = m.state === "failed" ? "late" : m.state === "kept" ? "today" : "";
  return el("li", { class: "card stack history" },
    el("header", {},
      el("span", { class: tone ? `due ${tone}` : "muted" },
         `${MOVE_STATE[m.state] || m.state}${m.track == null ? " (not a track)" : ""}`),
      el("span", { class: "muted" }, showTime(m.finished))),
    el("strong", { class: "path" }, relative(m.from_path)),
    m.to_path ? el("p", { class: "path" }, el("span", { class: "muted" }, "→ "),
                   relative(m.to_path)) : null,
    m.note ? el("p", { class: "note" }, m.note) : null);
}

async function filesPage() {
  const [o, mv] = await Promise.all([api("GET", "/api/music"), api("GET", "/api/music/moves")]);
  musicRoot = o.root || "";
  const start = passwordForm("/api/music/move", {},
    `Moves ${plural(mv.count, "file", "files")} to where their tags put them. A file is ` +
    "never moved over another; each move is listed below." +
    (o.navidrome ? " Navidrome scans the library before and after, so that it keeps the " +
                   "plays, stars and playlists of the files that move." : ""),
    "Move files", "Moving started");
  const text = el("p", {}, busyText(o));
  const canStart = mv.count > 0 && !mv.pending && !o.busy && o.available;
  const panel = el("section", { class: "card stack" },
    el("h2", {}, "Files"),
    el("p", {}, "Each track belongs at Album artist/Album/NN - Title.ext below the music " +
                "folder, or D-NN - Title.ext when the album has several discs (NN: the track " +
                "number, D: the disc). The names come from the files' tags: / \\ : * ? \" < > | " +
                "and control characters become _, and a name never starts with a dot."),
    el("p", { class: "muted" }, "When all the tracks of a folder go to one folder, its other " +
                                "files (covers, logs, ...) go with them; emptied folders are " +
                                "removed."),
    o.busy ? text : null,
    navidromeWarning(o),
    !o.available ? el("p", { class: "warn" }, "The music folder is not available (is the " +
                                              "drive mounted?): nothing can be moved now.") : null,
    mv.pending ? el("div", { class: "stack" },
                    el("p", { class: "warn" },
                       `${plural(mv.pending, "change is", "changes are")} not saved yet: save ` +
                       "or discard them first, as the names come from the files' tags."),
                    el("div", { class: "actions" }, navButton("Unsaved", "#/changes")))
               : null,
    el("p", {}, mv.count ? `${plural(mv.count, "track moves", "tracks move")}.`
                         : "Every track that can be named is where it belongs.",
       mv.problem_count ? ` ${plural(mv.problem_count, "track can not", "tracks can not")} ` +
                          "move (see below)." : ""),
    canStart ? el("div", { class: "actions" },
                 el("button", { class: "btn go", type: "button", onclick: () => start.open() },
                    "Move files…")) : null,
    start);
  watchBusy(o, panel, text);
  const listed = (n, list) => (list.length < n ? ` (the first ${list.length})` : "");
  return shell("files", o, panel,
    mv.problems.length
      ? el("section", { class: "section" },
          el("header", {}, el("h2", {}, "Can not move ",
                              el("span", { class: "count" }, mv.problem_count),
                              listed(mv.problem_count, mv.problems)),
             el("p", { class: "muted small" }, "These stay where they are: fix the tag, or the " +
                                               "file in the way, and they move next time.")),
          steppedTable(["File", "Why", ""], mv.problems.map((p) => el("tr", {},
            el("td", { class: "path" }, relative(p.path)),
            el("td", { class: "differs-text" }, p.problem),
            el("td", {}, navButton("Open album", `#/album/${p.track}`, "mini"))))))
      : null,
    mv.moves.length
      ? el("section", { class: "section" },
          el("header", {}, el("h2", {}, "To move ", el("span", { class: "count" }, mv.count),
                              listed(mv.count, mv.moves)),
             el("p", { class: "muted small" }, "By folder; open one to see its files.")),
          moveGroups(mv.moves))
      : null,
    el("section", { class: "section" },
      el("header", {}, el("h2", {}, "Moved ", el("span", { class: "count" }, mv.history.length))),
      mv.history.length
        ? el("ul", { class: "list cols" }, mv.history.map(moveItem))
        : el("p", { class: "empty" }, "Nothing moved yet.")));
}

/* ---- names --------------------------------------------------------------- */

/* The fields with a list of names. */
const NAME_FIELDS = [["artist", "Artists"], ["albumartist", "Album artists"],
                     ["composer", "Composers"], ["genre", "Genres"]];
const NAME_SORTS = [["name", "By name"], ["tracks", "Most tracks first"],
                    ["albums", "Most albums first"]];
/* What the names tab shows; kept while the page is drawn again. */
const nameView = { field: "artist", sort: "name", q: "" };

/* A name as field's value (a list for genre and composer). */
function nameValue(field, name) {
  return FIELDS[field].kind === "list" ? [name] : name;
}

/* "3 tracks on 1 album" */
function nameCounts(v) {
  return `${plural(v.tracks, "track", "tracks")} on ${plural(v.albums, "album", "albums")}`;
}

/* Queues a rename or removal (POST path, one batch on every track) and
 * draws the page again. */
async function changeName(path, body) {
  const r = await api("POST", path, body);
  valueCache.clear();
  setStatus(mergeText(r));
  refresh();
}

/* A popup for v's new name, the library's names suggested. */
function renameEditor(anchor, field, v) {
  const spec = FIELDS[field];
  const { pop, close } = modalPopup(`Rename ${v.name}`, (again) => {
    if (again && anchor.isConnected) anchor.focus();
  });
  const error = el("p", { class: "form-error", role: "alert" });
  const save = async (to) => {
    const why = to === v.name ? "is the same name" : problem(field, nameValue(field, to));
    if (why) {
      error.textContent = `${spec.label} ${why}.`;
      return;
    }
    if (!sure(`Change "${v.name}" to "${to}" on ${plural(v.tracks, "track", "tracks")}? ` +
              "The changes are queued; nothing is written until you write them.")) return;
    try {
      await changeName("/api/music/rename", { field, from: v.name, to });
      close(false);
    } catch (err) {
      handleError(err);
    }
  };
  const { input, list } = suggestInput(field, `New name for ${v.name}`, save, () => [v.name]);
  input.value = v.name;
  pop.append(el("strong", {}, `Rename "${v.name}"`), input, list, error,
             popupActions(() => save(input.value), close));
  input.focus();
  input.select();
}

/* Removes v from the genres or composers of every track. */
function removeButton(field, v, busy) {
  const button = el("button", {
    class: "btn danger", type: "button", disabled: busy,
    onclick: async () => {
      if (!sure(`Remove "${v.name}" from ${plural(v.tracks, "track", "tracks")}? ` +
                "The changes are queued; nothing is written until you write them.")) return;
      button.disabled = true;
      try {
        await changeName("/api/music/remove", { field, name: v.name });
      } catch (err) {
        handleError(err);
        button.disabled = false;
      }
    },
  }, "Remove");
  return button;
}

/* The albums with name v, each a button that opens it. */
function nameAlbums(field, v) {
  const box = el("div", { class: "stack" }, el("p", { class: "muted" }, "Loading the albums…"));
  api("GET", `/api/music/names?field=${field}&name=${encodeURIComponent(v.name)}`)
    .then(({ albums }) => box.replaceChildren(...[
      albums.more ? el("p", { class: "warn" },
                       `Only the first ${plural(albums.rows.length, "album is", "albums are")} listed.`)
                  : null,
      el("ul", { class: "name-albums" }, albums.rows.map((a) => el("li", {},
        navButton(`${a.album ?? "No album name"} · ${a.albumartist ?? "No album artist"}` +
                  ` (${plural(a.tracks, "track", "tracks")})`, `#/album/${a.id}`)))),
    ].filter(Boolean)))
    .catch((err) => {
      box.replaceChildren(el("p", { class: "form-error" }, "Could not load the albums."));
      handleError(err);
    });
  return box;
}

/* One name: opens on Rename (and Remove for genres and composers) and its
 * albums. A name that breaks the rules is marked rose. */
function nameItem(field, v, busy) {
  const bad = problem(field, nameValue(field, v.name));
  return foldGroup([
    el("span", { class: bad ? "fold-label path differs-text" : "fold-label path" }, v.name), " ",
    el("span", { class: "muted" }, nameCounts(v)),
  ], () => {
    const rename = el("button", { class: "btn go", type: "button", disabled: busy }, "Rename");
    rename.addEventListener("click", () => renameEditor(rename, field, v));
    return el("div", { class: "stack" },
      bad ? el("p", { class: "differs-text small" }, `Breaks the rules: ${FIELDS[field].label} ${bad}`)
          : null,
      el("div", { class: "actions" }, rename,
         FIELDS[field].kind === "list" ? removeButton(field, v, busy) : null),
      nameAlbums(field, v));
  });
}

async function namesPage() {
  const which = nameView.field;
  const [o, d] = await Promise.all([api("GET", "/api/music"),
                                    api("GET", `/api/music/names?field=${which}`)]);
  const busy = Boolean(o.busy);
  const names = d.names.rows;
  const list = el("ul", { class: "fold-list" });
  const count = el("span", { class: "count" });
  const more = el("button", { class: "btn", type: "button" }, "Show more");
  let limit = LIST_STEP;
  const show = () => {
    const q = nameView.q.trim().toLowerCase();
    const shown = names.filter((v) => !q || v.name.toLowerCase().includes(q));
    const by = nameView.sort;
    if (by !== "name") shown.sort((a, b) => b[by] - a[by]); /* stable: by name within */
    count.textContent = shown.length === names.length ? names.length
                                                      : `${shown.length} of ${names.length}`;
    list.replaceChildren(...shown.slice(0, limit).map((v) => nameItem(which, v, busy)));
    more.hidden = shown.length <= limit;
  };
  more.addEventListener("click", () => {
    limit += LIST_STEP;
    show();
  });
  const search = el("input", { type: "search", value: nameView.q, "aria-label": "Search the names",
                               placeholder: "Search the names" });
  search.addEventListener("input", () => {
    nameView.q = search.value;
    limit = LIST_STEP;
    show();
  });
  const fieldPicker = dropdown({
    label: "Names of",
    options: NAME_FIELDS.map(([value, label]) => ({ value, label })),
    value: which,
    onchange: (v) => {
      nameView.field = v;
      refresh();
    },
  });
  const sortPicker = dropdown({
    label: "Order",
    options: NAME_SORTS.map(([value, label]) => ({ value, label })),
    value: nameView.sort,
    onchange: (v) => {
      nameView.sort = v;
      limit = LIST_STEP;
      show();
    },
  });
  show();
  const label = NAME_FIELDS.find(([f]) => f === which)[1];
  return shell("names", o,
    el("section", { class: "card stack" },
      el("h2", {}, "Names"),
      el("p", {}, "Every artist, album artist, composer and genre, by the tags with the " +
                  "pending changes, with how many tracks and albums have it. Open one to " +
                  "rename it or see its albums."),
      el("p", { class: "muted" }, "Rename (and Remove, for genres and composers) queues the " +
                                  "change on every track that has the name, as one batch, like " +
                                  "any edit; a track whose other values break the rules is left " +
                                  "alone, and so is one Remove would leave without a composer."),
      busy ? el("p", { class: "warn" }, `${busyText(o)} Names can be changed when it is done.`)
           : null,
      el("div", { class: "filter-fields" },
        field("Names of", fieldPicker), field("Order", sortPicker), field("Search", search)),
      d.names.more ? el("p", { class: "warn" }, `Only the first ${names.length} names are listed.`)
                   : null),
    el("section", { class: "section" },
      el("header", {}, el("h2", {}, `${label} `, count)),
      names.length ? [list, el("div", { class: "actions" }, more)]
                   : el("p", { class: "empty" }, "None yet. Scan the library.")));
}

/* ---- duplicates ---------------------------------------------------------- */

/* The lists of GET /api/music/duplicates: group, list, label, what a row is
 * (a track, an album, or a name of that field). */
const DUPLICATE_LISTS = [
  ["tracks", "trackid", "Tracks: same MusicBrainz track ID", "track"],
  ["tracks", "isrc", "Tracks: same ISRC", "track"],
  ["tracks", "title", "Tracks: same artist and title", "track"],
  ["albums", "albumid", "Albums: same MusicBrainz album ID", "album"],
  ["albums", "barcode", "Albums: same barcode", "album"],
  ["albums", "name", "Albums: same album and album artist", "album"],
  ["albums", "title", "Albums: same album, other album artist", "album"],
  ["names", "artist", "Artists", "artist"],
  ["names", "albumartist", "Album artists", "albumartist"],
  ["names", "composer", "Composers", "composer"],
  ["names", "genre", "Genres", "genre"],
];

/* The list shown; kept while the page is drawn again. */
let duplicateList = null;

/* Copies text to the clipboard (what: what it is, for the status line).
 * Over plain HTTP the browser has no clipboard API: a selected text area
 * is copied instead. If that fails too, the status line shows the text. */
async function copyText(text, what) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const back = document.activeElement;
      const area = el("textarea", { class: "offscreen", readonly: true, "aria-hidden": "true" });
      area.value = text;
      document.body.append(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      if (back) back.focus();
      if (!ok) throw new Error("copy refused");
    }
    setStatus(`Copied the ${what}: ${text}`);
  } catch {
    setStatus(`Could not copy; the ${what} is: ${text}`, true);
  }
}

/* A list's rows as groups (rows that share a key are together). When the
 * list was cut its last group may be too: it is left out. */
function duplicateGroups(section) {
  const groups = [];
  for (const r of section.rows) {
    const last = groups[groups.length - 1];
    if (last && last[0].key === r.key) last.push(r);
    else groups.push([r]);
  }
  if (section.more && groups.length > 1) groups.pop();
  return groups;
}

/* One possible duplicate (a track or an album): what it is, where it is,
 * Copy and Open album. */
function duplicateItem(title, facts, path, what, id) {
  return el("div", { class: "dupe" },
    el("div", { class: "dupe-text" },
      el("strong", {}, title),
      el("p", { class: "muted" }, facts),
      el("p", { class: "path small" }, relative(path))),
    el("div", { class: "actions" },
      el("button", { class: "btn", type: "button", onclick: () => copyText(path, what) },
         `Copy ${what}`),
      navButton("Open album", `#/album/${id}`)));
}

function trackGroup(group) {
  return el("li", { class: "card stack" },
    group.map((t) => duplicateItem(t.title ?? "No title",
      `${t.artist ?? "No artist"} · ${t.album ?? "No album"} · ${t.albumartist ?? "No album artist"}`,
      t.path, "path", t.id)));
}

function albumGroup(group) {
  return el("li", { class: "card stack" },
    group.map((a) => duplicateItem(a.album ?? "No album name",
      `${a.albumartist ?? "No album artist"} · ${plural(a.tracks, "track", "tracks")}`,
      a.folder, "folder", a.id)));
}

/* The result of a merge for the status line. */
function mergeText(r) {
  const parts = [];
  if (r.queued) parts.push(`Queued: ${plural(r.queued, "change", "changes")} (save them from the albums or Unsaved)`);
  if (r.dropped) parts.push(`${plural(r.dropped, "track is", "tracks are")} back to the files' value`);
  if (r.skipped) {
    parts.push(`${plural(r.skipped, "track was", "tracks were")} left alone: another of its ` +
               "values breaks the rules; fix it in the album");
  }
  return parts.length ? parts.join(". ") : "Nothing to change";
}

/* Changes every other name of the group to into, on every track. */
function mergeButton(field, into, others, disabled) {
  const names = others.map((v) => `"${v.value}"`).join(", ");
  const tracks = others.reduce((n, v) => n + v.tracks, 0);
  const button = el("button", {
    class: "btn go", type: "button", disabled,
    "aria-label": `Change ${names} to "${into.value}"`,
    onclick: async () => {
      if (!sure(`Change ${names} to "${into.value}" on ${plural(tracks, "track", "tracks")}? ` +
                "The changes are queued; nothing is written until you write them.")) return;
      button.disabled = true;
      try {
        const r = await api("POST", "/api/music/merge",
                            { field, from: others.map((v) => v.value), to: into.value });
        valueCache.clear();
        setStatus(mergeText(r));
        refresh();
      } catch (err) {
        handleError(err);
        button.disabled = false;
      }
    },
  }, "Use this one");
  return button;
}

/* A group of spellings of one name, each with its tracks and Use this one
 * (unless the name breaks the rules, or a service runs). */
function nameGroup(field, group, busy) {
  return el("li", { class: "card stack" },
    group.map((v) => {
      const bad = problem(field, FIELDS[field].kind === "list" ? [v.value] : v.value);
      return el("div", { class: "dupe" },
        el("div", { class: "dupe-text" },
          el("strong", { class: "path" }, v.value),
          el("p", { class: bad ? "differs-text small" : "muted" },
             bad ? `Breaks the rules: ${bad}` : plural(v.tracks, "track", "tracks"))),
        el("div", { class: "actions" },
          mergeButton(field, v, group.filter((x) => x !== v), busy || Boolean(bad))));
    }));
}

async function duplicatesPage() {
  const [o, d] = await Promise.all([api("GET", "/api/music"), api("GET", "/api/music/duplicates")]);
  musicRoot = o.root || "";
  const lists = DUPLICATE_LISTS.map(([group, name, label, kind]) => {
    const section = d[group][name];
    return { key: `${group}/${name}`, label, kind, more: section.more,
             groups: duplicateGroups(section) };
  });
  if (!lists.some((l) => l.key === duplicateList)) {
    duplicateList = (lists.find((l) => l.groups.length) || lists[0]).key;
  }
  const body = el("div", { class: "stack" });
  const show = () => {
    const l = lists.find((x) => x.key === duplicateList);
    const card = (g) => (l.kind === "track" ? trackGroup(g)
                         : l.kind === "album" ? albumGroup(g)
                         : nameGroup(l.kind, g, Boolean(o.busy)));
    body.replaceChildren(...[
      l.more ? el("p", { class: "warn" },
                  `Only the first ${plural(l.groups.length, "group is", "groups are")} listed: ` +
                  "deal with these, then look again.") : null,
      l.groups.length ? el("ul", { class: "list cols" }, l.groups.map(card))
                      : el("p", { class: "empty" }, "None found."),
    ].filter(Boolean));
  };
  /* Each list as a chip with its count; the empty ones dimmed. */
  const chips = lists.map((l) => {
    const chip = el("button", {
      type: "button", class: l.groups.length ? "dupe-chip" : "dupe-chip none",
      "aria-pressed": String(l.key === duplicateList),
    }, `${l.label} `, el("span", { class: "count" }, `${l.groups.length}${l.more ? "+" : ""}`));
    chip.addEventListener("click", () => {
      duplicateList = l.key;
      chips.forEach((c) => c.setAttribute("aria-pressed", String(c === chip)));
      show();
    });
    return chip;
  });
  const found = lists.reduce((n, l) => n + l.groups.length, 0);
  show();
  return shell("duplicates", o,
    el("section", { class: "card stack" },
      el("h2", {}, "Duplicates"),
      el("p", {}, "Possible duplicates, by the tags with the pending changes. Names are the " +
                  "same when they differ only in case, accents, punctuation and spaces, a " +
                  "leading \"The\", or & for \"and\". An album here is the tracks of one album " +
                  "and album artist in one folder."),
      el("p", { class: "muted" }, "Nothing here removes a file: copy a track's path or an " +
                                  "album's folder and deal with the files yourself. Use this " +
                                  "one queues the change of the other spellings on every track, " +
                                  "like any edit."),
      o.busy ? el("p", { class: "warn" }, `${busyText(o)} Names can be merged when it is done.`)
             : null,
      el("p", { class: found ? "" : "all-done" },
         found ? `${plural(found, "group", "groups")} of possible duplicates.`
               : "No duplicates found in the library."),
      el("div", { class: "dupe-chips", role: "group", "aria-label": "Duplicates to show" }, chips)),
    body);
}

/* ---- fixes --------------------------------------------------------------- */

const MB_ALBUMS = 10;  /* albums one MusicBrainz run looks up (the service's) */
const MB_GENRES = 5;   /* genres taken from MusicBrainz's votes, at most */
const DELIMITERS = [[",", "Comma ,"], [";", "Semicolon ;"], [":", "Colon :"]];
let splitDelimiter = ",";
/* Each fix's last preview or result, {dry, r}, shown while the app is open. */
const fixResults = {};

/* One album a fix changes: its names, how many tracks, the new value. */
function fixChange(c) {
  const v = fromStored("genre", c.value); /* both fixes set lists */
  return el("li", { class: "dupe" },
    el("div", { class: "dupe-text" },
      el("strong", {}, c.album ?? "No album name"),
      el("p", { class: "muted" }, c.albumartist ?? "No album artist"),
      el("p", { class: "small" }, `${plural(c.tracks, "track", "tracks")} → `,
         el("span", { class: "edited-text" }, Array.isArray(v) ? v.join("; ") : String(v)))),
    el("div", { class: "actions" }, navButton("Open album", `#/album/${c.track}`)));
}

/* A fix's last preview (dry) or result: what it changes, Queue after a
 * preview, the albums it leaves alone (why). */
function fixResult(last, why, queue) {
  const { dry, r } = last;
  const what = `${plural(r.queued, "track", "tracks")} in ${plural(r.albums, "album", "albums")}`;
  return el("div", { class: "stack fix-result" },
    el("p", {}, !r.albums ? "No album needs it."
              : dry ? `It would change ${what}. Nothing is queued yet.`
                    : `Queued: ${what}. Save them from the albums, or all at once from Unsaved.`),
    el("div", { class: "actions" },
      dry && r.albums ? queue : null,
      !dry && r.albums ? navButton("Unsaved", "#/changes") : null),
    r.changes.length
      ? el("ul", { class: "fold-list" }, foldGroup(
          `${dry ? "What it would change" : "What it changed"} (${r.albums})`,
          () => el("div", { class: "stack" },
            steppedList("list", r.changes, fixChange),
            r.albums > r.changes.length
              ? el("p", { class: "muted small" }, `Only the first ${r.changes.length} are listed.`)
              : null)))
      : null,
    r.skipped ? el("p", { class: "differs-text small" },
                   `${plural(r.skipped, "album is", "albums are")} left alone: ${why}`) : null,
    r.left_alone.length
      ? el("ul", { class: "fold-list" }, foldGroup(`Left alone (${r.skipped})`,
          () => el("ul", { class: "list" }, r.left_alone.map((a) => el("li", { class: "dupe" },
            el("div", { class: "dupe-text" },
              el("strong", {}, a.album ?? "No album name"),
              el("p", { class: "muted" }, a.albumartist ?? "No album artist")),
            el("div", { class: "actions" }, navButton("Open album", `#/album/${a.track}`)))))))
      : null);
}

/*
 * A fix over every album that needs it: what it does, its controls,
 * Preview (a dry run: what it would change), then Queue (the changes are
 * queued like any edit; nothing is written), and its last result.
 */
function fixSection(key, title, about, controls, path, body, busy, why) {
  const run = async (dry, button) => {
    button.disabled = true;
    try {
      fixResults[key] = { dry, r: await api("POST", path, { ...body(), dry }) };
      if (!dry) valueCache.clear();
      refresh();
    } catch (err) {
      handleError(err);
      button.disabled = false;
    }
  };
  const preview = el("button", { class: "btn go", type: "button", disabled: busy },
                     "Preview");
  preview.addEventListener("click", () => run(true, preview));
  const last = fixResults[key];
  const queue = last && last.dry && last.r.albums
    ? el("button", { class: "btn go", type: "button", disabled: busy },
         `Queue for ${plural(last.r.albums, "album", "albums")}`)
    : null;
  if (queue) queue.addEventListener("click", () => run(false, queue));
  return el("section", { class: "card stack" },
    el("h2", {}, title),
    el("p", {}, about),
    controls,
    last && last.dry ? null : el("div", { class: "actions" }, preview),
    last ? fixResult(last, why, queue) : null);
}

const LOOKUP_STATE = { queued: "Genres proposed", none: "No genres", not_found: "Not on MusicBrainz",
                       failed: "Failed", skipped: "Skipped" };
const SEARCH_STATE = { queued: "Id proposed", unsure: "No sure match",
                       not_found: "Not on MusicBrainz", failed: "Failed", skipped: "Skipped" };

/* One MusicBrainz lookup or search (states names its states): the album,
 * what was found (lines). Rose failed, peach nothing found. */
function mbItem(l, states, ...lines) {
  const tone = l.state === "failed" ? "late" : l.state === "queued" || l.state === "skipped"
                                      ? "" : "today";
  return el("li", { class: "card stack history" },
    el("header", {},
      el("span", { class: tone ? `due ${tone}` : "muted" }, states[l.state] || l.state),
      el("span", { class: "muted" }, showTime(l.looked))),
    el("strong", {}, l.album ?? "No album name"),
    el("p", { class: "muted" }, l.albumartist ?? "No album artist"),
    ...lines,
    l.note ? el("p", { class: "note" }, l.note) : null,
    el("div", { class: "actions" }, navButton("Open album", `#/album/${l.track}`)));
}

/*
 * One job of the MusicBrainz service (what: ids or genres): a section
 * that starts it with the password, and its lookups so far (list, each
 * shown by item). While the service runs, only the first section says so
 * and checks back (watch).
 */
function musicbrainzSection(mb, what, title, about, button, list, item, watch) {
  const status = el("p", {}, mb.running ? "The MusicBrainz service is running…" : "");
  if (mb.running && watch) watchRunning("/api/music/musicbrainz", status,
                                        "MusicBrainz finished: see what it proposes in the Inbox");
  const start = passwordForm("/api/music/musicbrainz/start", { what },
    `Looks up the next ${plural(MB_ALBUMS, "album", "albums")} on musicbrainz.org now.`,
    button, "The MusicBrainz service is running");
  return el("section", { class: "card stack" },
    el("h2", {}, title),
    el("p", {}, about),
    status,
    mb.running ? null : el("div", { class: "actions" },
      el("button", { class: "btn", type: "button", onclick: () => start.open() }, `${button}…`)),
    start,
    list.length
      ? el("ul", { class: "fold-list" },
          foldGroup(`Looked up (${list.length})`,
                    () => el("ul", { class: "list cols" }, list.map(item))))
      : el("p", { class: "muted" }, "Nothing looked up yet."));
}

/* The last dry run of the clean-up of stray tags, shown while the app is
 * open. */
let strayDryRun = null;

/* One album of the clean-up of stray tags: names, stray tags, why it is
 * left alone (if it is), and Open album. */
function strayItem(a) {
  return el("li", { class: "dupe" },
    el("div", { class: "dupe-text" },
      el("strong", {}, a.album ?? "No album name"),
      el("p", { class: "muted" }, a.albumartist ?? "No album artist"),
      el("p", { class: "small" }, `${plural(a.tracks, "track", "tracks")}: ${a.strays}`),
      a.why ? el("p", { class: "differs-text small" }, a.why) : null),
    el("div", { class: "actions" }, navButton("Open album", `#/album/${a.track}`)));
}

/* What the dry run found: the albums the clean-up takes, those it leaves
 * alone. */
function strayDryRunResult(r) {
  const more = (n, list) => (n > list.length
    ? el("p", { class: "muted small" }, `Only the first ${list.length} are listed.`) : null);
  return el("div", { class: "stack" },
    el("p", {}, r.count
      ? `The clean-up would remove the stray tags of ${plural(r.tracks, "track", "tracks")} ` +
        `in ${plural(r.count, "album", "albums")}.`
      : "No album to clean up."),
    r.count ? el("ul", { class: "list" }, r.albums.map(strayItem)) : null,
    more(r.count, r.albums),
    r.left_count ? el("p", { class: "differs-text small" },
                      `${plural(r.left_count, "album with stray tags is", "albums with stray " +
                                "tags are")} left alone:`) : null,
    r.left_count ? el("ul", { class: "list" }, r.left_alone.map(strayItem)) : null,
    more(r.left_count, r.left_alone));
}

/* The clean-up of stray tags: a dry run that lists the albums, and the
 * run that queues the removal for all of them. */
function straysFix(busy) {
  const dry = el("button", {
    class: "btn", type: "button",
    onclick: async () => {
      dry.disabled = true;
      try {
        strayDryRun = await api("GET", "/api/music/strays");
        delete fixResults.strays;
        refresh();
      } catch (err) {
        handleError(err);
        dry.disabled = false;
      }
    },
  }, "Dry run");
  const run = el("button", {
    class: "btn go", type: "button", disabled: busy,
    onclick: async () => {
      if (!sure("Remove the stray tags of every album whose tags are all valid and written? " +
                "The changes are queued; nothing is written until you write them.")) return;
      run.disabled = true;
      try {
        fixResults.strays = await api("POST", "/api/music/fix/strays", {});
        strayDryRun = null;
        valueCache.clear();
        refresh();
      } catch (err) {
        handleError(err);
        run.disabled = false;
      }
    },
  }, "Clean up");
  const r = fixResults.strays;
  return el("section", { class: "card stack" },
    el("h2", {}, "Clean up stray tags"),
    el("p", {}, STRAYS_ABOUT),
    el("p", {}, "The clean-up goes through every album whose files have stray tags and " +
                "removes them, so the files hold only the tags nylm shows. It only takes an " +
                "album whose tags are all valid (nothing missing or invalid) and written (no " +
                "pending change); the others are left alone. Dry run lists the albums without " +
                "changing anything; Clean up queues the removal for all of them, to write " +
                "from the albums or Unsaved. The stray tags are found by the scan."),
    el("div", { class: "actions" }, dry, run),
    strayDryRun ? strayDryRunResult(strayDryRun) : null,
    r ? el("div", { class: "stack" },
          el("p", {}, r.albums
            ? `Queued the removal for ${plural(r.queued, "track", "tracks")} in ` +
              `${plural(r.albums, "album", "albums")}: save them from the albums or Unsaved.`
            : "No album to clean up."),
          r.left_alone ? el("p", { class: "differs-text small" },
                            `${plural(r.left_alone, "album was", "albums were")} left alone: ` +
                            "a track has a pending change or a missing or invalid tag. Dry " +
                            "run says which.") : null,
          r.albums ? el("div", { class: "actions" }, navButton("Unsaved", "#/changes")) : null)
      : null);
}

async function fixesPage() {
  const [o, mb] = await Promise.all([api("GET", "/api/music"),
                                     api("GET", "/api/music/musicbrainz")]);
  const busy = Boolean(o.busy);
  const picker = dropdown({
    label: "Delimiter",
    options: DELIMITERS.map(([value, label]) => ({ value, label })),
    value: splitDelimiter,
    onchange: (v) => {
      splitDelimiter = v;
      if (fixResults.split) {
        delete fixResults.split; /* its preview was for the other delimiter */
        refresh();
      }
    },
  });
  return shell("fixes", o,
    el("section", { class: "card stack" },
      el("h2", {}, "Fixes"),
      el("p", {}, "Each fix goes over every album that needs it, by the tags with the unsaved " +
                  "changes. Preview shows what it would change; Queue keeps the changes like " +
                  "any edit, to save from the albums, or all at once from Unsaved (with your " +
                  "password)."),
      busy ? el("p", { class: "warn" }, `${busyText(o)} Fixes can run when it is done.`) : null),
    fixSection("split", "Split genres",
      "A genre that holds the delimiter becomes several genres: each part without spaces at " +
      "its ends, in lowercase (\"Rock, Pop Rock\" becomes rock and pop rock). Genres without " +
      "it stay as they are. An album whose genres would then break the rules is left alone.",
      field("Delimiter", picker),
      "/api/music/fix/split-genres", () => ({ delimiter: splitDelimiter }), busy,
      "a genre would break the rules (fix it in the album)."),
    fixSection("composers", "Composer from the album artist",
      "Each track without a composer gets its album artist as the composer. Compilations " +
      "are not changed; an album without an album artist is left alone.",
      null,
      "/api/music/fix/composers", () => ({}), busy,
      "a track has no album artist, or it breaks the rules (fix it in the album)."),
    musicbrainzSection(mb, "ids", "Album ids from MusicBrainz",
      `Searches MusicBrainz for the next ${MB_ALBUMS} albums without a valid MusicBrainz album ` +
      "id (the newest first), by album and album artist. Only a release with exactly these " +
      "names is taken (case, punctuation and a leading \"The\" aside; an Official one " +
      "first); its id is proposed in the Inbox, to accept or dismiss. Each album is searched " +
      "once by its names; a failed search is tried again next time. It also runs every night.",
      `Find ids for ${MB_ALBUMS} albums`, mb.searches,
      (l) => mbItem(l, SEARCH_STATE, l.mbid ? el("p", {}, l.mbid) : null), true),
    musicbrainzSection(mb, "genres", "Genres from MusicBrainz",
      `Looks up the next ${MB_ALBUMS} albums without a genre whose tracks share one ` +
      "MusicBrainz album id (an accepted one counts): the genres MusicBrainz's users voted for the " +
      `release group (else the release), the ${MB_GENRES} with the most votes that fit the ` +
      "rules, and up to 3 languages of the lyrics (\"spanish\", \"instrumental\"; else the " +
      "release's language; none when the votes already say instrumental), proposed in the " +
      "Inbox for the tracks without a genre. Each album is looked up once; a failed lookup " +
      "is tried again next time. It also runs every night.",
      `Look up genres for ${MB_ALBUMS} albums`, mb.lookups,
      (l) => mbItem(l, LOOKUP_STATE, l.genres.length ? el("p", {}, l.genres.join("; ")) : null),
      false),
    straysFix(busy));
}

/* ---- info ---------------------------------------------------------------- */

const STATE_TEXT = { done: "Done", warning: "Done, with a warning", failed: "Failed" };

/* A written value for people: a cover as thumbnails (many: the stored
 * value is a JSON list of hashes, else one hash), "(none)" for nothing,
 * else the value. */
function writtenValue(field, stored, many) {
  if (field === COVER_FIELD) {
    let hashes = [stored];
    if (many) {
      try {
        hashes = JSON.parse(stored);
      } catch (err) {
        hashes = [];
      }
    }
    return thumbList(hashes, "Cover");
  }
  const v = fromStored(field, stored);
  return v === "" || (Array.isArray(v) && !v.length) ? "(none)" : showValue(field, v);
}

/* One written (or failed) change, in its track's group: the value it
 * replaced (old, when known), the new one. Red failed, amber warning. */
function historyItem(c) {
  const tone = c.state === "failed" ? "late" : c.state === "warning" ? "today" : "";
  const d = new Date(c.finished * 1000);
  const known = c.old != null && c.state !== "failed" && c.field !== STRAYS_FIELD;
  return el("li", { class: "stack history" },
    el("header", {},
      el("span", { class: tone ? `due ${tone}` : "muted" }, STATE_TEXT[c.state] || c.state),
      el("span", { class: "muted" }, c.finished ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}` : "—")),
    el("p", { class: "was" },
      el("span", { class: "muted" }, `${fieldLabel(c.field)}: `),
      known ? el("span", { class: "old" }, writtenValue(c.field, c.old, true)) : null,
      known ? el("span", { class: "muted" }, " → ") : null,
      c.field === STRAYS_FIELD ? "removed" : writtenValue(c.field, c.value, false)),
    c.note ? el("p", { class: "note" }, c.note) : null);
}

/* Whether Undo can bring back anything of these written changes: a tag
 * (not a cover or the stray tags) written with the value it replaced. */
function undoable(changes) {
  return changes.some((c) => c.run != null && c.old != null && c.state !== "failed" &&
                             c.field !== COVER_FIELD && c.field !== STRAYS_FIELD);
}

/* Undo of write run for the album of track: the replaced values are
 * queued (nothing is written), then the album opens to save them. */
function undoButton(run, track) {
  const button = el("button", { class: "btn", type: "button" }, "Undo…");
  button.addEventListener("click", async () => {
    if (!sure("Put back the values this save replaced? They are kept as unsaved changes; " +
              "nothing is written until you save them.")) return;
    button.disabled = true;
    try {
      const r = await api("POST", "/api/music/undo", { run, track });
      setStatus((r.queued ? `Undo: ${plural(r.queued, "change", "changes")} to save`
                          : "Nothing to put back") +
                (r.skipped ? ` (${r.skipped} left: changed since, or already unsaved)` : ""));
      valueCache.clear();
      go(`#/album/${track}`);
    } catch (err) {
      handleError(err);
      button.disabled = false;
    }
  });
  return button;
}

/* list grouped by key(item) in the order the keys first come: [[key,
 * items]]. */
function groupBy(list, key) {
  const groups = new Map();
  for (const item of list) {
    const k = key(item);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(item);
  }
  return [...groups];
}

/* A group of written changes that opens and closes (foldGroup): the label,
 * how many changes and how many failed or warned. */
function historyGroup(label, changes, content) {
  const failed = changes.filter((c) => c.state === "failed").length;
  const warned = changes.filter((c) => c.state === "warning").length;
  return foldGroup([
    el("span", { class: "fold-label" }, label), " ",
    el("span", { class: "count" }, String(changes.length)),
    failed ? el("span", { class: "due late" }, ` ${failed} failed`) : null,
    warned ? el("span", { class: "due today" }, ` ${warned} warned`) : null,
  ], content);
}

/* The written changes by write (by day before nylm numbered them), then
 * album (with Undo), then track; each opens and closes. A track a scan
 * removed is in "No longer in the library". */
function historyList(history) {
  const day = (c) => {
    if (c.run != null) return `run ${c.run}`;
    if (!c.finished) return "—";
    const d = new Date(c.finished * 1000);
    return showDate(isoDate(d.getFullYear(), d.getMonth() + 1, d.getDate()));
  };
  const when = (key, changes) => (changes[0].run != null
    ? `Saved ${showTime(Math.min(...changes.map((c) => c.finished || Infinity)))}` : key);
  const album = (c) => (c.track == null ? "" : JSON.stringify([c.album, c.albumartist]));
  const tracks = (list) => el("ul", { class: "fold-list" },
    groupBy(list, (c) => c.track).map(([track, changes]) => historyGroup(
      track == null ? "Removed tracks" : changes[0].title ?? relative(changes[0].path), changes,
      () => el("div", { class: "stack" },
        track == null ? null : el("div", { class: "path muted small" }, relative(changes[0].path)),
        el("ul", { class: "fold-list" }, changes.map(historyItem))))));
  const albums = (list) => el("ul", { class: "fold-list" },
    groupBy(list, album).map(([key, changes]) => historyGroup(
      key === "" ? "No longer in the library"
                 : `${changes[0].album ?? "No album name"} · ${changes[0].albumartist ?? "No album artist"}`,
      changes, () => el("div", { class: "stack" },
        key !== "" && undoable(changes)
          ? el("div", { class: "actions" }, undoButton(changes[0].run, changes[0].track))
          : null,
        tracks(changes)))));
  return el("ul", { class: "fold-list" },
    groupBy(history, day).map(([d, changes]) =>
      historyGroup(when(d, changes), changes, () => albums(changes))));
}

const RULES = [
  "Every track needs: title, album, artist, album artist, track and disc number, date, " +
    "at least one composer, and compilation. Genres may be left out.",
  "Text: UTF-8 without control characters, at most 500 bytes per value.",
  "Track and disc number: X/Y, two positive whole numbers, X at most Y (3/12). A track with " +
    "an invalid track number is not written; a missing or invalid disc number is written as 1/1.",
  "Date: the year, a positive whole number. BPM: a positive whole number.",
  "Genres: lowercase a-z, 0-9, -, & and /, words with one space between them (pop rock, " +
    "r&b), as many as needed, in order.",
  "Composers: as many as needed, in order.",
  "Compilation: yes or no (1 or 0).",
  "Titlesort, albumsort, artistsort, albumartistsort and composersort are written with " +
    "their tag (composersort: the composers joined by \"; \"), cut to 500 bytes if longer.",
  "Cover: a picture chosen here is scaled to at most 1200 pixels and sent as a JPEG of at " +
    "most 700 KiB. It must decode completely when written; then it is each track's only " +
    "picture, as the front cover.",
];

/* An SVG element, like el(). */
function svg(tag, attrs, ...children) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs || {})) node.setAttribute(key, value);
  node.append(...children.flat().filter((c) => c != null)
                 .map((c) => (c instanceof Node ? c : document.createTextNode(String(c)))));
  return node;
}

function percent(n, total) {
  const p = (100 * n) / total;
  return p < 1 ? "<1%" : `${Math.round(p)}%`;
}

/* The genres as a donut: the largest GENRE_SLICES, the rest as "other";
 * a legend beside it, and every genre in a table on demand. */
function genreChart(genres) {
  if (!genres.length) return el("p", { class: "muted" }, "No genres yet.");
  const total = genres.reduce((n, g) => n + g.albums, 0);
  const slices = genres.slice(0, GENRE_SLICES).map((g, i) => ({ ...g, color: `c${i}` }));
  const rest = genres.slice(GENRE_SLICES).reduce((n, g) => n + g.albums, 0);
  if (rest) slices.push({ genre: `other (${genres.length - GENRE_SLICES})`, albums: rest, color: "other" });
  let start = 0;
  const rings = slices.map((s) => {
    const share = (100 * s.albums) / total;
    const ring = svg("circle", { class: `slice ${s.color}`, cx: 50, cy: 50, r: 38, pathLength: 100,
                                 "stroke-dasharray": `${share} ${100 - share}`,
                                 "stroke-dashoffset": String(-start) },
                     svg("title", {}, `${s.genre}: ${plural(s.albums, "album", "albums")}`));
    start += share;
    return ring;
  });
  const table = el("div", { class: "grid-wrap", hidden: true },
    el("table", { class: "grid" },
      el("thead", {}, el("tr", {},
        el("th", { scope: "col" }, "Genre"), el("th", { scope: "col", class: "num" }, "Albums"))),
      el("tbody", {}, genres.map((g) => el("tr", {},
        el("td", {}, g.genre), el("td", { class: "num" }, String(g.albums)))))));
  const toggle = el("button", { class: "btn", type: "button", onclick: () => {
    table.hidden = !table.hidden;
    toggle.textContent = table.hidden ? `Show all ${genres.length} genres` : "Hide the genres";
  } }, `Show all ${genres.length} genres`);
  return el("div", { class: "stack" },
    el("p", { class: "muted small" },
       "Albums by genre; an album with several genres counts for each."),
    el("div", { class: "donut-chart" },
      svg("svg", { viewBox: "0 0 100 100", class: "donut", role: "img",
                   "aria-label": "Albums by genre" },
        svg("g", { transform: "rotate(-90 50 50)" }, rings)),
      el("ul", { class: "chart-legend" }, slices.map((s) => el("li", {},
        el("span", { class: `swatch ${s.color}` }),
        el("span", { class: "legend-name" }, s.genre),
        el("span", { class: "muted nowrap" }, `${s.albums} · ${percent(s.albums, total)}`))))),
    el("div", { class: "actions" }, toggle),
    table);
}

/* Albums per year: a bar for every year from the first to the last (a
 * date counts by its first four digits), scrolling sideways. */
function yearChart(dates) {
  const years = new Map();
  let undated = 0;
  for (const d of dates) {
    const m = /^(\d{4})/.exec(d.date);
    if (m) years.set(Number(m[1]), (years.get(Number(m[1])) || 0) + d.albums);
    else undated += d.albums;
  }
  if (!years.size) return el("p", { class: "muted" }, "No years yet.");
  const first = Math.min(...years.keys());
  const last = Math.max(...years.keys());
  const most = Math.max(...years.values());
  const W = YEAR_BAR, H = 120, AXIS = 16;
  const bars = [], labels = [];
  for (let y = first; y <= last; y++) {
    const x = (y - first) * W;
    const n = years.get(y) || 0;
    if (n) {
      const h = Math.max(1, Math.round((H * n) / most));
      bars.push(svg("rect", { class: "bar", x: x + 1, y: H - h, width: W - 2, height: h },
                    svg("title", {}, `${y}: ${plural(n, "album", "albums")}`)));
    }
    if (y % 10 === 0) {
      labels.push(svg("line", { class: "tick", x1: x, x2: x, y1: H, y2: H + 4 }),
                  svg("text", { class: "tick-label", x, y: H + AXIS - 2 }, String(y)));
    }
  }
  const width = (last - first + 1) * W;
  return el("div", { class: "stack" },
    el("p", { class: "muted small" },
       `Albums by year, ${first} to ${last}; the most in one year: ${most}.` +
       (undated ? ` ${plural(undated, "album has", "albums have")} a date that is not a year.` : "")),
    el("div", { class: "chart-scroll" },
      svg("svg", { class: "years", width: width + 30, height: H + AXIS, role: "img",
                   viewBox: `0 0 ${width + 30} ${H + AXIS}`, "aria-label": "Albums by year" },
        svg("line", { class: "axis", x1: 0, x2: width, y1: H, y2: H }), bars, labels)));
}

async function infoPage() {
  const [o, ch, charts] = await Promise.all([api("GET", "/api/music"),
                                             api("GET", "/api/music/changes"),
                                             api("GET", "/api/music/charts")]);
  musicRoot = o.root || "";
  const s = o.stats;
  return shell("info", o,
    el("section", { class: "card stack" },
      el("h2", {}, "Library"),
      el("p", { class: "path muted" }, o.root),
      el("p", {}, `${plural(s.tracks, "track", "tracks")} in ${plural(s.albums, "album", "albums")}, ` +
                  `${showSize(s.size)}.`),
      s.extensions.length
        ? el("div", { class: "grid-wrap" },
            el("table", { class: "grid" },
              el("thead", {}, el("tr", {},
                el("th", { scope: "col" }, "Type"), el("th", { scope: "col", class: "num" }, "Tracks"),
                el("th", { scope: "col", class: "num" }, "Size"))),
              el("tbody", {}, s.extensions.map((x) => el("tr", {},
                el("td", {}, x.ext), el("td", { class: "num" }, String(x.tracks)),
                el("td", { class: "num" }, showSize(x.size)))))))
        : null,
      el("p", {}, scanSummary(o.scan)),
      el("p", { class: "muted" }, othersText(o.scan))),
    el("section", { class: "card stack" }, el("h2", {}, "Genres"), genreChart(charts.genres)),
    el("section", { class: "card stack" }, el("h2", {}, "Years"), yearChart(charts.dates)),
    el("section", { class: "card stack" },
      el("h2", {}, "Rules"),
      el("ul", { class: "rules" }, RULES.map((r) => el("li", {}, r))),
      legend()),
    el("section", { class: "section" },
      el("header", {}, el("h2", {}, "Written changes ", el("span", { class: "count" }, ch.history.length))),
      ch.history.length
        ? el("div", { class: "card" }, historyList(ch.history))
        : el("p", { class: "empty" }, "Nothing written yet.")));
}


/* ---- routing ------------------------------------------------------------- */

/* ["album", "3"] -> that album, etc. Anything else goes to the inbox. */
export function route(parts) {
  const [section, rawId] = parts;
  const id = Number(rawId);
  if (section === "album" && Number.isInteger(id) && id > 0) return albumPage(id);
  const pages = { inbox: inboxPage, albums: albumsPage, changes: changesPage, tools: toolsPage,
                  names: namesPage, duplicates: duplicatesPage, fixes: fixesPage,
                  files: filesPage, info: infoPage };
  if (Object.hasOwn(pages, section) && rawId === undefined) return pages[section]();
  go("#/inbox");
  return null;
}
