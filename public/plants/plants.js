/*
 * Plants app, a module of nylm's one page (public/common.js). Sections, after #/plants:
 *   #/today          what to do this week, by care type: one tap marks it
 *                    done today (Undo for a few seconds)
 *   #/plants[/ID]    the plants, or one plant: its schedule and its journal
 *                    (care log, notes and photos), month by month
 *   #/types          care types (from Plants)
 *   #/history        the last 52 weeks of care, one square per week
 *
 * Colour: a plant's colour is the edge of its row, a care type's colour is
 * its pill; only lateness is red (late) or amber (today). The look:
 * plants.css (light: the app is used in daylight).
 *
 * Offline: every read is kept on this device (plantsGet), and when the
 * server is out of reach the page is built from what was kept, its due
 * dates counted again from today. Care logged then (Done, a new journal
 * entry and its photos) waits on this device (the queue) and is sent
 * when the server can be reached again.
 */

/* ---- due dates --------------------------------------------------------- */

/* How soon something is due, in words. */
function dueText(daysLeft, due) {
  if (daysLeft == null) return "paused";
  if (daysLeft < -1) return `${-daysLeft} days late`;
  if (daysLeft === -1) return "1 day late";
  if (daysLeft === 0) return "today";
  if (daysLeft === 1) return "tomorrow";
  if (daysLeft <= 7) return `in ${daysLeft} days`;
  return showDate(due);
}

/* Only late and today stand out. */
function dueTone(daysLeft) {
  if (daysLeft == null) return "paused";
  if (daysLeft < 0) return "late";
  if (daysLeft === 0) return "today";
  return "";
}

function dueLabel(daysLeft, due) {
  const tone = dueTone(daysLeft);
  return el("span", { class: tone ? "due " + tone : "due" }, dueText(daysLeft, due));
}

/* ---- offline ------------------------------------------------------------ */

/* The time (ms) of the oldest kept answer the page shows; null if none. */
let keptTime = null;

/* Days from today to the date "YYYY-MM-DD". */
function daysUntil(iso) {
  const a = parseDate(today());
  const b = parseDate(iso);
  return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86400000);
}

/* GET path, and keep the answer on this device. */
async function keepGet(path) {
  const data = await api("GET", path);
  try {
    await localSet(`plants ${path}`, { time: Date.now(), data });
  } catch (err) {
    setStatus(err.message, true);
  }
  return data;
}

/*
 * GET path; when the server is out of reach, the answer kept on this
 * device, with its due dates counted from today (a due date never depends
 * on today: only days_left does).
 */
async function plantsGet(path) {
  try {
    return await keepGet(path);
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 0)) throw err;
    const kept = await localGet(`plants ${path}`);
    if (!kept) throw new ApiError(0, "Offline, and this page is not on this device yet.");
    keptTime = keptTime === null ? kept.time : Math.min(keptTime, kept.time);
    const items = Array.isArray(kept.data) ? kept.data : kept.data.rules || [];
    for (const item of items) if (item.due) item.days_left = daysUntil(item.due);
    return kept.data;
  }
}

const KEEP_EVERY_MS = 10 * 60 * 1000;
let keptAllAt = 0;

/* Keeps every plant's page on this device for offline use, at most every
 * KEEP_EVERY_MS; quietly stops if the server can't be reached. */
async function keepAll() {
  if (Date.now() - keptAllAt < KEEP_EVERY_MS) return;
  keptAllAt = Date.now();
  try {
    const data = await keepGet("/api/plants");
    await keepGet("/api/plants/due");
    await keepGet("/api/plants/year");
    for (const p of data.plants) {
      await keepGet(`/api/plants/plant?id=${p.id}`);
      await keepGet(`/api/plants/log?plant_id=${p.id}`);
    }
  } catch (err) {
    keptAllAt = 0;
    if (!(err instanceof ApiError && err.status === 0)) handleError(err);
  }
}

/*
 * Journal entries made while the server was out of reach: {unsynced,
 * entries: [{key, plant_id, care_type_id, date, note, photos: [{image,
 * thumb}], log_id: set once the entry is on the server, error: why the
 * server refused it}]}, kept on this device until sent. key (newId()) goes
 * with the entry each time it is sent: the server adds it once.
 */
let queue = { unsynced: 0, entries: [] };
let sending = false;

async function saveQueue() {
  queue.unsynced = queue.entries.length;
  await localSet("plants-queue", queue);
}

/* The waiting entry of care typeId for plantId, if any. */
function queuedFor(plantId, typeId) {
  return queue.entries.find((e) => e.plant_id === plantId && e.care_type_id === typeId);
}

/* Adds a journal entry {plant_id, care_type_id, date, note}; when the
 * server is out of reach, keeps it on this device. -> {sent: true, id} or
 * {sent: false, key} (the key finds it in the queue). */
async function addEntry(entry) {
  const key = newId();
  try {
    const created = await api("POST", "/api/plants/log/add", { key, ...entry });
    return { sent: true, id: created.id };
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 0)) throw err;
  }
  /* The server may have it already (its answer lost): the key says so. */
  queue.entries.push({ key, ...entry, photos: [], log_id: null, error: null });
  await saveQueue();
  return { sent: false, key };
}

/* Takes back an entry addEntry() made (r: what it answered). */
async function removeEntry(r) {
  if (r.sent) {
    await api("POST", "/api/plants/log/delete", { id: r.id });
    return;
  }
  const waiting = queue.entries.find((e) => e.key === r.key);
  if (!waiting) {
    throw new Error("It was sent meanwhile: delete it from the plant's journal.");
  }
  if (waiting.log_id) await api("POST", "/api/plants/log/delete", { id: waiting.log_id });
  queue.entries.splice(queue.entries.indexOf(waiting), 1);
  await saveQueue();
}

/* What the status line adds for an entry that was not sent. */
function keptText(sent) {
  return sent ? "" : ": kept on this device until nylm can be reached";
}

/* Whether a failed request should be tried again later. */
function retryLater(err) {
  return err instanceof ApiError && (err.status === 0 || err.status === 401 || err.status >= 500);
}

/*
 * Sends the waiting entries and their photos, oldest first. One the server
 * refuses keeps its error, to be discarded or tried again. Stops when the
 * server is out of reach.
 */
async function sendQueue() {
  if (sending || !queue.entries.some((e) => !e.error)) return;
  sending = true;
  let sent = 0;
  try {
    for (const e of queue.entries.filter((x) => !x.error)) {
      try {
        if (!e.log_id) {
          const created = await api("POST", "/api/plants/log/add", {
            key: e.key, plant_id: e.plant_id, care_type_id: e.care_type_id, date: e.date,
            note: e.note,
          });
          e.log_id = created.id;
          await saveQueue();
        }
        while (e.photos.length) {
          try {
            await api("POST", "/api/plants/photos/add", { log_id: e.log_id, ...e.photos[0] });
          } catch (err) {
            if (!(err instanceof ApiError && err.status === 409)) throw err; /* there already */
          }
          e.photos.shift();
          await saveQueue();
        }
        queue.entries.splice(queue.entries.indexOf(e), 1);
        await saveQueue();
        sent++;
      } catch (err) {
        if (retryLater(err)) throw err;
        e.error = err.message;
        await saveQueue();
      }
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) handleError(err);
    else if (!retryLater(err)) setStatus(err.message, true);
  } finally {
    sending = false;
  }
  /* Only the plants app shows them again (another may show meanwhile). */
  if (sent) {
    setStatus(`Sent ${plural(sent, "entry", "entries")} logged on this device`);
    if (currentApp === "plants") refresh();
  } else if (queue.entries.some((e) => e.error) && currentApp === "plants") {
    refresh();
  }
}

/* ---- identity ---------------------------------------------------------- */

/* A plant's name, its colour as a dot. */
function plantName(name, color, tag) {
  return el(tag || "span", { class: "plant-name" },
    el("span", { class: `dot c-${color}`, "aria-hidden": "true" }), name);
}

/* A care type as a chip in its colour; null type is a plain note. */
function careChip(name, color) {
  if (name == null) return el("span", { class: "chip note" }, "Note");
  return el("span", { class: `chip c-${color}` }, name);
}

/* A dropdown of care types shown as chips; noteOption adds "Note only" (""). */
function careTypeDropdown(label, types, selected, noteOption) {
  const options = types.map((t) => ({
    value: String(t.id), label: t.name, render: () => careChip(t.name, t.color),
  }));
  if (noteOption) options.unshift({ value: "", label: "Note only", render: () => careChip(null) });
  return dropdown({ label, options, value: selected == null ? "" : String(selected) });
}

/* ---- shell ------------------------------------------------------------- */

const TABS = [["today", "Today"], ["plants", "Plants"], ["history", "History"]];

/* Where the sections of before went. */
const OLD_SECTIONS = { due: "#/today", year: "#/history" };

function shell(active, ...content) {
  const page = appPage("Plants", TABS, active, ...content);
  page.classList.add("greenhouse");
  return page;
}

/* A section: its title (and a count), what goes on the right, content. */
function sec(title, count, aside, ...content) {
  return el("section", { class: "sec" },
    el("header", {},
      el("h2", {}, title, count != null ? el("span", { class: "count" }, String(count)) : null),
      aside || null),
    ...content);
}

function button(label, onclick, variant) {
  return el("button", { class: variant ? `btn ${variant}` : "btn", type: "button", onclick }, label);
}

/* ---- done, with Undo --------------------------------------------------- */

const UNDO_MS = 6000;

/* The Undo bar of the last care marked done; the page shows again when it
 * goes (another Done replaces it, and its own wait). */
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
  bar.append(button("Undo", async () => {
    close();
    try {
      await undo();
      setStatus("Undone");
    } catch (err) {
      handleError(err);
    }
    if (currentApp === "plants") refresh();
  }, "quiet"));
  bar.timer = setTimeout(() => {
    close();
    if (currentApp === "plants") refresh();
  }, UNDO_MS);
  undoBar = bar;
  document.body.append(bar);
}

/* Logs care done on date (today: one tap), with Undo. */
async function markDone(plantId, plantName, typeId, typeName, date) {
  const r = await addEntry({ plant_id: plantId, care_type_id: typeId, date, note: "" });
  const when = date === today() ? "" : ` on ${showDate(date)}`;
  showUndo(`${typeName} done for ${plantName}${when}${r.sent ? "" : " (kept on this device)"}`,
           () => removeEntry(r));
}

/* What shows instead of Done for care logged on this device. */
function waitingLabel() {
  return el("span", { class: "due paused" }, "logged, waiting to sync");
}

/* A form to log care on an earlier day: a calendar and Log. */
function earlierForm(plantId, plantName, typeId, typeName, onCancel) {
  const date = datePicker({ label: "Done on", value: today(), max: today() });
  return form({ class: "inline-form" }, async () => {
    await markDone(plantId, plantName, typeId, typeName, date.value);
  },
    field("Done on", date),
    el("div", { class: "actions" },
      button("Cancel", onCancel),
      el("button", { class: "btn go", type: "submit" }, "Log")));
}

/*
 * A row to tick off: a round button (tap: done today), what it is, when,
 * and "⋯" (done on another day, open the plant). label: the plant's name
 * (Today) or the care type's (a plant's page).
 */
function tickRow(item, label, detail) {
  const waiting = queuedFor(item.plant_id, item.care_type_id);
  const more = el("div", { class: "more", hidden: true });
  const row = el("li", { class: `tick c-${item.plant_color}` });
  const done = async () => {
    row.classList.add("done");
    tick.disabled = true;
    try {
      await markDone(item.plant_id, item.plant, item.care_type_id, item.care_type, today());
    } catch (err) {
      row.classList.remove("done");
      tick.disabled = false;
      handleError(err);
    }
  };
  const tick = el("button", { class: "tick-box", type: "button", disabled: Boolean(waiting),
                              "aria-label": `${item.care_type} done today for ${item.plant}`,
                              onclick: done },
    el("span", { class: `ring c-${item.care_type_color}`, "aria-hidden": "true" }),
    el("span", { class: "tick-text" }, label,
      detail ? el("span", { class: "tick-detail" }, detail) : null),
    waiting ? waitingLabel() : dueLabel(item.days_left, item.due));
  const menu = button("⋯", () => {
    if (!more.hidden) {
      more.hidden = true;
      return;
    }
    more.replaceChildren(
      el("div", { class: "actions" },
        button("Done on another day…", () => more.replaceChildren(earlierForm(
          item.plant_id, item.plant, item.care_type_id, item.care_type,
          () => { more.hidden = true; }))),
        navButton("Open plant", `#/plants/${item.plant_id}`)));
    more.hidden = false;
  }, "menu");
  menu.setAttribute("aria-label", "More");
  row.append(tick, menu, more);
  return row;
}

/* ---- today ------------------------------------------------------------- */

/* Due within this many days shows on Today; the rest is "later". */
const WEEK = 7;

async function todayPage() {
  const due = (await plantsGet("/api/plants/due")).filter((d) => d.days_left != null);
  if (due.length === 0) {
    return shell("today",
      el("div", { class: "empty" },
        el("p", {}, "Nothing is scheduled yet. Give a plant a care rule."),
        el("div", { class: "actions" }, navButton("Plants", "#/plants"))));
  }
  const soon = due.filter((d) => d.days_left <= WEEK);
  const later = due.filter((d) => d.days_left > WEEK);
  /* One group per care type, the most urgent first. */
  const groups = new Map();
  for (const d of soon) {
    if (!groups.has(d.care_type_id)) groups.set(d.care_type_id, []);
    groups.get(d.care_type_id).push(d);
  }
  const ordered = [...groups.values()]
    .map((list) => list.sort((a, b) => a.days_left - b.days_left || a.plant.localeCompare(b.plant)))
    .sort((a, b) => a[0].days_left - b[0].days_left || a[0].care_type.localeCompare(b[0].care_type));
  const now = soon.filter((d) => d.days_left <= 0).length;
  return shell("today",
    el("p", { class: "summary" },
      now ? `${plural(now, "thing", "things")} to do now` : "Nothing to do today",
      soon.length > now ? `, ${soon.length - now} more this week.` : "."),
    ordered.map((list) => {
      const t = list[0];
      const nowCount = list.filter((d) => d.days_left <= 0).length;
      return el("section", { class: "sec round" },
        el("header", {},
          el("h2", {}, el("span", { class: `pill c-${t.care_type_color}` }, t.care_type)),
          el("span", { class: "aside" },
            nowCount ? el("span", { class: "due late" }, `${nowCount} now`) : null,
            nowCount && list.length > nowCount ? " · " : null,
            list.length > nowCount ? `${list.length - nowCount} this week` : null)),
        el("ul", { class: "ticks" }, list.map((d) => tickRow(d, plantName(d.plant, d.plant_color)))));
    }),
    later.length
      ? el("details", { class: "later" },
          el("summary", {}, `Later: ${plural(later.length, "more", "more")}`),
          el("ul", { class: "plain" }, later.sort((a, b) => a.days_left - b.days_left).map((d) =>
            el("li", {}, el("a", { href: appHref(`#/plants/${d.plant_id}`) },
              plantName(d.plant, d.plant_color)), " ",
              el("span", { class: `pill small c-${d.care_type_color}` }, d.care_type), " ",
              el("span", { class: "due" }, showDate(d.due))))))
      : null);
}

/* ---- plants ------------------------------------------------------------ */

/* ---- a plant's details -------------------------------------------------- */

const PLANT_LIMITS = { name: 100, species: 100, location: 100, notes: 4000 };

/* Inputs for a plant's details, filled from plant (or empty, with color). */
function plantInputs(plant, color) {
  const p = plant || {};
  return {
    color: colorPicker(p.color || color),
    name: el("input", { name: "name", required: true, maxlength: PLANT_LIMITS.name,
                        value: p.name || "" }),
    species: el("input", { name: "species", maxlength: PLANT_LIMITS.species,
                           value: p.species || "" }),
    location: el("input", { name: "location", maxlength: PLANT_LIMITS.location,
                            value: p.location || "" }),
    acquired: datePicker({ label: "Acquired", value: p.acquired || null, max: today(),
                           nullable: true }),
    notes: el("textarea", { name: "notes", maxlength: PLANT_LIMITS.notes }, p.notes || ""),
  };
}

function plantFields(inputs) {
  return [
    field("Name", inputs.name),
    el("div", { class: "row" }, field("Species", inputs.species),
       field("Location", inputs.location)),
    field("Acquired", inputs.acquired, "Leave it as Not set if you don't know."),
    field("Notes", inputs.notes),
    inputs.color,
  ];
}

function plantBody(inputs) {
  return {
    name: inputs.name.value.trim(),
    species: inputs.species.value.trim(),
    location: inputs.location.value.trim(),
    acquired: inputs.acquired.value,
    notes: inputs.notes.value,
    color: inputs.color.value,
  };
}

/* The most urgent due item of each plant, by plant id. */
function mostUrgent(due) {
  const first = new Map();
  for (const item of due) {
    const seen = first.get(item.plant_id);
    if (!seen || item.days_left < seen.days_left) first.set(item.plant_id, item);
  }
  return first;
}

/* One plant in the list: the whole row opens it. */
function plantRow(plant, urgent) {
  return el("li", {},
    el("a", { class: `plant-row c-${plant.color}`, href: appHref(`#/plants/${plant.id}`) },
      el("span", { class: "plant-main" },
        el("strong", {}, plant.name),
        el("span", { class: "muted" }, [plant.species, plant.location].filter(Boolean).join(" · "))),
      urgent
        ? el("span", { class: "plant-next" },
            el("span", { class: `pill small c-${urgent.care_type_color}` }, urgent.care_type),
            dueLabel(urgent.days_left, urgent.due))
        : el("span", { class: "plant-next due paused" }, "nothing scheduled")));
}

function addPlantForm(color, onCancel) {
  const inputs = plantInputs(null, color);
  return form({ class: "panel" }, async () => {
    const created = await api("POST", "/api/plants/add", plantBody(inputs));
    setStatus(`Added ${inputs.name.value.trim()}`);
    go(`#/plants/${created.id}`);
  },
    el("h3", {}, "New plant"),
    plantFields(inputs),
    el("div", { class: "actions" },
      button("Cancel", onCancel),
      el("button", { class: "btn go", type: "submit" }, "Add plant")));
}

async function setPlantArchived(plant, archived) {
  await api("POST", "/api/plants/archive", { id: plant.id, archived });
  setStatus(`${archived ? "Archived" : "Restored"} ${plant.name}`);
  refresh();
}

async function plantsPage() {
  const [data, due] = await Promise.all([plantsGet("/api/plants"),
                                         plantsGet("/api/plants/due")]);
  const urgent = mostUrgent(due.filter((d) => d.days_left != null));
  const active = data.plants.filter((p) => !p.archived)
    .sort((a, b) => a.name.localeCompare(b.name));
  const archived = data.plants.filter((p) => p.archived);
  const adding = el("div", { hidden: true });
  const add = button("Add plant", () => {
    adding.replaceChildren(addPlantForm(nextColor(data.plants.map((p) => p.color)),
                                        () => { adding.hidden = true; }));
    adding.hidden = false;
    adding.querySelector("input").focus();
  }, "go");
  return shell("plants",
    sec("Plants", active.length, add,
      adding,
      active.length
        ? el("ul", { class: "plants" }, active.map((p) => plantRow(p, urgent.get(p.id))))
        : el("p", { class: "empty" }, "No plants yet. Add your first one.")),
    el("p", { class: "links" }, el("a", { href: appHref("#/types") }, "Care types"),
       ` · ${plural(data.care_types.filter((t) => !t.archived).length, "type", "types")}: what you do to plants`),
    archived.length
      ? el("details", { class: "later" },
          el("summary", {}, `Archived: ${archived.length}`),
          el("ul", { class: "plain" }, archived.map((p) => el("li", {},
            el("a", { href: appHref(`#/plants/${p.id}`) }, plantName(p.name, p.color)), " ",
            button("Restore", () => setPlantArchived(p, false).catch(handleError), "quiet")))))
      : null);
}

/* "Every 4 days", "Once a year on 1 Mar", "Only in seasons". */
function scheduleText(rule) {
  if (rule.yearly_month) return `Once a year on ${showMonthDay(rule.yearly_month, rule.yearly_day)}`;
  if (rule.interval_days) return `Every ${plural(rule.interval_days, "day", "days")}`;
  return "Only in the seasons below";
}

function seasonText(p) {
  const span = `${showMonthDay(p.start_month, p.start_day)} – ${showMonthDay(p.end_month, p.end_day)}`;
  return `${span}: ${p.interval_days ? "every " + plural(p.interval_days, "day", "days") : "paused"}`;
}

/* One editable season: a range of days of the year and its interval or "paused". */
function seasonRow(season, onRemove) {
  const s = season || { start_month: 11, start_day: 1, end_month: 2, end_day: 28,
                        interval_days: 14 };
  const from = monthDayPicker({ label: "Season starts", month: s.start_month, day: s.start_day });
  const to = monthDayPicker({ label: "Season ends", month: s.end_month, day: s.end_day });
  const days = el("input", { type: "number", min: 1, max: 3650, "aria-label": "Days",
                             value: s.interval_days || 7 });
  const daysLabel = el("span", {}, "days");
  const sync = (kind) => { days.hidden = daysLabel.hidden = kind === "paused"; };
  const kind = dropdown({
    label: "In this season",
    options: [{ value: "every", label: "every" }, { value: "paused", label: "paused" }],
    value: s.interval_days ? "every" : "paused",
    onchange: sync,
  });
  sync(kind.value);
  const row = el("div", { class: "season-row well" },
    el("span", {}, "From"), from, el("span", {}, "to"), to,
    kind, days, daysLabel,
    el("button", { class: "btn", type: "button", onclick: () => onRemove(row) },
       "Remove season"));
  row.read = () => ({
    start_month: from.value.month, start_day: from.value.day,
    end_month: to.value.month, end_day: to.value.day,
    interval_days: kind.value === "paused" ? null : Number(days.value),
  });
  return row;
}

/*
 * The form to add a rule (rule null) or change one. The schedule is one of:
 * every N days, only in seasons (paused otherwise), or once a year.
 */
function ruleForm(plant, rule, types, onCancel) {
  const r = rule || { interval_days: 7, yearly_month: null, yearly_day: null, periods: [] };
  const typeChoice = rule ? null : careTypeDropdown("Care type", types, types[0].id, false);

  const initial = r.yearly_month ? "yearly" : r.interval_days ? "every" : "seasons";
  const modeName = uniqueId("mode");
  const mode = (value, label) => el("label", { class: "choice" },
    el("input", { type: "radio", name: modeName, value, checked: value === initial }), label);
  const interval = el("input", { type: "number", min: 1, max: 3650,
                                 value: r.interval_days || 7, "aria-label": "Days" });
  const yearly = monthDayPicker({ label: "Once a year on", month: r.yearly_month || 3,
                                  day: r.yearly_day || 1 });

  const seasonList = el("div", { class: "stack" });
  const removeSeason = (row) => row.remove();
  for (const p of r.periods) seasonList.append(seasonRow(p, removeSeason));
  const seasons = el("div", { class: "stack" },
    el("p", { class: "hint" },
       "Seasons change the interval or pause it between two dates, every year."),
    seasonList,
    el("div", { class: "actions" },
      el("button", { class: "btn", type: "button",
                     onclick: () => seasonList.append(seasonRow(null, removeSeason)) },
         "Add season")));

  const everyRow = el("div", { class: "row" }, el("span", {}, "Every"), interval,
                      el("span", {}, "days, outside the seasons below"));
  const yearlyRow = el("div", { class: "row" }, el("span", {}, "On"), yearly);
  const seasonsOnly = el("p", { class: "hint" }, "Not due outside the seasons below.");
  const chosenMode = () => node.querySelector(`input[name=${modeName}]:checked`).value;

  const node = form({ class: "stack" }, async () => {
    const chosen = chosenMode();
    if (chosen === "every" && !(Number(interval.value) >= 1)) {
      throw invalid("Enter how many days between each time.");
    }
    const periods = chosen === "yearly" ? [] : [...seasonList.children].map((row) => row.read());
    if (chosen === "seasons" && !periods.some((p) => p.interval_days)) {
      throw invalid("Add a season that is not paused, or choose another schedule.");
    }
    await api("POST", "/api/plants/rules/save", {
      plant_id: plant.id,
      care_type_id: rule ? rule.care_type_id : Number(typeChoice.value),
      interval_days: chosen === "every" ? Number(interval.value) : null,
      yearly_month: chosen === "yearly" ? yearly.value.month : null,
      yearly_day: chosen === "yearly" ? yearly.value.day : null,
      periods,
    });
    setStatus("Saved the rule");
    refresh();
  },
    el("h3", {}, rule ? careChip(rule.care_type, rule.care_type_color) : "New care rule"),
    typeChoice ? field("Care type", typeChoice) : null,
    el("fieldset", { class: "stack well" },
      el("legend", { class: "hint" }, "Schedule"),
      mode("every", "Every few days"),
      mode("seasons", "Only in some seasons"),
      mode("yearly", "Once a year")),
    everyRow, seasonsOnly, yearlyRow, seasons,
    el("div", { class: "actions" },
      el("button", { class: "btn go", type: "submit" }, "Save rule"),
      el("button", { class: "btn", type: "button", onclick: onCancel }, "Cancel")));

  /* Show only the inputs of the chosen schedule. */
  const sync = () => {
    const chosen = chosenMode();
    everyRow.hidden = chosen !== "every";
    seasonsOnly.hidden = chosen !== "seasons";
    yearlyRow.hidden = chosen !== "yearly";
    seasons.hidden = chosen === "yearly";
  };
  node.addEventListener("change", (e) => { if (e.target.name === modeName) sync(); });
  sync();
  return node;
}

/* ---- one plant ---------------------------------------------------------- */

/* A rule of the schedule: tick it off like on Today; Edit and Delete in
 * its menu, with the season and when it was last done. */
function ruleRow(plant, rule, types) {
  const type = types.find((t) => t.id === rule.care_type_id);
  const item = { plant_id: plant.id, plant: plant.name, plant_color: plant.color,
                 care_type_id: rule.care_type_id, care_type: rule.care_type,
                 care_type_color: rule.care_type_color, days_left: rule.days_left, due: rule.due };
  const detail = [scheduleText(rule), ...rule.periods.map(seasonText),
                  rule.last_done ? `last done ${showDate(rule.last_done)}` : "not done yet"].join(" · ");
  const editor = el("div", { hidden: true });
  const tools = el("div", { class: "actions rule-tools" },
    button("Edit rule", () => {
      editor.replaceChildren(el("div", { class: "panel" },
        ruleForm(plant, rule, types, () => { editor.hidden = true; })));
      editor.hidden = false;
    }, "quiet"),
    button("Delete rule", async () => {
      if (!await sure(`Delete the ${rule.care_type.toLowerCase()} rule for ${plant.name}? ` +
                "Its log entries stay in the journal.", "Delete rule")) return;
      try {
        await api("POST", "/api/plants/rules/delete",
                  { plant_id: plant.id, care_type_id: rule.care_type_id });
        setStatus(`Deleted the ${rule.care_type.toLowerCase()} rule`);
        refresh();
      } catch (err) {
        handleError(err);
      }
    }, "quiet danger"));
  /* An archived type can not be logged: say so instead of the tick. */
  if (type && type.archived) {
    return el("li", { class: "tick" },
      el("div", { class: "tick-box" },
        el("span", { class: `ring c-${rule.care_type_color}`, "aria-hidden": "true" }),
        el("span", { class: "tick-text" }, el("span", { class: `pill c-${rule.care_type_color}` }, rule.care_type),
          el("span", { class: "tick-detail" }, `${rule.care_type} is archived: restore it in Care types to log it.`))),
      tools, editor);
  }
  const row = tickRow(item, el("span", { class: `pill c-${rule.care_type_color}` }, rule.care_type),
                      detail);
  if (!rule.due) row.querySelector(".tick-box").disabled = true;
  row.append(tools, editor);
  return row;
}

/* The newest photo of the entries given (hash), or null. */
function newestPhoto(entries) {
  const e = entries.find((x) => x.photos.length);
  return e ? e.photos[0] : null;
}

async function plantPage(id) {
  const [plant, data, log] = await Promise.all([plantsGet(`/api/plants/plant?id=${id}`),
                                                plantsGet("/api/plants"),
                                                plantsGet(`/api/plants/log?plant_id=${id}`)]);
  const ruled = new Set(plant.rules.map((r) => r.care_type_id));
  const freeTypes = data.care_types.filter((t) => !t.archived && !ruled.has(t.id));
  const photo = newestPhoto(log.entries);

  const editing = el("div", { hidden: true });
  const inputs = plantInputs(plant);
  const edit = button("Edit details", () => {
    editing.replaceChildren(form({ class: "panel" }, async () => {
      await api("POST", "/api/plants/update", { id: plant.id, ...plantBody(inputs) });
      setStatus(`Saved ${inputs.name.value.trim()}`);
      refresh();
    },
      plantFields(inputs),
      el("div", { class: "actions" },
        plant.archived
          ? button("Restore plant", () => setPlantArchived(plant, false).catch(handleError))
          : button("Archive plant", () => setPlantArchived(plant, true).catch(handleError), "danger"),
        el("span", { class: "grow" }),
        button("Cancel", () => { editing.hidden = true; }),
        el("button", { class: "btn go", type: "submit" }, "Save"))));
    editing.hidden = false;
  }, "quiet");

  const adding = el("div", { hidden: true });
  const addRule = freeTypes.length
    ? button("Add care rule", () => {
        adding.replaceChildren(el("div", { class: "panel" },
          ruleForm(plant, null, freeTypes, () => { adding.hidden = true; })));
        adding.hidden = false;
      }, "quiet")
    : null;

  return shell("plants",
    el("a", { class: "back", href: appHref("#/plants") }, "‹ All plants"),
    el("header", { class: `plant-head c-${plant.color}` },
      el("div", { class: "plant-id" },
        el("h2", {}, plant.name),
        el("p", { class: "muted" }, [plant.species, plant.location].filter(Boolean).join(" · ") ||
                                    "No species or place yet."),
        plant.acquired ? el("p", { class: "muted" }, `Since ${showDate(plant.acquired)}`) : null,
        plant.notes ? el("p", { class: "plant-notes" }, plant.notes) : null,
        plant.archived ? el("p", { class: "due paused" }, "Archived: not on Today.") : null,
        el("div", { class: "actions" }, edit)),
      photo ? el("img", { class: "plant-photo", src: photoUrl(photo, "thumb"), alt: "" }) : null),
    editing,
    sec("Schedule", null, addRule,
      adding,
      plant.rules.length
        ? el("ul", { class: "ticks" }, plant.rules.map((r) => ruleRow(plant, r, data.care_types)))
        : el("p", { class: "empty" }, "No care rules yet: add one, and it shows on Today.")),
    journalSection(plant, log, data.care_types));
}

/* ---- journal ----------------------------------------------------------- */

const PHOTOS_MAX = 4;
const PHOTO_SIDE = 1600;             /* pixels: a photo's longer side, at most */
const PHOTO_BYTES = 640 * 1024;      /* its JPEG, at most (the server's limit) */
const THUMB_SIDE = 320;
const THUMB_BYTES = 64 * 1024;

function photoUrl(hash, size) {
  return `/api/plants/photo?hash=${encodeURIComponent(hash)}&size=${size}`;
}

/* A photo file as the server takes it: {image, thumb}, a JPEG and its
 * thumbnail in base64, both made here. */
async function photoOf(file) {
  const bitmap = await loadBitmap(file);
  let image, thumb;
  try {
    image = await scaledJpeg(bitmap, PHOTO_SIDE, PHOTO_BYTES);
    thumb = await scaledJpeg(bitmap, THUMB_SIDE, THUMB_BYTES);
  } finally {
    bitmap.close();
  }
  return { image: await base64Of(image.blob), thumb: await base64Of(thumb.blob) };
}

/* Adds a photo file to entry id. */
async function addPhoto(id, file) {
  setStatus("Adding the photo…");
  await api("POST", "/api/plants/photos/add", { log_id: id, ...(await photoOf(file)) });
  setStatus("Added the photo");
}

/*
 * An entry's photos as thumbnails; pressing one shows it full size in
 * place of the entry (viewer), with Close and Remove photo.
 */
function photoStrip(entry, view, viewer) {
  if (!entry.photos.length) return null;
  return el("div", { class: "photos" }, entry.photos.map((hash, i) =>
    el("button", { class: "photo-thumb", type: "button",
                   "aria-label": `Photo ${i + 1} of ${entry.photos.length}: show it full size`,
                   onclick: () => {
      const remove = el("button", { class: "btn danger", type: "button", onclick: async () => {
        if (!await sure("Remove this photo from the entry?", "Remove photo")) return;
        remove.disabled = true;
        try {
          await api("POST", "/api/plants/photos/delete", { log_id: entry.id, hash });
          setStatus("Removed the photo");
          refresh();
        } catch (err) {
          handleError(err);
          remove.disabled = false;
        }
      } }, "Remove photo");
      viewer.replaceChildren(
        el("img", { class: "photo-full", src: photoUrl(hash, "full"),
                    alt: `Photo ${i + 1} of the entry of ${showDate(entry.date)}` }),
        el("div", { class: "actions" },
          el("button", { class: "btn", type: "button", onclick: () => {
            viewer.hidden = true;
            view.hidden = false;
          } }, "Close"),
          remove));
      view.hidden = true;
      viewer.hidden = false;
    } }, el("img", { src: photoUrl(hash, "thumb"), alt: "" }))));
}

/* A button that adds a photo (from a file, or the camera on a phone) with
 * add(file); entry.photos: those it has. */
function addPhotoButton(entry, add) {
  if (entry.photos.length >= PHOTOS_MAX) return null;
  const input = el("input", { type: "file", accept: "image/*", hidden: true });
  const button = el("button", { class: "btn", type: "button", onclick: () => input.click() },
                    "Add photo…");
  input.addEventListener("change", async () => {
    const file = input.files[0];
    if (!file) return;
    button.disabled = true;
    try {
      await add(file);
      refresh();
    } catch (err) {
      handleError(err);
      button.disabled = false;
    } finally {
      input.value = "";
    }
  });
  return [button, input];
}

/* Inputs for a log entry, filled from entry (or today / note only). */
function entryInputs(entry, types) {
  const e = entry || { date: today(), care_type_id: null, note: "" };
  return {
    date: datePicker({ label: "Date", value: e.date, max: today() }),
    type: careTypeDropdown("What", types, e.care_type_id, true),
    note: el("textarea", { maxlength: 4000 }, e.note),
  };
}

function entryFields(inputs) {
  return [
    el("div", { class: "row" }, field("Date", inputs.date), field("What", inputs.type)),
    field("Note", inputs.note),
  ];
}

function entryBody(inputs) {
  return {
    date: inputs.date.value,
    care_type_id: inputs.type.value === "" ? null : Number(inputs.type.value),
    note: inputs.note.value,
  };
}

/* "Sun 29", the day of an entry within its month. */
function dayText(iso) {
  const { y, m, d } = parseDate(iso);
  return `${DAYS[new Date(y, m - 1, d).getDay()]} ${d}`;
}

/* "November 2026" */
function monthText(iso) {
  const { y, m } = parseDate(iso);
  return `${MONTH_NAMES[m - 1]} ${y}`;
}

/* An entry: one line (day, what, note, photos); pressing it opens its
 * whole note, its photos and what can be done to it. */
function entryRow(entry, typeById, types) {
  const type = entry.care_type_id == null ? null : typeById.get(entry.care_type_id);
  /* An entry may keep an archived type, so offer it while editing. */
  const editTypes = types.filter((t) => !t.archived || t.id === entry.care_type_id);
  const body = el("div", { class: "entry-body", hidden: true });
  const viewer = el("div", { class: "photo-viewer", hidden: true });
  const line = el("button", { class: "entry-line", type: "button", "aria-expanded": "false" },
    el("span", { class: "entry-day" }, dayText(entry.date)),
    type ? el("span", { class: `pill small c-${type.color}` }, type.name)
         : el("span", { class: "pill small note" }, "Note"),
    el("span", { class: "entry-note" }, entry.note),
    entry.photos.length ? el("span", { class: "entry-photos" }, `▣ ${entry.photos.length}`) : null);
  const view = el("div", { class: "stack" });
  const open = () => {
    view.replaceChildren(
      entry.note ? el("p", { class: "note" }, entry.note) : null,
      photoStrip(entry, view, viewer),
      el("div", { class: "actions" },
        button("Edit", () => {
          const inputs = entryInputs(entry, editTypes);
          view.replaceChildren(form({}, async () => {
            await api("POST", "/api/plants/log/update", { id: entry.id, ...entryBody(inputs) });
            setStatus("Saved the entry");
            refresh();
          },
            entryFields(inputs),
            el("div", { class: "actions" },
              button("Cancel", open),
              el("button", { class: "btn go", type: "submit" }, "Save"))));
        }),
        addPhotoButton(entry, (file) => addPhoto(entry.id, file)),
        button("Delete", async () => {
          if (!await sure(`Delete the entry of ${showDate(entry.date)}` +
                    (entry.photos.length ? ` and its ${plural(entry.photos.length, "photo", "photos")}?`
                                         : "?"), "Delete")) return;
          try {
            await api("POST", "/api/plants/log/delete", { id: entry.id });
            setStatus("Deleted the entry");
            refresh();
          } catch (err) {
            handleError(err);
          }
        }, "danger")));
  };
  line.addEventListener("click", () => {
    const opening = body.hidden;
    if (opening) open();
    body.hidden = !opening;
    viewer.hidden = true;
    line.setAttribute("aria-expanded", String(opening));
  });
  body.append(view, viewer);
  const li = el("li", { class: "entry" }, line, body);
  li.entryId = entry.id; /* for paging */
  li.entryDate = entry.date;
  return li;
}

/* An entry waiting on this device: what it is, its photos, and why the
 * server refused it, if it did. */
function queuedRow(entry, typeById) {
  const type = entry.care_type_id == null ? null : typeById.get(entry.care_type_id);
  return el("li", { class: "entry waiting" },
    el("div", { class: "entry-line" },
      el("span", { class: "entry-day" }, dayText(entry.date)),
      type ? el("span", { class: `pill small c-${type.color}` }, type.name)
           : el("span", { class: "pill small note" }, "Note"),
      el("span", { class: "entry-note" }, entry.note),
      waitingLabel()),
    el("div", { class: "entry-body" },
      entry.photos.length ? el("p", { class: "muted" },
                               `${plural(entry.photos.length, "photo", "photos")} to send`) : null,
      entry.error ? el("p", { class: "form-error" }, `nylm refused it: ${entry.error}`) : null,
      el("div", { class: "actions" },
        entry.log_id ? null : addPhotoButton(entry, async (file) => {
          entry.photos.push(await photoOf(file));
          await saveQueue();
          setStatus("Kept the photo on this device");
        }),
        entry.error ? button("Try again", () => {
          entry.error = null;
          saveQueue().then(sendQueue).catch(handleError);
        }) : null,
        button("Discard", async () => {
          if (!await sure(`Discard the entry of ${showDate(entry.date)}? It never reached nylm.`, "Discard")) return;
          queue.entries.splice(queue.entries.indexOf(entry), 1);
          try {
            await saveQueue();
          } catch (err) {
            handleError(err);
          }
          refresh();
        }, "danger"))));
}

/* Appends entries to list, with a month heading where a month starts. */
function appendByMonth(list, rows) {
  for (const row of rows) {
    const last = [...list.children].reverse().find((c) => c.entryDate);
    if (!last || monthText(last.entryDate) !== monthText(row.entryDate)) {
      list.append(el("li", { class: "month" }, monthText(row.entryDate)));
    }
    list.append(row);
  }
}

/* The plant's journal: a new entry, the entries waiting on this device,
 * then its entries by month, newest first, with Show older entries. */
function journalSection(plant, log, types) {
  const typeById = new Map(types.map((t) => [t.id, t]));
  const waiting = queue.entries.filter((e) => e.plant_id === plant.id);
  const adding = el("div", { hidden: true });
  const write = button("Write an entry", () => {
    const inputs = entryInputs(null, types.filter((t) => !t.archived));
    adding.replaceChildren(form({ class: "panel" }, async () => {
      const r = await addEntry({ plant_id: plant.id, ...entryBody(inputs) });
      setStatus(`Added the entry${keptText(r.sent)}`);
      refresh();
    },
      entryFields(inputs),
      el("p", { class: "hint" }, "Photos: add them to the entry once it is written."),
      el("div", { class: "actions" },
        button("Cancel", () => { adding.hidden = true; }),
        el("button", { class: "btn go", type: "submit" }, "Add entry"))));
    adding.hidden = false;
    adding.querySelector("textarea").focus();
  }, "quiet");

  const list = el("ul", { class: "journal" });
  appendByMonth(list, log.entries.map((e) => entryRow(e, typeById, types)));
  const older = button("Show older entries", async () => {
    older.disabled = true;
    try {
      const last = [...list.children].reverse().find((c) => c.entryId).entryId;
      const more = await api("GET", `/api/plants/log?plant_id=${plant.id}&before=${last}`);
      appendByMonth(list, more.entries.map((e) => entryRow(e, typeById, types)));
      older.hidden = !more.more;
    } catch (err) {
      handleError(err);
    } finally {
      older.disabled = false;
    }
  });
  older.hidden = !log.more;

  return sec("Journal", null, write,
    adding,
    waiting.length ? el("ul", { class: "journal" }, waiting.map((e) => queuedRow(e, typeById))) : null,
    log.entries.length ? list
      : waiting.length ? null : el("p", { class: "empty" }, "Nothing written yet."),
    el("div", { class: "actions" }, older));
}

/* ---- history ------------------------------------------------------------ */

const YEAR_WEEKS = 52;   /* as the server's: this week and the 51 before */
const DAY_MS = 86400000;

/* "YYYY-MM-DD" <-> days since 1970-01-01. */
function dayOf(iso) {
  const { y, m, d } = parseDate(iso);
  return Date.UTC(y, m - 1, d) / DAY_MS;
}

function isoOf(day) {
  const d = new Date(day * DAY_MS);
  return isoDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/* The Monday on or before day (1970-01-01 was a Thursday). */
function weekStart(day) {
  return day - (((day % 7) + 7 + 3) % 7);
}

/* What the year shows, kept while the app is open. plant: "" all, else an
 * id; type: "" all, "note" plain notes, else a care type id. week: the
 * Monday (day) picked, null for this week. */
const yearView = { plant: "", type: "", week: null };

/*
 * The answer of /api/plants/year as one list of counts per week, oldest
 * first, counted from the Monday first. An answer kept on this device from
 * an earlier week is shifted to match.
 */
function yearWeeks(year, first) {
  const weeks = Array.from({ length: YEAR_WEEKS }, () => []);
  const shift = (dayOf(year.from) - first) / 7;
  for (const c of year.counts) {
    const i = c.week + shift;
    if (i >= 0 && i < YEAR_WEEKS) weeks[i].push(c);
  }
  return weeks;
}

/* Whether a count {plant_id, care_type_id} passes the filters. */
function yearShows(c) {
  if (yearView.plant && c.plant_id !== Number(yearView.plant)) return false;
  if (yearView.type === "note") return c.care_type_id === null;
  return !yearView.type || c.care_type_id === Number(yearView.type);
}

function entriesOf(counts) {
  return counts.reduce((sum, c) => sum + c.count, 0);
}

/* Shade 0 (nothing) to 4 (the busiest week shown). */
function shade(n, max) {
  return n === 0 ? 0 : Math.ceil((n / max) * 4);
}

/* "Jan" if the 1st of a month falls in the week of monday, else "". */
function monthStarting(monday) {
  for (let day = monday; day < monday + 7; day++) {
    const { m, d } = parseDate(isoOf(day));
    if (d === 1) return MONTHS[m - 1];
  }
  return "";
}

/* The squares; onPick(i) when week i is pressed. */
function yearGrid(weeks, first, color, onPick) {
  const totals = weeks.map((w) => entriesOf(w.filter(yearShows)));
  const max = Math.max(...totals);
  return el("div", { class: "year-grid" }, totals.map((n, i) => {
    const monday = first + i * 7;
    return el("div", { class: "week" },
      el("span", { class: "month", "aria-hidden": "true" }, monthStarting(monday)),
      el("button", { type: "button", class: `square l${shade(n, max)} c-${color}`,
                     "aria-pressed": "false",
                     "aria-label": `Week of ${showDate(isoOf(monday))}: ${plural(n, "entry", "entries")}`,
                     onclick: () => onPick(i) }));
  }));
}

function yearLegend(color) {
  return el("div", { class: "year-legend", "aria-hidden": "true" }, "Less",
    [0, 1, 2, 3, 4].map((l) => el("span", { class: `square l${l} c-${color}` })), "More");
}

/* A count as a chip: "Watering ×2"; null type: a plain note. */
function countChip(type, count) {
  if (!type) return el("span", { class: "chip note" }, `Note ×${count}`);
  return careChip(`${type.name} ×${count}`, type.color);
}

/* What was logged in the week of monday: a row per plant, its care counted. */
function weekDetail(counts, monday, data) {
  const shown = counts.filter(yearShows);
  const typeOrder = new Map(data.care_types.map((t, i) => [t.id, i]));
  const order = (c) => (c.care_type_id === null ? Infinity : typeOrder.get(c.care_type_id));
  const plants = data.plants.filter((p) => shown.some((c) => c.plant_id === p.id));
  return sec(`${showDate(isoOf(monday))} – ${showDate(isoOf(monday + 6))}`, entriesOf(shown), null,
    plants.length
      ? el("ul", { class: "plants" }, plants.map((p) => el("li", {},
          el("a", { class: `plant-row c-${p.color}`, href: appHref(`#/plants/${p.id}`) },
            el("span", { class: "plant-main" }, el("strong", {}, p.name)),
            el("span", { class: "plant-next chips" }, shown
              .filter((c) => c.plant_id === p.id)
              .sort((a, b) => order(a) - order(b))
              .map((c) => countChip(data.care_types.find((t) => t.id === c.care_type_id),
                                    c.count)))))))
      : el("p", { class: "empty" }, "Nothing logged this week."));
}

async function historyPage() {
  const [data, year] = await Promise.all([plantsGet("/api/plants"),
                                          plantsGet("/api/plants/year")]);
  const first = weekStart(dayOf(today())) - (YEAR_WEEKS - 1) * 7;
  const weeks = yearWeeks(year, first);
  const archived = (name, item) => (item.archived ? `${name} (archived)` : name);
  if (!data.plants.some((p) => String(p.id) === yearView.plant)) yearView.plant = "";
  if (!data.care_types.some((t) => String(t.id) === yearView.type) && yearView.type !== "note") {
    yearView.type = "";
  }

  const plantPick = dropdown({
    label: "Plant",
    options: [{ value: "", label: "All plants" }, ...data.plants.map((p) => ({
      value: String(p.id), label: archived(p.name, p),
      render: () => plantName(archived(p.name, p), p.color),
    }))],
    value: yearView.plant,
    onchange: (v) => { yearView.plant = v; show(); },
  });
  const typePick = dropdown({
    label: "Care",
    options: [{ value: "", label: "All care" }, { value: "note", label: "Notes",
                                                  render: () => careChip(null) },
              ...data.care_types.map((t) => ({
                value: String(t.id), label: archived(t.name, t),
                render: () => careChip(archived(t.name, t), t.color),
              }))],
    value: yearView.type,
    onchange: (v) => { yearView.type = v; show(); },
  });

  const chart = el("div", { class: "year" });
  const detail = el("div");
  let squares = [];

  /* Marks week i as picked and shows what it holds. */
  function pick(i) {
    yearView.week = first + i * 7;
    squares.forEach((b, j) => b.setAttribute("aria-pressed", String(j === i)));
    detail.replaceChildren(weekDetail(weeks[i], yearView.week, data));
  }

  function show() {
    const type = data.care_types.find((t) => String(t.id) === yearView.type);
    const plant = data.plants.find((p) => String(p.id) === yearView.plant);
    const color = type ? type.color : plant ? plant.color : "mint";
    const grid = yearGrid(weeks, first, color, pick);
    squares = [...grid.querySelectorAll("button")];
    chart.replaceChildren(grid,
      el("div", { class: "year-foot" },
        el("span", { class: "hint" }, "One square per week, Monday to Sunday; this week last. " +
                                      "Press one to see it."),
        yearLegend(color)));
    const i = yearView.week === null ? YEAR_WEEKS - 1 : (yearView.week - first) / 7;
    pick(i >= 0 && i < YEAR_WEEKS ? i : YEAR_WEEKS - 1);
  }
  show();

  return shell("history",
    el("div", { class: "year-filters" }, field("Plant", plantPick), field("Care", typePick)),
    el("div", { class: "year-layout" }, chart, detail));
}

/* ---- care types -------------------------------------------------------- */

async function setTypeArchived(type, archived) {
  await api("POST", "/api/plants/types/archive", { id: type.id, archived });
  setStatus(`${archived ? "Archived" : "Restored"} ${type.name}`);
  refresh();
}

/* A care type: its pill; Edit opens its name and colour, and Archive. */
function typeRow(type) {
  const body = el("div", { class: "panel", hidden: true });
  return el("li", { class: "type-row" },
    el("span", { class: `pill c-${type.color}` }, type.name),
    button("Edit", () => {
      const name = el("input", { value: type.name, required: true, maxlength: 50,
                                 "aria-label": "Name" });
      const color = colorPicker(type.color);
      body.replaceChildren(form({}, async () => {
        await api("POST", "/api/plants/types/update",
                  { id: type.id, name: name.value.trim(), color: color.value });
        setStatus(`Saved ${name.value.trim()}`);
        refresh();
      },
        field("Name", name),
        color,
        el("div", { class: "actions" },
          button("Archive", () => setTypeArchived(type, true).catch(handleError), "danger"),
          el("span", { class: "grow" }),
          button("Cancel", () => { body.hidden = true; }),
          el("button", { class: "btn go", type: "submit" }, "Save"))));
      body.hidden = !body.hidden;
    }, "quiet"),
    body);
}

async function typesPage() {
  const data = await plantsGet("/api/plants");
  const active = data.care_types.filter((t) => !t.archived);
  const archived = data.care_types.filter((t) => t.archived);
  const name = el("input", { required: true, maxlength: 50, "aria-label": "New care type",
                             placeholder: "e.g. Watering" });
  const color = colorPicker(nextColor(data.care_types.map((t) => t.color)));

  return shell("plants",
    el("a", { class: "back", href: appHref("#/plants") }, "‹ All plants"),
    sec("Care types", active.length, null,
      el("p", { class: "hint" }, "What you do to plants. Each plant gets its own rule per type."),
      active.length ? el("ul", { class: "types" }, active.map(typeRow))
                    : el("p", { class: "empty" }, "No care types yet.")),
    sec("New care type", null, null,
      form({ class: "panel" }, async () => {
        await api("POST", "/api/plants/types/add", { name: name.value.trim(), color: color.value });
        setStatus(`Added ${name.value.trim()}`);
        refresh();
      },
        field("Name", name),
        color,
        el("div", { class: "actions" },
          el("button", { class: "btn go", type: "submit" }, "Add care type")))),
    archived.length
      ? el("details", { class: "later" },
          el("summary", {}, `Archived: ${archived.length}`),
          el("ul", { class: "plain" }, archived.map((t) => el("li", {},
            el("span", { class: `pill small c-${t.color}` }, t.name), " ",
            button("Restore", () => setTypeArchived(t, false).catch(handleError), "quiet")))))
      : null);
}

/* ---- routing ----------------------------------------------------------- */

/* The page of parts; built from what this device kept when offline. */
export async function route(parts) {
  keptTime = null;
  const page = await pageOf(parts);
  if (page && keptTime !== null) {
    const waiting = queue.entries.length;
    setStatus(`Offline: as of ${showTime(keptTime / 1000)}.` +
              (waiting ? ` ${plural(waiting, "entry waits", "entries wait")} on this device.`
                       : ""));
  }
  return page;
}

/* ["plants", "3"] -> the plant page, etc. Unknown hashes go to Today. */
function pageOf(parts) {
  const [section, rawId] = parts;
  const id = rawId === undefined ? null : Number(rawId);
  if (id !== null && !(Number.isInteger(id) && id > 0)) {
    go("#/today");
    return null;
  }
  if (section === "today" && id === null) return todayPage();
  if (section === "plants") return id ? plantPage(id) : plantsPage();
  if (section === "journal") { /* the journal is on the plant's page */
    go(id ? `#/plants/${id}` : "#/plants");
    return null;
  }
  if (section === "history" && id === null) return historyPage();
  if (section === "types" && id === null) return typesPage();
  go(OLD_SECTIONS[section] || "#/today");
  return null;
}

/* Sends what waits, then keeps every page for offline use; again when
 * the device comes back online or the app back to the screen. */
export async function start() {
  try {
    queue = (await localGet("plants-queue")) || queue;
    /* Entries kept before keys were the server's get one now. */
    for (const e of queue.entries) if (!/^[0-9a-f]{32}$/.test(e.key)) e.key = newId();
  } catch (err) {
    setStatus(err.message, true);
  }
  const catchUp = () => sendQueue().then(keepAll);
  window.addEventListener("online", catchUp);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") catchUp();
  });
  catchUp();
}
