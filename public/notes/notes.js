/*
 * Notes app, a module of nylm's one page (public/common.js). Sections, after #/notes:
 *   #/notes           the reminders, then the notes (found by their text);
 *                     on a wide screen the newest (or last opened) note
 *                     shows beside them
 *   #/note/ID         one note: its Markdown, ticked off in place; Edit
 *   #/new             a new note
 *
 * Everything is kept on this device first (localGet / localSet, key
 * "notes"), so the app works without the server. Each change waits in
 * state.pending until a sync (POST /api/notes/sync) sends it; the same
 * sync brings what changed elsewhere. It runs when a page is shown (soon
 * after each change), when the device is back online and when the app
 * comes back to the screen. src/api_notes.c says what happens when two
 * devices changed the same thing. The look: notes.css (paper, and its
 * night side when the device is dark).
 */

const REMINDER_MAX = 200;        /* bytes, as on the server */
const NOTE_MAX = 20000;
const CHANGES_MAX = 500;         /* changes in one sync */
const BATCH_BYTES = 900 * 1024;  /* a sync's body stays under the server's 1 MiB */
const SYNC_DELAY_MS = 1500;
const SYNC_ROUNDS = 100;         /* requests in one sync, at most */

/* ---- the data on this device ------------------------------------------ */

/*
 * {since: the last rev synced, reminders / notes: {id: the row as
 * the server sends it, without deleted}, pending: {"kind:id": {seq,
 * change}}, seq, synced: time of the last sync (ms) or null, unsynced:
 * how many changes wait}
 */
let state = null;

function emptyState() {
  return { since: 0, reminders: {}, notes: {}, pending: {}, seq: 0, synced: null, unsynced: 0 };
}

/* Notes had tags until 2026-12: what this device kept of them goes. */
function dropTags(s) {
  delete s.tags;
  for (const n of Object.values(s.notes)) delete n.tags;
  for (const [key, p] of Object.entries(s.pending)) {
    if (p.change.kind === "tag") delete s.pending[key];
    else delete p.change.tags;
  }
  return s;
}

async function loadState() {
  state = dropTags((await localGet("notes")) || emptyState());
}

async function saveState() {
  state.unsynced = Object.keys(state.pending).length;
  await localSet("notes", state);
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function utf8Length(s) {
  return new TextEncoder().encode(s).length;
}

/*
 * Text as the server takes it: tabs as four spaces, line ends as "\n" (or
 * spaces, for one line), no other control characters.
 */
function cleanText(s, multiline) {
  let t = s.replace(/\r\n?/g, "\n").replace(/\t/g, "    ");
  if (t.toWellFormed) t = t.toWellFormed();
  t = t.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
  return multiline ? t : t.replace(/\n/g, " ");
}

/* Keeps a change on this device (it waits for a sync) and shows it. */
async function record(kind, id, change) {
  state.seq++;
  state.pending[`${kind}:${id}`] = { seq: state.seq, change: { kind, id, ...change } };
  await saveState();
  refresh();
}

/* The rev a note's next change starts from: that of its waiting change,
 * or of the note as last synced (0: new). */
function noteBase(id) {
  const waiting = state.pending[`note:${id}`];
  if (waiting) return waiting.change.base;
  return state.notes[id] ? state.notes[id].rev : 0;
}

async function addReminder(text) {
  const r = { id: newId(), text, created: nowSeconds(), rev: 0 };
  state.reminders[r.id] = r;
  await record("reminder", r.id, { deleted: false, text, created: r.created });
}

async function removeReminder(id) {
  delete state.reminders[id];
  await record("reminder", id, { deleted: true });
}

/* Brings back a reminder ticked off: as a new one (the server keeps a
 * removed reminder removed), with its text and when it was made. */
async function restoreReminder(r) {
  const again = { id: newId(), text: r.text, created: r.created, rev: 0 };
  state.reminders[again.id] = again;
  await record("reminder", again.id, { deleted: false, text: r.text, created: r.created });
}

/* Saves a note: a new one (id null) or a change to one. */
async function saveNote(id, text) {
  const old = id ? state.notes[id] : null;
  const base = id ? noteBase(id) : 0;
  const t = nowSeconds();
  const note = { id: id || newId(), text, created: old ? old.created : t, updated: t,
                 rev: old ? old.rev : 0 };
  state.notes[note.id] = note;
  await record("note", note.id, { base, deleted: false, text, created: note.created,
                                  updated: t });
  return note.id;
}

async function deleteNote(id) {
  const base = noteBase(id);
  delete state.notes[id];
  await record("note", id, { base, deleted: true });
}

/* ---- sync ------------------------------------------------------------- */

let syncRun = null;    /* the sync running, if any */
let syncAgain = false; /* one more after it */
let syncTimer = null;
let firstSync = true;
let staleView = false; /* changes from elsewhere not shown yet (someone is typing) */

function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(sync, SYNC_DELAY_MS);
}

/* The waiting changes for one request, oldest first: [{key, seq, change}]. */
function nextBatch() {
  const waiting = Object.entries(state.pending).sort((a, b) => a[1].seq - b[1].seq);
  const batch = [];
  let bytes = 0;
  for (const [key, p] of waiting) {
    const size = utf8Length(JSON.stringify(p.change)) + 1;
    if (batch.length === CHANGES_MAX || (batch.length && bytes + size > BATCH_BYTES)) break;
    batch.push({ key, seq: p.seq, change: p.change });
    bytes += size;
  }
  return batch;
}

/* 1 if two rows hold the same (rev aside). */
function sameRow(a, b) {
  return Boolean(a) && JSON.stringify({ ...a, rev: 0 }) === JSON.stringify({ ...b, rev: 0 });
}

/* Takes a sync's reply in; true if what is shown changed. */
function takeReply(reply, sent) {
  for (const s of sent) {
    const waiting = state.pending[s.key];
    const rev = s.change.kind === "note" ? reply.applied[s.change.id] : undefined;
    if (waiting && waiting.seq === s.seq) {
      delete state.pending[s.key];
      if (rev !== undefined && state.notes[s.change.id]) state.notes[s.change.id].rev = rev;
    } else if (waiting && rev !== undefined) {
      /* Changed again while it was sent: the next change starts from it. */
      waiting.change.base = rev;
    }
  }
  let changed = false;
  if (reply.reset) {
    /* The server's data came back from a backup: drop what it lacks. */
    for (const kind of ["reminder", "note"]) {
      for (const id of Object.keys(state[kind + "s"])) {
        if (!state.pending[`${kind}:${id}`]) delete state[kind + "s"][id];
      }
    }
    changed = true;
  }
  for (const [kind, rows] of [["reminder", reply.reminders], ["note", reply.notes]]) {
    const local = state[kind + "s"];
    for (const { deleted, ...row } of rows) {
      if (state.pending[`${kind}:${row.id}`]) continue; /* this device's change goes first */
      if (deleted) {
        changed = changed || Boolean(local[row.id]);
        delete local[row.id];
      } else {
        changed = changed || !sameRow(local[row.id], row);
        local[row.id] = row;
      }
    }
  }
  state.since = reply.rev;
  return changed;
}

function waitingText() {
  const n = Object.keys(state.pending).length;
  return n ? ` ${plural(n, "change waits", "changes wait")} on this device.` : "";
}

/*
 * Shows what a sync brought. A field whose text is kept across redraws
 * (data-draft) gets the focus back, where it was; while someone types in
 * any other field, it waits for the next redraw.
 */
async function showChanges() {
  /* Another app shows: notes are shown again when it is opened. */
  if (currentApp !== "notes") {
    staleView = true;
    return;
  }
  const a = document.activeElement;
  const field = a && app.contains(a) && (a.tagName === "TEXTAREA" || a.tagName === "INPUT");
  if (field && !a.hasAttribute("data-draft") && a.value) {
    staleView = true;
    return;
  }
  staleView = false;
  const label = field ? a.getAttribute("aria-label") : null;
  const caret = field ? [a.selectionStart, a.selectionEnd] : null;
  await refresh();
  const again = label && [...app.querySelectorAll("[data-draft]")]
    .find((n) => n.getAttribute("aria-label") === label);
  if (again) {
    again.focus();
    if (caret[0] !== null) again.setSelectionRange(caret[0], caret[1]);
  }
}

/* Sends what waits and takes in what changed elsewhere, until both are done. */
async function sync() {
  clearTimeout(syncTimer);
  if (syncRun) {
    syncAgain = true;
    return;
  }
  let changed = false;
  syncRun = (async () => {
    for (let round = 0; round < SYNC_ROUNDS; round++) {
      const sent = nextBatch();
      const reply = await api("POST", "/api/notes/sync",
                              { since: state.since, changes: sent.map((s) => s.change) });
      changed = takeReply(reply, sent) || changed;
      if (!reply.more && !Object.keys(state.pending).length) break;
      await saveState();
    }
    state.synced = Date.now();
    await saveState();
  })();
  try {
    await syncRun;
    if (currentApp === "notes") setStatus(`Synced ${showTime(state.synced / 1000)}.${waitingText()}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 0) {
      if (currentApp === "notes") setStatus(`Offline: working on this device.${waitingText()}`);
    } else {
      handleError(err);
    }
  } finally {
    syncRun = null;
  }
  const line = app.querySelector(".sync-note");
  if (line && currentApp === "notes") line.textContent = syncText();
  if (changed || staleView) showChanges();
  if (syncAgain) {
    syncAgain = false;
    sync();
  }
}

/* ---- markdown --------------------------------------------------------- */

/* A line's **bold**, *italic*, _italic_ and `code`, as nodes. */
function inline(s) {
  const re = /`([^`]+)`|\*\*(.+?)\*\*|\*([^*\s](?:[^*]*[^*\s])?)\*|(?<!\w)_([^_\s](?:[^_]*[^_\s])?)_(?!\w)/g;
  const out = [];
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index));
    if (m[1] !== undefined) out.push(el("code", {}, m[1]));
    else if (m[2] !== undefined) out.push(el("strong", {}, inline(m[2])));
    else out.push(el("em", {}, inline(m[3] !== undefined ? m[3] : m[4])));
    last = re.lastIndex;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

/*
 * A note's text as elements, with a little Markdown: "# ", "## ", "### "
 * headings; "- " or "* " lists, "1. " numbered lists and "- [ ] " tasks
 * (ticking one calls onTask(its line number)); "> " quotes; ``` code
 * blocks ```; and in a line, what inline() knows. Everything else is
 * text as written: lines in a row are one paragraph.
 */
function markdown(text, onTask) {
  const lines = text.split("\n");
  const out = [];
  let block = null; /* {type, node}: the list, quote or paragraph lines join */
  const into = (type, make) => {
    if (!block || block.type !== type) {
      block = { type, node: make() };
      out.push(block.node);
      return true;
    }
    return false;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if (/^```/.test(line)) {
      const code = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) code.push(lines[i]);
      out.push(el("pre", {}, el("code", {}, code.join("\n"))));
      block = null;
    } else if ((m = /^(#{1,3}) +(.*)$/.exec(line))) {
      out.push(el(`h${m[1].length + 2}`, { class: "md-h" }, inline(m[2])));
      block = null;
    } else if ((m = /^\s*[-*] \[([ xX])\] ?(.*)$/.exec(line))) {
      into("task", () => el("ul", { class: "tasks" }));
      const done = m[1] !== " ";
      const at = i;
      block.node.append(el("li", { class: done ? "done" : null },
        el("label", { class: "choice" },
          el("input", { type: "checkbox", checked: done, onchange: () => onTask(at) }),
          el("span", {}, inline(m[2])))));
    } else if ((m = /^\s*[-*] (.*)$/.exec(line))) {
      into("ul", () => el("ul"));
      block.node.append(el("li", {}, inline(m[1])));
    } else if ((m = /^\s*\d{1,9}[.)] (.*)$/.exec(line))) {
      into("ol", () => el("ol"));
      block.node.append(el("li", {}, inline(m[1])));
    } else if ((m = /^> ?(.*)$/.exec(line))) {
      if (!into("quote", () => el("blockquote"))) block.node.append(el("br"));
      block.node.append(...inline(m[1]));
    } else if (!line.trim()) {
      block = null;
    } else {
      if (!into("p", () => el("p"))) block.node.append(el("br"));
      block.node.append(...inline(line));
    }
  }
  return out;
}

/* ---- shared parts ----------------------------------------------------- */

function shell(...content) {
  const page = appPage("Notes", [], null, ...content);
  page.classList.add("paper");
  return page;
}

function button(label, onclick, variant) {
  return el("button", { class: variant ? `btn ${variant}` : "btn", type: "button", onclick }, label);
}

/* Focuses the first element matching selector once the page is drawn. */
function focusLater(selector) {
  setTimeout(() => {
    const node = app.querySelector(selector);
    if (node) node.focus();
  }, 0);
}

/* A note's title: its first line without Markdown marks. */
function titleOf(note) {
  const line = note.text.split("\n").find((l) => l.trim() && !/^```/.test(l)) || "";
  return line.replace(/^\s*(#{1,3} |[-*] \[[ xX]\] ?|[-*] |\d{1,9}[.)] |> ?)/, "")
             .replace(/[*_`]/g, "").trim() || "Untitled";
}

/* What follows the title, as plain text on one line. */
function snippetOf(note) {
  const lines = note.text.split("\n");
  const first = lines.findIndex((l) => l.trim() && !/^```/.test(l));
  return lines.slice(first + 1).filter((l) => !/^```/.test(l))
    .map((l) => l.replace(/^\s*(#{1,3} |[-*] \[[ xX]\] ?|[-*] |\d{1,9}[.)] |> ?)/, "").replace(/[*_`]/g, "").trim())
    .filter(Boolean).join(" · ");
}

/* "29 Nov", or "29 Nov 2025" for another year. */
function dayOf(ts) {
  return showDate(isoDate(...(() => {
    const d = new Date(ts * 1000);
    return [d.getFullYear(), d.getMonth() + 1, d.getDate()];
  })()));
}

/* ---- reminders ------------------------------------------------------- */

const UNDO_MS = 6000;
const REMINDERS_SHOWN = 4;

/* What is being typed, kept when the page is drawn again (a sync may). */
const draft = { reminder: "" };
/* The note being written: {id: null for a new one, text}, or null. */
let editing = null;
/* Which notes are shown: those holding this text. */
const filter = { text: "" };
/* Every reminder shows (else the first REMINDERS_SHOWN). */
let allReminders = false;
/* The note shown beside the list on a wide screen. */
let lastOpen = null;

/* The bar with Undo after a reminder was ticked off. */
let undoBar = null;

function showUndo(text, undo) {
  if (undoBar) {
    clearTimeout(undoBar.timer);
    undoBar.remove();
  }
  const bar = el("div", { class: "undo-bar", role: "status" }, el("span", {}, text));
  const close = () => {
    clearTimeout(bar.timer);
    bar.remove();
    if (undoBar === bar) undoBar = null;
  };
  bar.append(button("Undo", () => {
    close();
    undo().catch(handleError);
  }, "quiet"));
  bar.timer = setTimeout(close, UNDO_MS);
  undoBar = bar;
  document.body.append(bar);
}

function remindersBox() {
  const reminders = Object.values(state.reminders)
    .sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
  const shown = allReminders ? reminders : reminders.slice(0, REMINDERS_SHOWN);
  const input = el("input", { maxlength: REMINDER_MAX, "aria-label": "New reminder",
                              "data-draft": true, placeholder: "Add a reminder",
                              value: draft.reminder,
                              oninput: () => { draft.reminder = input.value; } });
  return el("section", { class: "reminders" },
    el("h2", {}, "Reminders", el("span", { class: "count" }, String(reminders.length))),
    reminders.length ? el("ul", {}, shown.map((r) =>
      el("li", {},
        el("button", { class: "tick", type: "button", "aria-label": `Done: ${r.text}`,
                       onclick: async () => {
          try {
            await removeReminder(r.id);
            showUndo(`Done: ${r.text}`, () => restoreReminder(r));
          } catch (err) {
            handleError(err);
          }
        } }, el("span", { class: "ring", "aria-hidden": "true" }), el("span", {}, r.text)))))
      : null,
    reminders.length > REMINDERS_SHOWN
      ? button(allReminders ? "Show fewer" : `${reminders.length - REMINDERS_SHOWN} more`, () => {
          allReminders = !allReminders;
          refresh();
        }, "quiet")
      : null,
    form({ class: "reminder-add" }, async () => {
      const text = cleanText(input.value, false).trim();
      if (!text) throw invalid("Write the reminder first.");
      if (utf8Length(text) > REMINDER_MAX) {
        throw invalid(`A reminder is at most ${REMINDER_MAX} bytes.`);
      }
      draft.reminder = "";
      await addReminder(text);
      focusLater(".reminder-add input");
    }, input));
}

/* ---- the list -------------------------------------------------------- */

/* The note's text as the server takes it, or throws why not. */
function checkNote(raw) {
  const text = cleanText(raw, true).trimEnd();
  if (!text.trim()) throw invalid("Write the note first.");
  if (utf8Length(text) > NOTE_MAX) throw invalid(`A note is at most ${NOTE_MAX} bytes.`);
  return text;
}

function matches(note) {
  return !filter.text || note.text.toLowerCase().includes(filter.text.toLowerCase());
}

function sortedNotes() {
  return Object.values(state.notes)
    .sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id));
}

/* Search and New note; onchange() shows the list again. */
function filterBar(onchange) {
  const search = el("input", { type: "search", "aria-label": "Search the notes",
                               "data-draft": true,
                               placeholder: `Search ${plural(Object.keys(state.notes).length, "note", "notes")}`,
                               value: filter.text,
                               oninput: () => { filter.text = search.value; onchange(); } });
  return el("div", { class: "filters" },
    el("div", { class: "find" }, search,
      el("a", { class: "btn go", href: appHref("#/new") }, "New note")));
}

/* A line of the list: title, what follows, when. */
function listItem(note, current) {
  const waiting = state.pending[`note:${note.id}`];
  return el("li", {},
    el("a", { class: "item", href: appHref(`#/note/${note.id}`),
              "aria-current": current ? "true" : null },
      el("strong", {}, titleOf(note)),
      snippetOf(note) ? el("span", { class: "snip" }, snippetOf(note)) : null,
      el("span", { class: "meta" }, dayOf(note.updated), waiting ? " · not synced" : null)));
}

/* The left side: reminders, the filters, the notes. */
function listSide(currentId) {
  const notes = sortedNotes();
  const list = el("ul", { class: "note-list" });
  const show = () => {
    const shown = notes.filter(matches);
    list.replaceChildren(...(shown.length
      ? shown.map((n) => listItem(n, n.id === currentId))
      : [el("li", { class: "empty" }, notes.length ? "No note matches." : "No notes yet.")]));
  };
  show();
  return el("aside", { class: "side" },
    filterBar(show),
    remindersBox(),
    list,
    el("p", { class: "sync-note" }, syncText()));
}

/* When this device last synced, and what waits on it. */
function syncText() {
  return (state.synced ? `Synced ${showTime(state.synced / 1000)}.` : "Not synced yet.") +
         waitingText();
}

/* ---- one note -------------------------------------------------------- */

/* Ticks or unticks the task on line `line` of a note. */
async function toggleTask(note, line) {
  const lines = note.text.split("\n");
  lines[line] = lines[line].replace(/^(\s*[-*] \[)([ xX])\]/,
                                    (all, start, mark) => `${start}${mark === " " ? "x" : " "}]`);
  try {
    await saveNote(note.id, lines.join("\n"));
  } catch (err) {
    handleError(err);
  }
}

/* A note as you read it: when, Edit and Delete, its Markdown. */
function noteView(note) {
  const more = el("div", { class: "note-more", hidden: true },
    button("Delete this note", async () => {
      if (!await sure("Delete this note?", "Delete")) return;
      try {
        await deleteNote(note.id);
        setStatus("Deleted the note");
        lastOpen = null;
        go("#/notes");
      } catch (err) {
        handleError(err);
      }
    }, "danger"));
  return el("article", { class: "note" },
    el("header", { class: "note-bar" },
      el("a", { class: "back", href: appHref("#/notes") }, "‹ Notes"),
      el("span", { class: "meta" }, `Edited ${showTime(note.updated)}`,
         state.pending[`note:${note.id}`] ? " · not synced yet" : null),
      el("span", { class: "acts" },
        button("Edit", () => {
          editing = { id: note.id, text: note.text };
          refresh();
          focusLater(".editor textarea");
        }),
        button("⋯", () => { more.hidden = !more.hidden; }, "menu"))),
    more,
    el("div", { class: "md" }, markdown(note.text, (line) => toggleTask(note, line))));
}

/* The note being written (editing): its text, Done. */
function noteEditor(note) {
  const text = el("textarea", { "aria-label": "Note", "data-draft": true,
                                placeholder: "# A title\n\nWrite… **bold**, *italic*, `code`, " +
                                             "- a list, - [ ] a task, > a quote",
                                oninput: () => { editing.text = text.value; } }, editing.text);
  const leave = () => {
    editing = null;
    if (note) refresh();
    else go("#/notes");
  };
  return el("article", { class: "note" }, form({ class: "editor" }, async () => {
    const body = checkNote(text.value);
    if (note && body === note.text) {
      leave();
      return;
    }
    editing = null;
    const id = await saveNote(note ? note.id : null, body);
    lastOpen = id;
    if (!note) go(`#/note/${id}`);
  },
    el("header", { class: "note-bar" },
      el("span", { class: "meta" }, note ? "Editing" : "New note"),
      el("span", { class: "acts" },
        button("Cancel", leave),
        el("button", { class: "btn go", type: "submit" }, "Done"))),
    text));
}

/* The right side: the note asked for (id), else the last one opened or
 * the newest; null when there is none. */
function notePane(id) {
  const note = state.notes[id] || state.notes[lastOpen] || sortedNotes()[0];
  if (editing && (editing.id === null ? id === "new" : note && editing.id === note.id)) {
    return noteEditor(editing.id === null ? null : note);
  }
  if (!note) return el("article", { class: "note empty" }, el("p", {}, "No notes yet."));
  lastOpen = note.id;
  return noteView(note);
}

/* Where the list was scrolled (its side, and the page on a phone), so a
 * new drawing (a note opened, a sync) shows the same place. */
const listScroll = { side: 0, page: 0 };

/* The page: the list and a note. shown: "list" (a phone shows the list)
 * or "note" (a phone shows the note, from its top). */
function notesPage(id, shown) {
  if (id === "new" && !(editing && editing.id === null)) {
    editing = { id: null, text: "" };
    focusLater(".editor textarea");
  }
  const old = app.querySelector(".notes-layout .side");
  if (old) {
    listScroll.side = old.scrollTop;
    if (old.offsetParent && app.querySelector(".show-list")) listScroll.page = window.scrollY;
  }
  const side = listSide(state.notes[id] ? id : shown === "list" ? lastOpen : null);
  const page = shell(el("div", { class: `notes-layout show-${shown}` }, side, notePane(id)));
  requestAnimationFrame(() => {
    side.scrollTop = listScroll.side;
    window.scrollTo(0, shown === "list" ? listScroll.page : 0);
  });
  return page;
}

/* ---- routing ---------------------------------------------------------- */

/* ["note", id] -> that note, etc. Unknown hashes go to the list. Each page
 * shown syncs (soon, to gather quick changes into one request). */
export function route(parts) {
  const [section, id, extra] = parts;
  let page = null;
  if (extra === undefined) {
    if (section === "notes" && id === undefined) page = () => notesPage(null, "list");
    else if (section === "note" && id && state.notes[id]) page = () => notesPage(id, "note");
    else if (section === "new" && id === undefined) page = () => notesPage("new", "note");
  }
  if (!page) {
    go("#/notes");
    return null;
  }
  if (firstSync) {
    firstSync = false;
    sync();
  } else {
    scheduleSync();
  }
  return page();
}

export async function start() {
  try {
    await loadState();
  } catch (err) {
    setStatus(err.message, true);
    return;
  }
  window.addEventListener("online", () => sync());
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState !== "visible" || syncRun) return;
    try {
      await loadState(); /* another tab may have changed it */
    } catch (err) {
      handleError(err);
      return;
    }
    staleView = true;
    sync();
  });
}
