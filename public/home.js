/* nylm home page: one tile per app, each with a short live summary. */

/* Pills summing up the plants due list (late, today, this week) and the
 * entries waiting on this device. */
async function plantsSummary() {
  const queue = await localGet("plants-queue");
  const waiting = queue && queue.unsynced
    ? el("span", { class: "pill" }, `${queue.unsynced} not synced`) : null;
  let due;
  try {
    due = await api("GET", "/api/plants/due");
  } catch (err) {
    if (waiting && err instanceof ApiError && err.status === 0) {
      return [el("span", { class: "pill" }, "Offline"), waiting];
    }
    throw err;
  }
  const late = due.filter((d) => d.days_left < 0).length;
  const now = due.filter((d) => d.days_left === 0).length;
  const week = due.filter((d) => d.days_left > 0 && d.days_left <= 7).length;
  if (late + now + week === 0) {
    return [el("span", { class: "pill" }, "Nothing due this week"), waiting];
  }
  return [
    late ? el("span", { class: "pill late" }, `${late} late`) : null,
    now ? el("span", { class: "pill today" }, `${now} today`) : null,
    week ? el("span", { class: "pill" }, `${week} this week`) : null,
    waiting,
  ];
}

/* Pills for the notes this device has: how many, reminders, unsynced. */
async function notesSummary() {
  const s = await localGet("notes");
  if (!s) return [el("span", { class: "pill" }, "Open to sync")];
  const reminders = Object.keys(s.reminders).length;
  return [
    el("span", { class: "pill" }, plural(Object.keys(s.notes).length, "note", "notes")),
    reminders ? el("span", { class: "pill today" }, plural(reminders, "reminder", "reminders"))
              : null,
    s.unsynced ? el("span", { class: "pill" }, `${s.unsynced} not synced`) : null,
  ];
}

/* Pills for the library: albums, unsaved changes, albums with suggestions,
 * a running scan or write. */
async function librarySummary() {
  const o = await api("GET", "/api/music");
  if (!o.configured) return [el("span", { class: "pill" }, "Not set up")];
  return [
    el("span", { class: "pill" }, plural(o.stats.albums, "album", "albums")),
    o.pending ? el("span", { class: "pill" }, `${o.pending} unsaved`) : null,
    o.proposals ? el("span", { class: "pill" }, plural(o.proposals, "suggestion", "suggestions"))
                : null,
    o.busy === "scan" ? el("span", { class: "pill" }, "Scanning") : null,
    o.busy === "write" ? el("span", { class: "pill" }, "Saving") : null,
    o.available ? null : el("span", { class: "pill today" }, "Folder missing"),
  ];
}

/* Pills for music in and out: downloads being saved, else what it holds. */
async function musicSummary() {
  const o = await api("GET", "/api/music");
  if (!o.configured) return [el("span", { class: "pill" }, "Not set up")];
  return [el("span", { class: "pill" },
             o.busy === "qobuz" ? "Saving downloads" : "Qobuz · Navidrome · DAP")];
}

/* Pills for the server: what needs attention, else how long it is up. */
async function serverSummary() {
  const h = await api("GET", "/api/server");
  const full = h.mounts.filter((m) => m.size && m.used / m.size >= 0.9);
  const pills = [
    h.reboot_needed ? el("span", { class: "pill today" }, "Reboot needed") : null,
    ...full.map((m) => el("span", { class: "pill late" }, `${m.path} nearly full`)),
  ].filter(Boolean);
  return pills.length ? pills : [el("span", { class: "pill" }, `Up ${showDuration(h.uptime)}`)];
}

const APPS = [
  { name: "Notes", href: "#/notes", summary: notesSummary },
  { name: "Plants", href: "#/plants", summary: plantsSummary },
  { name: "Library", href: "#/library", summary: librarySummary },
  { name: "Music", href: "#/music", summary: musicSummary },
  { name: "Server", href: "#/server", summary: serverSummary },
];

/* A tile's pills; "Offline" when the server is out of reach. */
async function summaryOf(a) {
  try {
    return await a.summary();
  } catch (err) {
    if (err instanceof ApiError && err.status === 0) return [el("span", { class: "pill" }, "Offline")];
    throw err;
  }
}

async function homePage() {
  const tiles = await Promise.all(APPS.map(async (a) =>
    el("a", { class: "tile", href: a.href },
      el("h2", {}, a.name),
      el("div", { class: "pills" }, await summaryOf(a)))));
  const now = new Date();
  return el("section", {},
    el("h1", {}, now.toLocaleDateString(undefined, { weekday: "long" })),
    el("p", { class: "home-day" },
       now.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" })),
    el("nav", { class: "tiles", "aria-label": "Apps" }, tiles));
}

/* Home has one page, whatever the hash says. */
export function route() {
  return homePage();
}
