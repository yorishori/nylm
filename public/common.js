"use strict";

/*
 * nylm's one page: the app bar, the session (login / logout), the hash
 * router that loads each app (see "the apps" below), the job panel, and
 * what every app uses: helpers, forms, dropdown, calendar, colour picker.
 *
 * The server only serves files and JSON; everything the user sees is built
 * in JavaScript. Rule: data goes into the page with textContent (via el()),
 * never innerHTML.
 */

const app = document.getElementById("app");
const statusLine = document.getElementById("status");
const logoutButton = document.getElementById("logout");

/* ---- helpers ---------------------------------------------------------- */

/* el("button", {class: "btn", onclick: f}, "text", childNode, ...) */
function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, "");
    else if (value !== false && value != null) node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function setStatus(text, isError) {
  statusLine.textContent = text || "";
  statusLine.classList.toggle("error", Boolean(isError));
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/* Calls the JSON API. Resolves to the parsed body (null for 204). A
 * server out of reach rejects with an ApiError of status 0. */
async function api(method, path, body) {
  const options = { method, headers: {}, credentials: "same-origin" };
  if (body !== undefined || method !== "GET") {
    options.headers["Content-Type"] = "application/json";
    if (body !== undefined) options.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, options);
  } catch (err) {
    throw new ApiError(0, "Can't reach nylm: offline?");
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiError(res.status, (data && data.error) || res.statusText);
  }
  if (res.status === 202) pollJobs(); /* a job was started */
  return data;
}

/* A labelled form control. Custom controls (dropdown, calendar) are not
 * wrapped in <label>: a click on the label would also click their button. */
function field(label, control, hint) {
  const native = ["input", "textarea"].includes(control.tagName.toLowerCase());
  return el(native ? "label" : "div", { class: "field" }, el("span", {}, label), control,
            hint ? el("span", { class: "hint" }, hint) : null);
}

/*
 * A button that goes to another page. Everything that navigates looks like
 * a button; text is never a link.
 */
/*
 * A group that opens and closes: a button with label (text or nodes) and
 * the content it shows, made by content() when it first opens; aside:
 * buttons at the right end of its pill (none if null). -> an li for a
 * ul.fold-list.
 */
function foldGroup(label, content, aside) {
  const body = el("div", { class: "fold-body stack", hidden: true });
  const button = el("button", { class: "btn fold", type: "button", "aria-expanded": "false",
                                onclick: () => {
    if (!body.firstChild) body.append(content());
    body.hidden = !body.hidden;
    button.setAttribute("aria-expanded", String(!body.hidden));
  } }, label);
  const head = aside ? el("div", { class: "fold-row" }, button, el("span", { class: "fold-aside" }, aside))
                     : button;
  return el("li", { class: "stack" }, head, body);
}

/*
 * A form whose submit runs action(form). While it runs the form's buttons
 * are disabled; an error is shown in the form's .form-error line.
 */
function form(attrs, action, ...children) {
  const error = el("p", { class: "form-error", role: "alert" });
  const node = el("form", {
    ...attrs,
    class: attrs.class ? "form " + attrs.class : "form",
    onsubmit: async (e) => {
      e.preventDefault();
      const buttons = node.querySelectorAll("button");
      buttons.forEach((b) => { b.disabled = true; });
      if (e.submitter) e.submitter.classList.add("working");
      error.textContent = "";
      try {
        await action(node);
      } catch (err) {
        /* A lost session goes to the login form; anything else shows here. */
        if (!(err instanceof ApiError && err.status === 401 && handleError(err))) {
          error.textContent = err.message;
        }
      } finally {
        buttons.forEach((b) => { b.disabled = false; b.classList.remove("working"); });
      }
    },
  }, ...children, error);
  return node;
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

/* A spinner and text, for a part of a page that is still loading. */
function loadingNote(text = "Loading…") {
  return el("p", { class: "loading", role: "status" },
            el("span", { class: "spin", "aria-hidden": "true" }), text);
}

/* Runs fn() with button disabled and spinning until it settles; its result. */
async function working(button, fn) {
  button.disabled = true;
  button.classList.add("working");
  try {
    return await fn();
  } finally {
    button.disabled = false;
    button.classList.remove("working");
  }
}

/* A form error raised before anything is sent. */
function invalid(message) {
  return new Error(message);
}

/* ---- pictures --------------------------------------------------------- */

const JPEG_QUALITIES = [0.9, 0.8, 0.7, 0.6];

/* Reads a picture file into a bitmap, or rejects with a message. */
async function loadBitmap(file) {
  try {
    return await createImageBitmap(file);
  } catch (err) {
    throw new Error("That file is not a picture this browser can read.");
  }
}

/* The canvas as a JPEG blob of the given quality. */
function jpegBlob(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("The picture could not be made."))),
                  "image/jpeg", quality);
  });
}

/*
 * The bitmap scaled to at most side pixels (never up) as a JPEG of at most
 * maxBytes, lowering the quality, then the size, until it fits. The
 * picture is made in the browser: the server never decodes one. Resolves
 * to {canvas, blob}.
 */
async function scaledJpeg(bitmap, side, maxBytes) {
  let scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
  for (;;) {
    const canvas = el("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#000"; /* transparency becomes black */
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const q of JPEG_QUALITIES) {
      const blob = await jpegBlob(canvas, q);
      if (blob.size <= maxBytes) return { canvas, blob };
    }
    if (canvas.width <= 1 && canvas.height <= 1) {
      throw new Error("The picture could not be made small enough.");
    }
    scale *= 0.75;
  }
}

/* A blob as base64 (what the server takes). */
function base64Of(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(String(reader.result).split(",")[1] || ""));
    reader.addEventListener("error", () => reject(new Error("The picture could not be read.")));
    reader.readAsDataURL(blob);
  });
}

/*
 * Asks before something that can not be undone, in a dialog in the app's
 * own look (its stylesheet's colours): the question, Cancel, and yes, the
 * button that does it. Resolves true when yes is pressed; false on
 * Cancel, Escape or a press beside the dialog.
 */
function sure(question, yes) {
  return new Promise((resolve) => {
    const cancel = el("button", { class: "btn", type: "button" }, "Cancel");
    const ok = el("button", { class: "btn danger", type: "button" }, yes);
    const box = el("dialog", { class: "sure" }, el("p", {}, question),
                   el("div", { class: "actions" }, cancel, ok));
    const done = (answer) => {
      box.close();
      box.remove();
      resolve(answer);
    };
    cancel.addEventListener("click", () => done(false));
    ok.addEventListener("click", () => done(true));
    box.addEventListener("cancel", (e) => {
      e.preventDefault();
      done(false);
    });
    box.addEventListener("click", (e) => {
      if (e.target === box) done(false); /* the backdrop */
    });
    document.body.append(box);
    box.showModal();
    cancel.focus();
  });
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/* A new id, made on this device (it may be offline): 32 random lowercase
 * hex characters, as the server's notes and plant entries take them. */
function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/* A page-unique id for aria references. */
let idSeq = 0;
function uniqueId(prefix) {
  return `${prefix}-${++idSeq}`;
}

/* ---- dates ------------------------------------------------------------- */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July",
                     "August", "September", "October", "November", "December"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday",
                   "Saturday"];

function pad2(n) {
  return String(n).padStart(2, "0");
}

function isoDate(y, m, d) {
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

/* "YYYY-MM-DD" -> {y, m, d} */
function parseDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return { y, m, d };
}

/* Today as "YYYY-MM-DD" in local time. */
function today() {
  const d = new Date();
  return isoDate(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

/* "2026-10-04" -> "Sun 4 Oct" (this year) or "4 Oct 2027". */
function showDate(iso) {
  const { y, m, d } = parseDate(iso);
  const date = new Date(y, m - 1, d);
  if (y === new Date().getFullYear()) return `${DAYS[date.getDay()]} ${d} ${MONTHS[m - 1]}`;
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

/* "3 Mar" for a month/day pair. */
function showMonthDay(month, day) {
  return `${day} ${MONTHS[month - 1]}`;
}

/* Days in a month (1-12); 2000 is a leap year, used when there is no year. */
function daysInMonth(y, m) {
  return new Date(y, m, 0).getDate();
}

/* ---- popovers ---------------------------------------------------------- */

/*
 * At most one dropdown or calendar is open. A press outside it or Escape
 * closes it; Escape also returns focus to the control that opened it.
 */
let openPopover = null; /* { owner, close(refocus) } */

function popoverOpened(owner, pop, close) {
  if (openPopover && openPopover.owner !== owner) openPopover.close(false);
  openPopover = { owner, close };
  /* Keep it on screen: open towards the left if it would overflow the
   * right edge, and upwards if it would overflow the bottom and there is
   * more room above the control. (A floating popup places itself.) */
  pop.classList.remove("align-right", "open-up");
  if (!pop.getBoundingClientRect || pop.classList.contains("floating")) return;
  const r = pop.getBoundingClientRect();
  if (r.right > window.innerWidth - 8) pop.classList.add("align-right");
  const at = owner.getBoundingClientRect();
  if (r.bottom > window.innerHeight - 8 && at.top > window.innerHeight - at.bottom) {
    pop.classList.add("open-up");
  }
}

function popoverClosed(owner) {
  if (openPopover && openPopover.owner === owner) openPopover = null;
}

document.addEventListener("pointerdown", (e) => {
  if (openPopover && !openPopover.owner.contains(e.target)) openPopover.close(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && openPopover) {
    e.preventDefault();
    openPopover.close(true);
  }
});

/* ---- dropdown ---------------------------------------------------------- */

/*
 * A dropdown in place of <select>. options: [{value, label, render?}], where
 * render() returns what to show (e.g. a coloured chip) instead of label.
 * The returned element has .value and fires a bubbling "change" event;
 * onchange(value) is called too.
 *
 * Keys: Enter / Space / arrows open it; arrows, Home, End move; Enter or
 * Space chooses; a letter jumps to the next option starting with it.
 */
function dropdown({ label, options, value, onchange }) {
  let index = Math.max(0, options.findIndex((o) => o.value === value));
  let active = index;
  const show = (o) => (o.render ? o.render() : o.label);

  const current = el("span", { class: "picker-value" });
  const button = el("button", { type: "button", class: "picker-btn select",
                                "aria-haspopup": "listbox", "aria-expanded": "false" }, current);
  const listId = uniqueId("list");
  const list = el("ul", { class: "popover listbox", role: "listbox", id: listId, tabindex: "-1",
                          "aria-label": label, hidden: true });
  const items = options.map((o, i) => el("li", {
    role: "option", id: `${listId}-${i}`, class: "option",
    onclick: () => choose(i),
    onpointermove: () => highlight(i),
  }, show(o)));
  list.append(...items);
  const wrap = el("div", { class: "picker" }, button, list);

  function render() {
    current.replaceChildren(show(options[index]));
    button.setAttribute("aria-label", `${label}: ${options[index].label}`);
    items.forEach((li, i) => li.setAttribute("aria-selected", String(i === index)));
  }
  function highlight(i) {
    active = i;
    items.forEach((li, j) => li.classList.toggle("active", j === i));
    list.setAttribute("aria-activedescendant", items[i].id);
    if (items[i].scrollIntoView) items[i].scrollIntoView({ block: "nearest" });
  }
  function open() {
    list.hidden = false;
    button.setAttribute("aria-expanded", "true");
    popoverOpened(wrap, list, close);
    highlight(index);
    list.focus();
  }
  function close(refocus) {
    list.hidden = true;
    button.setAttribute("aria-expanded", "false");
    popoverClosed(wrap);
    if (refocus) button.focus();
  }
  function choose(i) {
    const changed = i !== index;
    index = i;
    render();
    close(true);
    if (changed) {
      if (onchange) onchange(options[i].value);
      wrap.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  button.addEventListener("click", () => (list.hidden ? open() : close(false)));
  button.addEventListener("keydown", (e) => {
    if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) {
      e.preventDefault();
      open();
    }
  });
  list.addEventListener("keydown", (e) => {
    const last = options.length - 1;
    if (e.key === "ArrowDown") highlight(Math.min(active + 1, last));
    else if (e.key === "ArrowUp") highlight(Math.max(active - 1, 0));
    else if (e.key === "Home") highlight(0);
    else if (e.key === "End") highlight(last);
    else if (e.key === "Enter" || e.key === " ") choose(active);
    else if (e.key === "Tab") { close(false); return; }
    else if (e.key.length === 1) {
      const letter = e.key.toLowerCase();
      for (let step = 1; step <= options.length; step++) {
        const i = (active + step) % options.length;
        if (options[i].label.toLowerCase().startsWith(letter)) {
          highlight(i);
          break;
        }
      }
    } else return;
    e.preventDefault();
  });

  Object.defineProperty(wrap, "value", { get: () => options[index].value });
  render();
  return wrap;
}

/* ---- calendar ---------------------------------------------------------- */

const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];

/*
 * A month grid. start {y, m, d} is the day that has focus first; selected is
 * the chosen day (or null). Without a year (yearless) the months cycle and
 * there is no weekday row. isDisabled(y, m, d) greys days out (they can
 * still be focused, not picked). onPick(y, m, d). footer: extra buttons.
 *
 * Keys on a day: arrows move a day / a week, PageUp / PageDown a month,
 * Home / End the first / last day, Enter or Space picks.
 */
function calendar({ yearless, start, selected, isDisabled, onPick, footer }) {
  let active = { ...start };
  const root = el("div", { class: "calendar" });
  const now = parseDate(today());

  function moveDays(n) {
    const t = new Date(active.y, active.m - 1, active.d + n);
    active = { y: yearless ? 2000 : t.getFullYear(), m: t.getMonth() + 1, d: t.getDate() };
    render(true);
  }
  function moveMonths(n) {
    const index = active.m - 1 + n;
    const y = yearless ? 2000 : active.y + Math.floor(index / 12);
    const m = ((index % 12) + 12) % 12 + 1;
    active = { y, m, d: Math.min(active.d, daysInMonth(y, m)) };
    render(true);
  }

  function dayButton(d) {
    const { y, m } = active;
    const off = Boolean(isDisabled && isDisabled(y, m, d));
    const chosen = Boolean(selected && selected.m === m && selected.d === d &&
                           (yearless || selected.y === y));
    const isToday = !yearless && now.y === y && now.m === m && now.d === d;
    const weekday = yearless ? "" : DAY_NAMES[new Date(y, m - 1, d).getDay()] + " ";
    const classes = ["cal-day", chosen ? "selected" : "", isToday ? "today" : ""];
    return el("button", {
      type: "button",
      class: classes.filter(Boolean).join(" "),
      tabindex: d === active.d ? "0" : "-1",
      "aria-pressed": String(chosen),
      "aria-disabled": off ? "true" : null,
      "aria-label": `${weekday}${d} ${MONTH_NAMES[m - 1]}${yearless ? "" : " " + y}` +
                    (isToday ? ", today" : ""),
      onclick: () => { if (!off) onPick(y, m, d); },
    }, String(d));
  }

  function render(focus) {
    const { y, m } = active;
    const blanks = yearless ? 0 : (new Date(y, m - 1, 1).getDay() + 6) % 7; /* Monday first */
    const days = [];
    for (let i = 0; i < blanks; i++) days.push(el("span", { class: "cal-blank" }));
    for (let d = 1; d <= daysInMonth(y, m); d++) days.push(dayButton(d));
    /* replaceChildren would turn a null into the text "null": filter them. */
    root.replaceChildren(...[
      el("div", { class: "cal-head" },
        el("button", { type: "button", class: "btn cal-nav", "aria-label": "Previous month",
                       onclick: () => moveMonths(-1) }, "‹"),
        el("strong", { "aria-live": "polite" },
           yearless ? MONTH_NAMES[m - 1] : `${MONTH_NAMES[m - 1]} ${y}`),
        el("button", { type: "button", class: "btn cal-nav", "aria-label": "Next month",
                       onclick: () => moveMonths(1) }, "›")),
      yearless ? null
               : el("div", { class: "cal-week", "aria-hidden": "true" },
                    WEEKDAYS.map((w) => el("span", {}, w))),
      el("div", { class: "cal-grid" }, days),
      footer,
    ].filter(Boolean));
    if (focus) root.focusDay();
  }

  root.focusDay = () => {
    const b = root.querySelector(".cal-day[tabindex=\"0\"]");
    if (b) b.focus();
  };
  root.addEventListener("keydown", (e) => {
    if (!e.target.classList || !e.target.classList.contains("cal-day")) return;
    const moves = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    if (e.key in moves) moveDays(moves[e.key]);
    else if (e.key === "PageUp") moveMonths(-1);
    else if (e.key === "PageDown") moveMonths(1);
    else if (e.key === "Home") moveDays(1 - active.d);
    else if (e.key === "End") moveDays(daysInMonth(active.y, active.m) - active.d);
    else return;
    e.preventDefault();
  });
  render(false);
  return root;
}

/*
 * The button + popover around a calendar. text() is what the button shows;
 * build(close) makes the calendar each time it opens.
 */
function calendarPicker(label, text, build) {
  const shown = el("span", { class: "picker-value" });
  const button = el("button", { type: "button", class: "picker-btn date",
                                "aria-haspopup": "dialog", "aria-expanded": "false" }, shown);
  const pop = el("div", { class: "popover", role: "dialog", "aria-label": label, hidden: true });
  const wrap = el("div", { class: "picker" }, button, pop);

  function close(refocus) {
    pop.hidden = true;
    button.setAttribute("aria-expanded", "false");
    popoverClosed(wrap);
    if (refocus) button.focus();
  }
  function open() {
    const cal = build(close);
    pop.replaceChildren(cal);
    pop.hidden = false;
    button.setAttribute("aria-expanded", "true");
    popoverOpened(wrap, pop, close);
    cal.focusDay();
  }
  button.addEventListener("click", () => (pop.hidden ? open() : close(false)));
  wrap.refresh = () => {
    const t = text();
    shown.textContent = t;
    button.setAttribute("aria-label", `${label}: ${t}`);
  };
  wrap.changed = () => {
    wrap.refresh();
    wrap.dispatchEvent(new Event("change", { bubbles: true }));
  };
  return wrap;
}

/*
 * A date ("YYYY-MM-DD") picked on a calendar. max: latest allowed date.
 * nullable: offers "Clear" and allows no date (value null).
 */
function datePicker({ label, value, max, nullable }) {
  let current = value || null;
  const picker = calendarPicker(label, () => (current ? showDate(current) : "Not set"), (close) => {
    const pick = (iso) => {
      current = iso;
      close(true);
      picker.changed();
    };
    const t = today();
    const startIso = current || (max && t > max ? max : t);
    const footer = el("div", { class: "cal-foot" },
      !max || t <= max
        ? el("button", { type: "button", class: "btn", onclick: () => pick(t) }, "Today")
        : null,
      nullable
        ? el("button", { type: "button", class: "btn", onclick: () => pick(null) }, "Clear")
        : null);
    return calendar({
      start: parseDate(startIso),
      selected: current ? parseDate(current) : null,
      isDisabled: (y, m, d) => Boolean(max) && isoDate(y, m, d) > max,
      onPick: (y, m, d) => pick(isoDate(y, m, d)),
      footer,
    });
  });
  Object.defineProperty(picker, "value", { get: () => current });
  picker.refresh();
  return picker;
}

/* A day of the year with no year ({month, day}; 29 Feb allowed). */
function monthDayPicker({ label, month, day }) {
  let current = { month, day };
  const picker = calendarPicker(label, () => showMonthDay(current.month, current.day),
    (close) => calendar({
      yearless: true,
      start: { y: 2000, m: current.month, d: current.day },
      selected: { y: 2000, m: current.month, d: current.day },
      onPick: (y, m, d) => {
        current = { month: m, day: d };
        close(true);
        picker.changed();
      },
    }));
  Object.defineProperty(picker, "value", { get: () => ({ ...current }) });
  picker.refresh();
  return picker;
}

/* ---- colours ----------------------------------------------------------- */

/* The palette for things people name (plants, care types, ...). Must match
 * CARE_COLOR_NAMES in src/care.h. Rose and peach are kept for urgency. */
const COLORS = ["butter", "lime", "mint", "teal", "sky", "periwinkle", "lavender", "orchid"];

/* The first palette colour not in used (or the least used one). */
function nextColor(used) {
  const counts = new Map(COLORS.map((c) => [c, 0]));
  for (const c of used) if (counts.has(c)) counts.set(c, counts.get(c) + 1);
  return COLORS.reduce((best, c) => (counts.get(c) < counts.get(best) ? c : best));
}

/* Round colour swatches to pick from; .value is the chosen name. */
function colorPicker(selected) {
  const name = uniqueId("color");
  const node = el("fieldset", { class: "swatches" },
    el("legend", { class: "hint" }, "Colour"),
    COLORS.map((c) => el("label", { class: `swatch c-${c}` },
      el("input", { type: "radio", name, value: c, checked: c === selected, "aria-label": c }))));
  Object.defineProperty(node, "value", {
    get: () => node.querySelector(`input[name=${name}]:checked`).value,
  });
  return node;
}

/* ---- server jobs ------------------------------------------------------ */

/* How often a page checks back on something running on the server. */
const POLL_MS = 3000;

/* "3.2 MB" */
function showSize(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${i ? v.toFixed(1) : v} ${units[i]}`;
}

/* "3 d 4 h", "4 h 12 min", "12 min" */
function showDuration(seconds) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d) return `${d} d ${h} h`;
  if (h) return `${h} h ${m} min`;
  return `${m} min`;
}

/* A unix time as "Sat 3 Oct 14:05". */
function showTime(ts) {
  if (!ts) return "—";
  const d = new Date(ts * 1000);
  return `${showDate(isoDate(d.getFullYear(), d.getMonth() + 1, d.getDate()))} ` +
         `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/*
 * A hidden password form that starts something on the server (POST path
 * with extra and the password), then runs then() (default: shows the page
 * again); node.open() shows it. intro says what it starts, started goes to
 * the status line.
 */
function passwordForm(path, extra, intro, submitLabel, started, then = refresh) {
  const password = el("input", { type: "password", name: "password", required: true,
                                 autocomplete: "current-password" });
  const node = form({ class: "raised", hidden: true }, async () => {
    try {
      await api("POST", path, { ...extra, password: password.value });
    } finally {
      password.value = "";
    }
    setStatus(started);
    then();
  },
    el("p", {}, intro),
    field("Password", password, "Starting it needs your password again."),
    el("div", { class: "actions" },
      el("button", { class: "btn go", type: "submit" }, submitLabel),
      el("button", { class: "btn", type: "button", onclick: () => { node.hidden = true; } },
         "Cancel")));
  node.open = () => {
    node.hidden = false;
    password.focus();
  };
  return node;
}

/*
 * While the service whose state GET path gives (running) runs, checks back
 * every few seconds; when it ends, says done and shows the page again.
 * Stops when node is no longer on the page.
 */
function watchRunning(path, node, done) {
  const poll = async () => {
    if (!node.isConnected) return;
    try {
      const now = await api("GET", path);
      if (!node.isConnected) return;
      if (now.running) setTimeout(poll, POLL_MS);
      else {
        setStatus(done);
        refresh();
      }
    } catch (err) {
      handleError(err);
    }
  };
  setTimeout(poll, POLL_MS);
}

/* Items shown at a time in a long list. */
const LIST_STEP = 200;

/* A long list (ul of class cls) shown LIST_STEP items at a time, with Show
 * more. render(item) -> li. -> [list, its actions]. */
function steppedList(cls, items, render) {
  const list = el("ul", { class: cls });
  const more = el("button", { class: "btn", type: "button" }, "Show more");
  let shown = 0;
  const show = () => {
    list.append(...items.slice(shown, shown + LIST_STEP).map(render));
    shown += LIST_STEP;
    more.hidden = items.length <= shown;
  };
  more.addEventListener("click", show);
  show();
  return [list, el("div", { class: "actions" }, more)];
}

/* What each of Navidrome's scans (or checks) is for: Library and Music. */
const NAVIDROME_REASON = { sync: "to sync", "before-write": "before the write", "after-write": "after the write",
                           "before-move": "before the move", "after-move": "after the move",
                           "after-qobuz": "after the Qobuz downloads" };

/* ---- data kept on this device ------------------------------------------ */

/*
 * A small key-value store in this browser (IndexedDB), for the apps that
 * work offline. Each app keeps its data under its own key; a value with
 * `unsynced` > 0 has changes the server has not got yet. Logging out
 * clears it all.
 */
let localDbOpen = null;

function localDb() {
  if (!localDbOpen) {
    localDbOpen = new Promise((resolve, reject) => {
      const req = indexedDB.open("nylm", 1);
      req.addEventListener("upgradeneeded", () => req.result.createObjectStore("kv"));
      req.addEventListener("success", () => resolve(req.result));
      req.addEventListener("error", () => {
        localDbOpen = null;
        reject(new Error("This browser can't keep data on this device."));
      });
    });
  }
  return localDbOpen;
}

/* Runs fn(store) in a transaction; resolves to its request's result. */
async function localRun(mode, fn) {
  const db = await localDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("kv", mode);
    const req = fn(tx.objectStore("kv"));
    tx.addEventListener("complete", () => resolve(req.result));
    tx.addEventListener("error", () => reject(new Error("Saving on this device failed: " +
                                                        (tx.error && tx.error.message))));
    tx.addEventListener("abort", () => reject(new Error("Saving on this device failed: " +
                                                        (tx.error && tx.error.message))));
  });
}

function localGet(key) {
  return localRun("readonly", (store) => store.get(key));
}

function localSet(key, value) {
  return localRun("readwrite", (store) => store.put(value, key));
}

/* How many changes on this device the server has not got yet. */
async function localUnsynced() {
  const values = await localRun("readonly", (store) => store.getAll());
  return values.reduce((n, v) => n + ((v && v.unsynced) || 0), 0);
}

function localClear() {
  return localRun("readwrite", (store) => store.clear());
}

/* ---- the apps ------------------------------------------------------------ */

/*
 * nylm is one page: this file, then each app as an ES module
 * (public/<id>/<id>.js), imported when it is first opened. A module exports
 * route(parts) -> Promise of its page, or null if it went elsewhere, and
 * may export start(), run once when it is first opened. Its stylesheet is
 * on only while it shows. Home is the app "".
 */
const APP_LIST = [
  { id: "", name: "Home", module: "/home.js", css: null },
  { id: "notes", name: "Notes", module: "/notes/notes.js", css: "/notes/notes.css" },
  { id: "plants", name: "Plants", module: "/plants/plants.js", css: "/plants/plants.css" },
  { id: "library", name: "Library", module: "/library/library.js", css: "/library/library.css" },
  { id: "music", name: "Music", module: "/music/music.js", css: "/music/music.css" },
  { id: "server", name: "Server", module: "/server/server.js", css: "/server/server.css" },
];

/* The id of the app showing (null before the first). */
let currentApp = null;
const appModules = new Map(); /* id -> Promise of the started module */
const appSheets = new Map();  /* id -> its <link> */

/* Each render bumps this; a render that finds it changed was overtaken. */
let renderSeq = 0;

/* "#/music/album/3" -> ["music", "album", "3"] */
function hashAll() {
  return location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
}

/* The app a hash's parts are for (home if the first is not an app's id). */
function appOf(all) {
  return APP_LIST.find((a) => a.id && a.id === all[0]) || APP_LIST[0];
}

/* "#/album/3" (a path in the app showing) -> "#/music/album/3". */
function appHref(path) {
  const rest = path.replace(/^#\/?/, "");
  return "#/" + [currentApp, rest].filter(Boolean).join("/");
}

/* Goes to a path in the app showing ("#/album/3"). */
function go(hash) {
  const target = appHref(hash);
  if (location.hash === target) refresh();
  else location.hash = target;
}

/* A link in the app showing, styled as a button. */
function navButton(label, href, extra) {
  return el("a", { class: extra ? "btn " + extra : "btn",
                   href: href.startsWith("#") ? appHref(href) : href }, label);
}

/*
 * An app's page: its title, its sections as tabs ([[key, label]], each a
 * link to "#/key" in the app; the one shown is active), then content.
 */
function appPage(title, tabs, active, ...content) {
  return el("section", { class: "page" },
    el("header", { class: "app-head" },
      el("h1", { class: "visually-hidden" }, title), /* the bar names the app */
      el("nav", { class: "tabs", "aria-label": `${title} sections` },
        tabs.map(([key, label]) =>
          el("a", { href: appHref(`#/${key}`), "data-tab": key,
                    "aria-current": key === active ? "page" : null }, label)))),
    ...content);
}

/* Imports app a (its stylesheet first) and starts it, once. */
function loadApp(a) {
  if (!appModules.has(a.id)) {
    const loading = (async () => {
      if (a.css) {
        const link = el("link", { rel: "stylesheet", href: a.css });
        const ready = new Promise((resolve, reject) => {
          link.addEventListener("load", resolve);
          link.addEventListener("error", () => reject(new TypeError(a.css)));
        });
        document.head.append(link);
        appSheets.set(a.id, link);
        await ready;
      }
      const mod = await import(a.module);
      if (mod.start) await mod.start();
      return mod;
    })();
    /* A failed load (offline) is tried again next time. */
    appModules.set(a.id, loading.catch((err) => {
      appModules.delete(a.id);
      throw err;
    }));
  }
  return appModules.get(a.id);
}

/* Makes a the app showing: its stylesheet, the title, the app bar. */
function showApp(a) {
  if (currentApp !== a.id) {
    setStatus(""); /* the last app's news */
    app.replaceChildren(loadingNote());
  }
  currentApp = a.id;
  for (const [id, link] of appSheets) link.disabled = id !== a.id;
  document.title = a.id ? `${a.name} · nylm` : "nylm";
  appName.textContent = a.id ? a.name : "";
  for (const link of appMenu.querySelectorAll("a")) {
    link.toggleAttribute("aria-current", link.dataset.app === a.id);
  }
}

/* Builds the page of the hash again, e.g. after a change was saved. */
async function refresh() {
  const seq = ++renderSeq;
  showBar(true);
  if (openPopover) popoverClosed(openPopover.owner);
  const all = hashAll();
  const a = appOf(all);
  try {
    let mod;
    try {
      mod = await loadApp(a);
    } catch (err) {
      /* An app that is not kept on the device needs the server. */
      throw err instanceof TypeError
        ? new ApiError(0, `${a.name} needs nylm, which can't be reached: offline?`)
        : err;
    }
    if (seq !== renderSeq) return;
    showApp(a);
    /* A page that takes a moment dims the one before it, with a bar on top. */
    const slow = setTimeout(() => { if (seq === renderSeq) app.classList.add("pending"); }, 150);
    try {
      const page = await mod.route(a.id ? all.slice(1) : all);
      if (page && seq === renderSeq) app.replaceChildren(page);
    } finally {
      clearTimeout(slow);
      if (seq === renderSeq) app.classList.remove("pending");
    }
  } catch (err) {
    if (seq === renderSeq) handleError(err);
  }
}

/* ---- session ------------------------------------------------------------- */

/* The app bar's parts that need a login. */
function showBar(loggedIn) {
  logoutButton.hidden = !loggedIn;
  brand.disabled = !loggedIn;
  if (!loggedIn) appName.textContent = "";
  jobsBox.hidden = !loggedIn;
  if (loggedIn && jobsTimer === null) pollJobs();
}

function renderLogin() {
  renderSeq++; /* drop any page still loading */
  showBar(false);
  const password = el("input", { type: "password", name: "password", required: true,
                                 autocomplete: "current-password" });
  app.replaceChildren(form({ class: "raised login" }, async () => {
    setStatus("Checking…");
    try {
      await api("POST", "/api/login", { password: password.value });
    } catch (err) {
      password.value = "";
      password.focus();
      setStatus("");
      throw err;
    }
    setStatus("");
    refresh();
  },
    el("h1", {}, "nylm"),
    field("Password", password),
    el("div", { class: "actions" }, el("button", { class: "btn go", type: "submit" }, "Log in"))));
  password.focus();
}

/*
 * A 401 means the session is gone: show the login form (returns true). Any
 * other error goes to the status line; the caller may also show it inline.
 */
function handleError(err) {
  if (err instanceof ApiError && err.status === 401) {
    if (!app.querySelector(".login")) {
      setStatus("Please log in");
      renderLogin();
      return true;
    }
    return false; /* wrong password: the login form shows it */
  }
  setStatus(err.message || String(err), true);
  return false;
}

/* ---- jobs ------------------------------------------------------------------ */

/*
 * The app bar's Jobs button: how many of nylm's jobs run (GET /api/jobs,
 * every app's), and a panel that lists them and the ones that failed,
 * each a link to its app. It checks every POLL_MS while one runs, else
 * every JOBS_IDLE_MS, and at once after a job was started (a 202).
 */
const JOBS_IDLE_MS = 30000;
let jobsTimer = null;

function jobRunning(j) {
  return j.queued || ["active", "activating", "deactivating", "reloading"].includes(j.active);
}

function jobItem(j, when) {
  return el("li", {},
    el("a", { href: `#/${j.app}` }, j.label),
    el("span", { class: "muted" }, ` ${when}`));
}

function showJobs(list) {
  const running = list.filter(jobRunning);
  const failed = list.filter((j) => !jobRunning(j) && j.active === "failed");
  jobsButton.textContent = running.length ? `Jobs: ${running.length} running` : "Jobs";
  jobsButton.classList.toggle("busy", running.length > 0);
  jobsButton.classList.toggle("bad", failed.length > 0);
  jobsPanel.replaceChildren(...[
    el("h2", {}, "Running"),
    running.length
      ? el("ul", {}, running.map((j) => jobItem(j, j.started ? `since ${showTime(j.started)}`
                                                              : "waiting to start")))
      : el("p", { class: "muted" }, "Nothing runs."),
    failed.length ? el("h2", {}, "Failed") : null,
    failed.length
      ? el("ul", {}, failed.map((j) => jobItem(j, j.ended ? showTime(j.ended) : "")))
      : null].filter(Boolean));
}

async function pollJobs() {
  clearTimeout(jobsTimer);
  jobsTimer = null;
  if (document.visibilityState !== "visible" || logoutButton.hidden) return;
  let running = false;
  try {
    const { jobs } = await api("GET", "/api/jobs");
    showJobs(jobs);
    running = jobs.some(jobRunning);
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return;
    jobsButton.textContent = "Jobs: ?";
  }
  if (!logoutButton.hidden) jobsTimer = setTimeout(pollJobs, running ? POLL_MS : JOBS_IDLE_MS);
}

function toggleJobs() {
  const open = jobsPanel.hidden;
  const close = (refocus) => {
    jobsPanel.hidden = true;
    jobsButton.setAttribute("aria-expanded", "false");
    popoverClosed(jobsBox);
    if (refocus) jobsButton.focus();
  };
  if (!open) {
    close(false);
    return;
  }
  jobsPanel.hidden = false;
  jobsButton.setAttribute("aria-expanded", "true");
  popoverOpened(jobsBox, jobsPanel, close);
  pollJobs();
}

/* ---- start ------------------------------------------------------------------ */

/* The app picker: the brand opens a menu of Home and the apps; next to it
 * the bar names the app showing (nothing on Home). */
const brand = document.querySelector(".brand");
const appName = el("span", { class: "app-name" });
const appMenu = el("ul", { id: "app-menu", class: "popover app-menu", role: "menu", hidden: true },
  APP_LIST.map((a) => el("li", { role: "none" },
    el("a", { role: "menuitem", href: a.id ? `#/${a.id}` : "#/", "data-app": a.id }, a.name))));
const appPicker = el("div", { class: "app-picker" });

function closeAppMenu(refocus) {
  if (appMenu.hidden) return;
  appMenu.hidden = true;
  brand.setAttribute("aria-expanded", "false");
  popoverClosed(appPicker);
  if (refocus) brand.focus();
}

function toggleAppMenu() {
  if (!appMenu.hidden) {
    closeAppMenu(false);
    return;
  }
  appMenu.hidden = false;
  brand.setAttribute("aria-expanded", "true");
  popoverOpened(appPicker, appMenu, closeAppMenu);
  const current = appMenu.querySelector("a[aria-current]") || appMenu.querySelector("a");
  current.focus();
}
const jobsButton = el("button", { class: "btn jobs", type: "button", "aria-expanded": "false",
                                  "aria-controls": "jobs-panel", onclick: toggleJobs }, "Jobs");
const jobsPanel = el("div", { id: "jobs-panel", class: "jobs-panel raised", hidden: true });
const jobsBox = el("div", { class: "jobs-box", hidden: true }, jobsButton, jobsPanel);

async function startShell() {
  /* The service worker keeps the pages for offline use and makes nylm an
   * app a phone can install. Browsers have it only over HTTPS. */
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js")
      .catch((err) => setStatus("Offline use is off: " + err.message, true));
  }
  brand.replaceWith(appPicker);
  appPicker.append(brand, appMenu);
  appPicker.after(appName);
  brand.addEventListener("click", toggleAppMenu);
  appMenu.addEventListener("click", (e) => {
    if (e.target.closest("a")) closeAppMenu(false);
  });
  appMenu.addEventListener("keydown", (e) => {
    const links = [...appMenu.querySelectorAll("a")];
    const at = links.indexOf(document.activeElement);
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    links[(at + (e.key === "ArrowDown" ? 1 : links.length - 1)) % links.length].focus();
  });
  logoutButton.before(jobsBox);
  logoutButton.addEventListener("click", async () => {
    /* What this device keeps goes with the session. */
    try {
      const unsynced = await localUnsynced();
      if (unsynced && !await sure(`${plural(unsynced, "change", "changes")} on this device ` +
                            "did not reach nylm yet. Log out and lose them?", "Log out")) return;
      await api("POST", "/api/logout");
      await localClear();
      if (window.caches) await caches.delete("nylm-photos"); /* public/sw.js's PHOTOS */
      setStatus("Logged out");
    } catch (err) {
      setStatus("Logout failed: " + err.message, true);
      return;
    }
    renderLogin();
  });
  window.addEventListener("hashchange", refresh);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !logoutButton.hidden) pollJobs();
  });
  try {
    await api("GET", "/api/session");
    refresh();
  } catch (err) {
    /* Out of reach: an app that works offline shows what it has. */
    if (err instanceof ApiError && err.status === 0) refresh();
    else handleError(err);
  }
}

startShell();
