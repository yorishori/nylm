/*
 * Server app, a module of nylm's one page (public/common.js). Sections, after #/server:
 *   #/overview     what needs attention (every tab's problems, each with what
 *                  fixes it), then the machine's health in figures
 *   #/services     the units in NYLM_UNITS and nylm, then the Docker
 *                  containers by compose project: state, log, restart
 *   #/network      WireGuard's peers (name them) and the open ports
 *   #/storage      the disks: room, SMART health, what takes the room
 *   #/maintenance  updates, reboot, backups, and the latest actions
 *
 * Reads never ask for anything; every button that changes the machine asks
 * for the password again in a dialog, and the server records it (latest
 * actions). Long work is a job (a systemd unit): its row shows its state,
 * checks back while it runs, and opens its log. The look: server.css.
 */

const TABS = [["overview", "Overview"], ["services", "Services"], ["network", "Network"],
              ["storage", "Storage"], ["maintenance", "Maintenance"]];

/* Where the tabs of before went. */
const OLD_TABS = { system: "overview", containers: "services", updates: "maintenance",
                   backups: "maintenance" };

function shell(active, ...content) {
  const page = appPage("Server", TABS, active, ...content);
  page.classList.add("srv");
  scrollHints(page.querySelector(".tabs"));
  return page;
}

/* A tab bar wider than the screen fades where more tabs hide (classes
 * more-left, more-right), and shows the current tab. */
function scrollHints(tabs) {
  const mark = () => {
    tabs.classList.toggle("more-left", tabs.scrollLeft > 2);
    tabs.classList.toggle("more-right", tabs.scrollLeft + tabs.clientWidth < tabs.scrollWidth - 2);
  };
  tabs.addEventListener("scroll", mark, { passive: true });
  new ResizeObserver(mark).observe(tabs);
  requestAnimationFrame(() => {
    const current = tabs.querySelector("[aria-current]");
    if (current && tabs.scrollWidth > tabs.clientWidth) {
      tabs.scrollLeft = current.offsetLeft + current.offsetWidth / 2 - tabs.clientWidth / 2;
    }
    mark();
  });
}

/* ---- parts ---------------------------------------------------------------- */

/* A value: monospace. */
function v(text) {
  return el("span", { class: "v" }, text);
}

/* A section: its title (and a count, and what goes on the right), then content. */
function sec(title, count, aside, ...content) {
  return el("section", { class: "sec" },
    el("header", {},
      el("h2", {}, title, count == null ? null
        : el("span", { class: `n ${count.bad ? "bad" : ""}` }, String(count.n ?? count))),
      aside ? el("span", { class: "aside" }, aside) : null),
    ...content);
}

/* Status: a dot and a word. kind: ok, run, warn, bad or idle. */
function st(kind, word) {
  return el("span", { class: `st ${kind}` }, word);
}

/*
 * One row: status, a title (with a tag), detail lines, buttons, and what
 * opens under it (more). Every list on these pages is made of them.
 */
function row({ kind, word, title, tag, detail, acts, more }) {
  return el("li", { class: "row" },
    st(kind, word),
    el("div", { class: "main" },
      el("div", { class: "title" }, [title].flat(Infinity), tag ? el("span", { class: "tag" }, tag) : null),
      [detail].flat().filter(Boolean).map((d) => el("div", { class: "detail" }, d))),
    el("div", { class: "acts" }, acts || []),
    more || null);
}

function rows(items, empty) {
  return items.length ? el("ul", { class: "rows" }, items)
                      : el("p", { class: "note" }, empty);
}

/* One line: the parts that are there, " · " between them; null if none. */
function dots(...parts) {
  const there = parts.flat(2).filter((p) => p != null && p !== false && p !== "");
  return there.length ? el("span", {}, there.flatMap((p, i) => (i ? [" · ", p] : [p]))) : null;
}

function button(label, onclick, variant) {
  return el("button", { class: variant ? `btn ${variant}` : "btn", type: "button", onclick }, label);
}

function link(label, href) {
  return el("a", { class: "btn", href: href.startsWith("#") ? appHref(href) : href,
                   ...(href.startsWith("#") ? {} : { target: "_blank", rel: "noopener noreferrer" }) },
            label);
}

/* A bar filled to fraction (0..1), coloured when nearly full (unless it
 * only compares sizes: plain). */
function meter(fraction, label, plain) {
  const f = Math.min(1, Math.max(0, fraction || 0));
  const fill = el("span");
  fill.style.width = `${(f * 100).toFixed(1)}%`;
  return el("div", { class: `meter ${plain ? "" : fullness(f)}`, role: "img", "aria-label": label },
            fill);
}

/* warn from 80 %, bad from 90 %. */
function fullness(f) {
  return f >= 0.9 ? "bad" : f >= 0.8 ? "warn" : "";
}

function percent(f) {
  return `${Math.round(f * 100)} %`;
}

/* "2 min ago" */
function ago(ts) {
  const s = Math.max(0, Date.now() / 1000 - ts);
  return s < 60 ? "just now" : `${showDuration(s)} ago`;
}

/* The result of a request, or {error} when it failed (but a lost login). */
async function orError(promise) {
  try {
    return await promise;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) throw err;
    return { error: err.message };
  }
}

/* A row saying a source could not be read, with Try again. */
function errorRow(what, error) {
  return row({ kind: "bad", word: "error", title: `Can't read ${what}`, detail: error,
               acts: [button("Try again", () => refresh())] });
}

/* ---- dialogs -------------------------------------------------------------- */

/* A modal dialog of class cls, removed from the page when it closes. */
function dialog(cls, ...content) {
  const d = el("dialog", { class: cls }, ...content);
  d.addEventListener("close", () => d.remove());
  document.body.append(d);
  d.showModal();
  return d;
}

/* Opens a log in a sheet over the page: load() resolves to its text. */
async function openLog(title, load, emptyText) {
  const body = el("div", { class: "sheet-body" }, el("p", { class: "note" }, "Loading…"));
  const d = dialog("sheet",
    el("header", { class: "sheet-head" }, el("h2", {}, title),
      button("Close", () => d.close())),
    body);
  try {
    const text = await load();
    body.replaceChildren(text ? el("pre", { class: "log" }, text)
                              : el("p", { class: "note" }, emptyText));
    body.scrollTop = body.scrollHeight; /* the newest lines */
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      d.close();
      handleError(err);
      return;
    }
    body.replaceChildren(el("p", { class: "note bad" }, err.message));
  }
}

function unitLog(unit) {
  return button("Log", () => openLog(unit, async () =>
    (await api("GET", `/api/server/log?unit=${encodeURIComponent(unit)}`)).log,
    "The journal has nothing for it."));
}

function containerLog(name) {
  return button("Log", () => openLog(name, async () =>
    (await api("GET", `/api/server/containers/log?name=${encodeURIComponent(name)}`)).log,
    "The container wrote nothing."));
}

/*
 * A root action: a dialog says what it does and asks for the password,
 * then POSTs path {...body, password}; then the status line says started
 * and then() runs (default: the page again). danger: a red button.
 */
function ask({ title, intro, submit, path, body = {}, started, danger, then = refresh }) {
  const password = el("input", { type: "password", name: "password", required: true,
                                 autocomplete: "current-password" });
  let d = null;
  const f = form({}, async () => {
    try {
      await api("POST", path, { ...body, password: password.value });
    } finally {
      password.value = "";
    }
    d.close();
    setStatus(started);
    then();
  },
    el("p", {}, intro),
    field("Password", password, "Changing the server needs your password again."),
    el("div", { class: "actions" },
      button("Cancel", () => d.close()),
      el("button", { class: danger ? "btn danger" : "btn go", type: "submit" }, submit)));
  d = dialog("ask", el("h2", {}, title), f);
  password.focus();
}

/* ---- jobs ----------------------------------------------------------------- */

function running(job) {
  return job.queued || ["active", "activating", "deactivating", "reloading"].includes(job.active);
}

/* A job's state: [kind, word, line]. */
function jobState(job) {
  if (job.load === "not-found") return ["bad", "missing", "not installed: run deploy/install.sh"];
  if (job.queued && (job.active === "inactive" || job.active === "failed")) {
    return ["run", "waiting", "waiting to start"];
  }
  if (running(job)) return ["run", "running", `since ${showTime(job.started)}`];
  if (!job.started) return ["idle", "not run", null];
  const when = showTime(job.ended || job.started);
  if (job.result === "success") return ["ok", "done", when];
  return ["bad", "failed", `${when}: ${job.result}` +
                          `${job.status ? `, exit status ${job.status}` : ""}; see its log`];
}

/*
 * While job runs, checks back every few seconds (get() -> its new state)
 * and shows the page again when it ends. Stops when node leaves the page.
 */
function watchJob(job, node, get, doneText) {
  if (!running(job)) return;
  const poll = async () => {
    if (!node.isConnected) return;
    try {
      const now = await get();
      if (!node.isConnected) return;
      if (running(now)) {
        setTimeout(poll, POLL_MS);
      } else {
        setStatus(doneText);
        refresh();
      }
    } catch (err) {
      handleError(err);
    }
  };
  setTimeout(poll, POLL_MS);
}

/*
 * A job's row: its title, state and what its last run gave (detail), its
 * start button (start(): opens the dialog; null: none; blocked: why it
 * can not start now) and Log.
 */
function jobRow({ title, job, detail, startLabel, start, blocked, more, get, doneText }) {
  const [kind, word, line] = jobState(job);
  const go = start
    ? el("button", { class: "btn go", type: "button", disabled: running(job) || Boolean(blocked),
                     title: blocked || null, onclick: start }, startLabel)
    : null;
  const node = row({
    kind, word, title,
    detail: [line, ...[detail].flat(), !running(job) && blocked ? blocked : null].filter(Boolean),
    acts: [go, unitLog(job.unit)],
    more,
  });
  if (get) watchJob(job, node, get, doneText);
  return node;
}

const BUSY = "another job is running: one at a time";

/* ---- what the parts of the machine say ------------------------------------ */

/* A unit's state: [kind, word, when]. */
function unitState(u) {
  if (u.load === "not-found") return ["warn", "missing", "not installed"];
  if (u.active === "active") {
    return ["ok", u.sub === "exited" ? "done" : u.sub, u.since ? `since ${showTime(u.since)}` : ""];
  }
  if (u.active === "failed") return ["bad", "failed", u.ended ? showTime(u.ended) : ""];
  if (running(u)) return ["run", u.active, u.started ? `since ${showTime(u.started)}` : ""];
  /* Inactive: a oneshot that ran and ended, or a service that is stopped,
   * which is wrong for a service someone watches. */
  const when = u.ended ? showTime(u.ended) : "";
  if (u.type === "oneshot" && (!u.started || u.result === "success")) {
    return ["idle", u.started ? "done" : "not run", when];
  }
  return ["bad", "stopped", when];
}

/* nylm's jobs are in the Jobs panel and on their own tabs, not here. */
function watched(units) {
  return units.filter((u) => !u.unit.startsWith("nylm-"));
}

/* A container's state: [kind, word]. */
function containerState(c) {
  if (c.state === "running") {
    if (c.health === "unhealthy") return ["bad", "unhealthy"];
    if (c.health === "starting") return ["run", "starting"];
    return ["ok", c.health === "healthy" ? "healthy" : "running"];
  }
  if (c.state === "restarting") return ["warn", "restarting"];
  if (c.state === "paused") return ["warn", "paused"];
  if (c.state === "created") return ["idle", "created"];
  if (c.state === "exited" && c.exit_code === 0) return ["idle", "exited"];
  return ["bad", c.state];
}

const RANK = { bad: 0, warn: 1, run: 2, ok: 3, idle: 4 };

/* A WireGuard peer is connected while its handshakes are fresh: WireGuard
 * makes a new one every 2 minutes while there is traffic. */
const CONNECTED_SECONDS = 180;

function peerState(p) {
  if (p.handshake && Date.now() / 1000 - p.handshake < CONNECTED_SECONDS) return ["ok", "connected"];
  return p.handshake ? ["idle", "idle"] : ["idle", "never"];
}

function peerName(p) {
  return p.name || `${p.allowed_ips[0] || "peer"} (unnamed)`;
}

/* Backups older than this are worth a look. */
const BACKUP_OLD_DAYS = 30;

function tempKind(c) {
  return c >= 90 ? "bad" : c >= 80 ? "warn" : "";
}

/* The SMART disks that said something, and the devices it can not read. */
function smartSplit(disks) {
  const known = disks.filter((d) => !d.error);
  const unread = disks.filter((d) => d.error)
    .map((d) => (d.error.match(/^\/dev\/(\S+?):/) || [])[1] || d.error);
  return { known, unread };
}

/* A disk's signs of wear: [text, kind]. */
function wear(d) {
  const out = [];
  const count = (n, one, many) => [plural(n, one, many), n ? "bad" : ""];
  if (d.reallocated != null) out.push(count(d.reallocated, "reallocated sector", "reallocated sectors"));
  if (d.pending != null) out.push(count(d.pending, "pending sector", "pending sectors"));
  if (d.uncorrectable != null) {
    out.push(count(d.uncorrectable, "uncorrectable sector", "uncorrectable sectors"));
  }
  if (d.percent_used != null) out.push([`${d.percent_used} % worn`, fullness(d.percent_used / 100)]);
  if (d.spare != null) out.push([`${d.spare} % spare left`, d.spare <= 10 ? "bad" : ""]);
  if (d.media_errors != null) out.push(count(d.media_errors, "media error", "media errors"));
  if (d.critical_warning) out.push([`critical warning ${d.critical_warning}`, "bad"]);
  return out;
}

function diskWorry(d) {
  if (d.passed === false) return "bad";
  return wear(d).some(([, k]) => k === "bad") ? "bad"
       : wear(d).some(([, k]) => k === "warn") || tempKind(d.temperature ?? 0) ? "warn" : "";
}

/* ---- actions everyone shares ---------------------------------------------- */

/* After a reboot: checks every few seconds until the server is back up
 * (it answers, up for less than before), then shows the page. */
function waitForReboot(uptimeBefore) {
  const poll = async () => {
    try {
      const h = await api("GET", "/api/server");
      if (h.uptime < uptimeBefore) {
        setStatus("The server is back");
        if (currentApp === "server") refresh();
        return;
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        handleError(err);
        return;
      }
      /* not up yet */
    }
    setTimeout(poll, 5000);
  };
  setTimeout(poll, 5000);
}

function askReboot(uptime) {
  ask({ title: "Reboot the server", danger: true, submit: "Reboot", path: "/api/server/reboot",
        intro: "Every service and container stops and starts again. This page comes back " +
               "when the server is up.",
        started: "Rebooting… this page comes back when the server is up.",
        then: () => waitForReboot(uptime) });
}

function askRestart(name) {
  ask({ title: `Restart ${name}`, danger: true, submit: "Restart",
        path: "/api/server/containers/restart", body: { name },
        intro: "Docker stops it (at most 10 s) and starts it again.",
        started: `${name} restarted` });
}

function askBackup(name) {
  ask({ title: `Back up ${name === "nylm" ? "nylm's data" : name}`, submit: "Back up",
        path: "/api/server/backups/start", body: { name },
        intro: name === "nylm"
          ? "nylm's databases are copied safely while it runs."
          : "The containers that use its folders stop while they are archived, and start " +
            "again after.",
        started: `Backing up ${name}…` });
}

/* ---- overview ------------------------------------------------------------- */

/* Everything that needs a look, worst first: [{kind, word, title, detail, acts}]. */
function problems(s) {
  const out = [];
  const add = (kind, word, title, detail, acts) => out.push({ kind, word, title, detail, acts });
  const { host, units, docker, backups, updates, wg } = s;

  for (const [what, r] of [["the host", host], ["the services", units], ["Docker", docker],
                           ["the backups", backups], ["the updates", updates],
                           ["WireGuard", wg]]) {
    if (r.error) add("bad", "error", `Can't read ${what}`, r.error, [button("Try again", () => refresh())]);
  }
  if (!host.error) {
    if (host.reboot_needed) {
      add("warn", "reboot", "Reboot needed", `a newer kernel is installed (${host.kernel} runs)`,
          [button("Reboot…", () => askReboot(host.uptime), "danger")]);
    }
    for (const m of host.mounts) {
      if (m.size == null) {
        add("bad", "disk", v(m.path), "can not be read", [link("Storage", "#/storage")]);
        continue;
      }
      const f = m.size ? m.used / m.size : 0;
      if (fullness(f)) {
        add(fullness(f), "disk", v(m.path), `${percent(f)} full · ${showSize(m.free)} free`,
            [link("Storage", "#/storage")]);
      }
    }
    const mem = host.memory;
    const used = (mem.total - mem.available) / mem.total;
    if (fullness(used)) add(fullness(used), "memory", "Memory nearly full", `${percent(used)} used`);
    for (const t of host.temperatures) {
      if (tempKind(t.celsius)) {
        add(tempKind(t.celsius), "hot", t.label ? `${t.sensor} · ${t.label}` : t.sensor,
            `${t.celsius.toFixed(0)} °C`);
      }
    }
  }
  if (!units.error) {
    /* A unit that is not installed shows on Services only. */
    for (const u of watched(units.units).filter((x) => x.load !== "not-found")) {
      const [kind, word, when] = unitState(u);
      if (kind === "bad" || kind === "warn") {
        add(kind, word, v(u.unit), dots(u.description !== u.unit ? u.description : null, when),
            u.load === "not-found" ? [] : [unitLog(u.unit)]);
      }
    }
    for (const u of units.units.filter((x) => x.unit.startsWith("nylm-") && x.active === "failed")) {
      add("bad", "failed", v(u.unit), dots("nylm's job failed", u.ended ? showTime(u.ended) : null),
          [unitLog(u.unit)]);
    }
  }
  if (!docker.error) {
    for (const c of docker.containers) {
      const [kind, word] = containerState(c);
      if (kind !== "bad" && kind !== "warn") continue;
      add(kind, word, v(c.name),
          c.state === "running"
            ? dots(c.restarts ? plural(c.restarts, "restart", "restarts") : null,
                   c.started ? `up ${showDuration(Date.now() / 1000 - c.started)}` : null)
            : dots(`exited with code ${c.exit_code}`, c.finished ? showTime(c.finished) : null),
          [containerLog(c.name), button("Restart…", () => askRestart(c.name), "danger")]);
    }
  }
  if (!backups.error) {
    if (!backups.dir) {
      add("idle", "backup", "Backups are not set up", "set NYLM_BACKUP_DIR in /etc/nylm.conf",
          [link("Maintenance", "#/maintenance")]);
    } else if (!backups.available) {
      add("bad", "backup", "The backup folder is missing", dots(v(backups.dir), "is the drive mounted?"));
    } else {
      for (const e of backups.entries) {
        const latest = e.backups[0];
        const name = e.name === "nylm" ? "nylm's data" : e.name;
        const [jobKind] = jobState(e.job);
        const start = button("Back up now…", () => askBackup(e.name), "go");
        start.disabled = backups.busy || running(e.job);
        if (jobKind === "bad") {
          add("bad", "backup", `Backup of ${name} failed`, jobState(e.job)[2], [unitLog(e.job.unit), start]);
        } else if (!latest && !running(e.job)) {
          add("warn", "backup", `${name}: never backed up`, dots(e.paths.map(v)), [start]);
        } else if (latest && Date.now() / 1000 - latest.time > BACKUP_OLD_DAYS * 86400) {
          add("warn", "backup", `${name}: last backup ${ago(latest.time)}`, showTime(latest.time), [start]);
        }
      }
    }
  }
  if (!updates.error) {
    if (jobState(updates.update)[0] === "bad") {
      add("bad", "update", "The last update failed", jobState(updates.update)[2],
          [unitLog(updates.update.unit)]);
    }
    if (updates.packages && updates.packages.length && !running(updates.check)) {
      add("idle", "updates", plural(updates.packages.length, "package update", "package updates"),
          `found ${showTime(updates.check.ended || updates.check.started)}`,
          [link("Maintenance", "#/maintenance")]);
    }
  }
  if (!wg.error) {
    if (!wg.interfaces.length) add("bad", "vpn", "No WireGuard interface is up", null, [link("Network", "#/network")]);
    for (const p of wg.peers.filter((x) => !x.handshake)) {
      add("idle", "vpn", peerName(p), "this WireGuard peer has never connected",
          [link("Network", "#/network")]);
    }
  }
  return out.sort((a, b) => RANK[a.kind] - RANK[b.kind]);
}

/* The machine in figures: each [label, value, small, meter]. */
function figures(s) {
  const { host, docker, backups, updates, wg } = s;
  const out = [];
  if (!host.error) {
    const mem = host.memory;
    const used = mem.total - mem.available;
    out.push(["Up", showDuration(host.uptime)]);
    out.push(["Load", host.load.map((l) => l.toFixed(2)).join(" "), plural(host.cpus, "CPU", "CPUs")]);
    out.push(["Memory", `${showSize(used)} / ${showSize(mem.total)}`, null,
              meter(used / mem.total, `memory ${percent(used / mem.total)} used`)]);
    for (const m of host.mounts.filter((x) => x.size)) {
      const f = m.used / m.size;
      out.push([["Disk ", v(m.path)], percent(f), `${showSize(m.free)} free`, meter(f, `${percent(f)} used`)]);
    }
    if (host.temperatures.length) {
      const hot = host.temperatures.reduce((a, b) => (b.celsius > a.celsius ? b : a));
      out.push(["Hottest", `${hot.celsius.toFixed(0)} °C`, hot.label || hot.sensor]);
    }
  }
  if (!docker.error) {
    const up = docker.containers.filter((c) => c.state === "running").length;
    const sick = docker.containers.filter((c) => c.health === "unhealthy").length;
    out.push(["Containers", `${up} / ${docker.containers.length} running`,
              sick ? el("span", { class: "t-bad" }, `${sick} unhealthy`) : null]);
  }
  if (!wg.error) {
    const on = wg.peers.filter((p) => peerState(p)[1] === "connected").length;
    out.push(["VPN", `${on} / ${wg.peers.length} connected`]);
  }
  if (!backups.error && backups.dir) {
    const all = backups.entries.flatMap((e) => e.backups);
    const newest = all.reduce((a, b) => (!a || b.time > a.time ? b : a), null);
    const never = backups.entries.filter((e) => !e.backups.length).length;
    out.push(["Newest backup", newest ? ago(newest.time) : "none",
              never ? el("span", { class: "t-warn" }, `${never} never backed up`) : null]);
  }
  if (!updates.error) {
    const p = updates.packages;
    out.push(["Updates", p == null ? "not checked" : p.length ? `${p.length} waiting` : "none",
              updates.check.ended ? `checked ${ago(updates.check.ended)}` : null]);
  }
  return out;
}

function figs(list) {
  return el("dl", { class: "figs" }, list.map(([label, value, small, bar]) =>
    el("div", {}, el("dt", {}, label), el("dd", {}, value, small ? el("small", {}, small) : null),
       bar || null)));
}

async function overviewPage() {
  const [host, units, docker, backups, updates, wg] = await Promise.all([
    orError(api("GET", "/api/server")),
    orError(api("GET", "/api/server/units")),
    orError(api("GET", "/api/server/containers")),
    orError(api("GET", "/api/server/backups")),
    orError(api("GET", "/api/server/updates")),
    orError(api("GET", "/api/server/wireguard")),
  ]);
  const s = { host, units, docker, backups, updates, wg };
  const list = problems(s);
  const attention = el("ul", { class: "rows" }, list.map(row));
  const count = el("span", { class: `n ${list.some((p) => p.kind === "bad") ? "bad" : ""}` },
                   String(list.length));
  const none = el("p", { class: "note" }, "Nothing needs attention.");
  const page = shell("overview",
    el("section", { class: "sec" },
      el("header", {}, el("h2", {}, "Needs attention", count)),
      list.length ? attention : none),
    sec("Health", null, host.error ? null : host.hostname, figs(figures(s))));
  /* SMART takes a second a disk: its problems join the list when it answers. */
  api("GET", "/api/server/smart").then((r) => {
    const failing = smartSplit(r.disks).known.filter(diskWorry);
    if (!failing.length || !attention.isConnected && !none.isConnected) return;
    for (const d of failing) {
      list.push(d);
      attention.append(row({ kind: diskWorry(d), word: "disk", title: v(d.device),
        detail: dots(d.passed === false ? "SMART says it is failing" : null,
                     wear(d).filter(([, k]) => k).map(([t]) => t)),
        acts: [link("Storage", "#/storage")] }));
    }
    count.textContent = String(list.length);
    if (none.isConnected) none.replaceWith(attention);
  }).catch((err) => {
    if (err instanceof ApiError && err.status === 401) handleError(err);
  });
  return page;
}

/* ---- services ------------------------------------------------------------- */

function unitRow(u) {
  const [kind, word, when] = unitState(u);
  return row({ kind, word, title: v(u.unit),
               detail: dots(u.description && u.description !== u.unit ? u.description : null, when),
               acts: u.load === "not-found" ? [] : [unitLog(u.unit)] });
}

/* "0.0.0.0:9000 → 9000/tcp"; a port that is not published: its own. */
function portText(p) {
  return p.host ? `${p.host} → ${p.container}` : `${p.container} (not published)`;
}

function containerRow(c) {
  const [kind, word] = containerState(c);
  const up = c.state === "running";
  return row({
    kind, word, title: v(c.name),
    detail: [
      dots(up ? (c.started ? `up ${showDuration(Date.now() / 1000 - c.started)}` : null)
              : `exited ${c.finished ? showTime(c.finished) : ""}, code ${c.exit_code}`,
           c.restarts ? el("span", { class: "t-warn" }, plural(c.restarts, "restart", "restarts")) : null,
           c.cpu != null ? `${c.cpu.toFixed(1)} % CPU` : null,
           c.memory != null ? showSize(c.memory) : null),
      dots(c.ports.map((p) => v(portText(p))), v(c.image || "?")),
    ],
    acts: [containerLog(c.name), button("Restart…", () => askRestart(c.name), "danger")],
  });
}

/* Containers by compose project (others last), worst first in each. */
function containerGroups(containers) {
  const groups = new Map();
  for (const c of containers) {
    const key = c.project || "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  const worst = (list) => Math.min(...list.map((c) => RANK[containerState(c)[0]]));
  const order = [...groups.entries()].sort(([a, x], [b, y]) =>
    (a === "") - (b === "") || worst(x) - worst(y) || a.localeCompare(b));
  return order.flatMap(([project, list]) => [
    el("li", { class: "group" }, project || "Not in a compose project",
       list.length > 1 ? ` · ${list.length} containers` : null),
    ...list.sort((x, y) => RANK[containerState(x)[0]] - RANK[containerState(y)[0]] ||
                           x.name.localeCompare(y.name)).map(containerRow),
  ]);
}

async function servicesPage() {
  const [units, docker] = await Promise.all([orError(api("GET", "/api/server/units")),
                                             orError(api("GET", "/api/server/containers"))]);
  const list = units.error ? [] : watched(units.units)
    .sort((a, b) => RANK[unitState(a)[0]] - RANK[unitState(b)[0]]);
  return shell("services",
    sec("Services", units.error ? null : list.length, "NYLM_UNITS in /etc/nylm.conf",
      units.error ? rows([errorRow("the services", units.error)]) : rows(list.map(unitRow), "None.")),
    sec("Containers", docker.error ? null
          : `${docker.containers.filter((c) => c.state === "running").length} / ${docker.containers.length}`,
        null,
      docker.error ? rows([errorRow("Docker", docker.error)])
        : rows(containerGroups(docker.containers), "No containers.")));
}

/* ---- network -------------------------------------------------------------- */

function peerRow(p) {
  const [kind, word] = peerState(p);
  const more = el("div", { class: "more", hidden: true });
  const rename = button("Rename", () => {
    const name = el("input", { type: "text", maxlength: 100, value: p.name || "",
                               placeholder: "Phone, Laptop…", "aria-label": "Name" });
    more.replaceChildren(form({}, async () => {
      await api("POST", "/api/server/wireguard/name", { public_key: p.public_key,
                                                        name: name.value.trim() });
      setStatus(name.value.trim() ? "Peer named" : "Peer name removed");
      refresh();
    },
      el("div", { class: "row-form" }, name,
        el("div", { class: "actions" },
          button("Cancel", () => { more.hidden = true; }),
          el("button", { class: "btn go", type: "submit" }, "Save"))),
      el("p", { class: "note" }, "Key ", v(p.public_key))));
    more.hidden = false;
    name.focus();
  });
  return row({
    kind, word, title: p.name || el("span", { class: "note" }, "Unnamed"),
    detail: [
      dots(v(p.allowed_ips.join(", ") || "no address"),
           p.handshake ? `handshake ${ago(p.handshake)}` : "never connected",
           p.endpoint ? el("span", {}, "from ", v(p.endpoint)) : null),
      p.rx || p.tx ? `received ${showSize(p.rx)} · sent ${showSize(p.tx)}` : null,
    ],
    acts: [rename],
    more,
  });
}

const KNOWN_PORTS = { 22: "SSH", 53: "DNS", 67: "DHCP", 68: "DHCP", 80: "HTTP", 123: "NTP",
                      443: "HTTPS", 631: "printing (CUPS)", 5353: "mDNS", 5355: "LLMNR" };

/* What listens on port/proto: nylm, WireGuard, a container, or a well
 * known service; "" if unknown. */
function portOwner(port, proto, ctx) {
  if (proto === "tcp" && port === ctx.nylmPort) return "nylm";
  const wg = ctx.wg && ctx.wg.interfaces.find((i) => i.port === port);
  if (proto === "udp" && wg) return `WireGuard (${wg.name})`;
  const names = (ctx.containers || [])
    .filter((c) => c.ports.some((p) => p.host && p.host.endsWith(`:${port}`) &&
                                       p.container.endsWith(`/${proto}`)))
    .map((c) => c.name);
  if (names.length) return `container ${names.join(", ")}`;
  return KNOWN_PORTS[port] || "";
}

/* One line per port and protocol, with every address it listens on;
 * those open beyond this machine first. */
function portsTable(ports, ctx) {
  const byPort = new Map();
  for (const p of ports) {
    const key = `${p.proto} ${p.port}`;
    if (!byPort.has(key)) byPort.set(key, { ...p, addresses: [] });
    if (!byPort.get(key).addresses.includes(p.address)) byPort.get(key).addresses.push(p.address);
  }
  const local = (a) => a.startsWith("127.") || a === "::1";
  const list = [...byPort.values()].map((p) => ({ ...p, local: p.addresses.every(local) }))
    .sort((a, b) => a.local - b.local || a.port - b.port || a.proto.localeCompare(b.proto));
  return el("table", { class: "ledger" },
    el("thead", {}, el("tr", {},
      el("th", { class: "num" }, "Port"), el("th", {}, "What"), el("th", {}, "Listens on"))),
    el("tbody", {}, list.map((p) => el("tr", {},
      el("td", { class: "num" }, v(`${p.port}/${p.proto}`)),
      el("td", {}, portOwner(p.port, p.proto, ctx) || el("span", { class: "note" }, "unknown")),
      el("td", {}, p.local ? el("span", { class: "note" }, "this machine only")
                           : v(p.addresses.join(", ")))))));
}

async function networkPage() {
  const [ports, wg, docker] = await Promise.all([
    orError(api("GET", "/api/server/ports")),
    orError(api("GET", "/api/server/wireguard")),
    orError(api("GET", "/api/server/containers")),
  ]);
  const peers = wg.error ? [] : wg.peers.slice().sort((a, b) => (b.handshake || 0) - (a.handshake || 0));
  const ctx = { nylmPort: ports.nylm_port, wg: wg.error ? null : wg,
                containers: docker.error ? null : docker.containers };
  return shell("network",
    sec("WireGuard", wg.error ? null : peers.length,
        wg.error ? null : dots(wg.interfaces.map((i) => v(`${i.name} listens on ${i.port}/udp`))),
      wg.error ? rows([errorRow("WireGuard", wg.error)])
        : wg.interfaces.length ? rows(peers.map(peerRow), "No peers.")
          : rows([row({ kind: "bad", word: "down", title: "No WireGuard interface is up" })])),
    sec("Open ports", null, "only the router's forwarded ports reach the internet",
      ports.error ? rows([errorRow("the ports", ports.error)]) : portsTable(ports.ports, ctx),
      docker.error ? el("p", { class: "note" }, `Containers unknown: ${docker.error}`) : null));
}

/* ---- storage -------------------------------------------------------------- */

function mountRow(m) {
  if (m.size == null) {
    return row({ kind: "bad", word: "error", title: v(m.path), detail: dots(v(m.device), "can not be read") });
  }
  const f = m.size ? m.used / m.size : 0;
  return row({
    kind: fullness(f) || "ok", word: percent(f), title: v(m.path),
    detail: [el("div", { class: "bar-line" }, meter(f, `${percent(f)} used`),
                `${showSize(m.free)} free of ${showSize(m.size)}`),
             dots(v(m.device), m.type)],
  });
}

function smartRow(d) {
  const kind = diskWorry(d) || "ok";
  return row({
    kind, word: d.passed === false ? "FAILING" : d.passed ? "passed" : "unknown",
    title: [v(d.device), d.model ? el("span", { class: "note" }, `  ${d.model}`) : null],
    detail: [
      dots(d.size ? showSize(d.size) : null,
           d.temperature != null ? el("span", { class: tempKind(d.temperature) ? `t-${tempKind(d.temperature)}` : "" },
                                      `${d.temperature} °C`) : null,
           d.hours != null ? `${showDuration(d.hours * 3600)} powered on` : null),
      dots(wear(d).map(([t, k]) => (k ? el("span", { class: `t-${k}` }, t) : t))),
    ],
  });
}

const DU_LABELS = { "nylm data": "nylm's data", music: "Music", backups: "Backups",
                    docker: "Docker" };

function usageRows(du) {
  const sizes = (du.sizes || []).slice().sort((a, b) => b.bytes - a.bytes);
  const most = sizes.length ? sizes[0].bytes || 1 : 1;
  return sizes.map((s) => el("tr", {},
    el("td", {}, DU_LABELS[s.label] || `Backup entry ${s.label}`,
       el("div", { class: "note" }, v(s.path))),
    el("td", { class: "hide-narrow col-bar" }, meter(s.bytes / most, "", true)),
    el("td", { class: "num" }, v(showSize(s.bytes)))));
}

async function storagePage() {
  const [host, du] = await Promise.all([orError(api("GET", "/api/server")),
                                        orError(api("GET", "/api/server/disk-usage"))]);
  const health = el("div", {}, el("p", { class: "note" }, "Reading the disks…"));
  api("GET", "/api/server/smart").then((r) => {
    const { known, unread } = smartSplit(r.disks);
    health.replaceChildren(
      rows(known.map(smartRow), "No disk gives SMART data."),
      unread.length ? el("p", { class: "note" }, "No SMART data from ", dots(unread.map(v)), ".") : null);
  }).catch((err) => {
    if (err instanceof ApiError && err.status === 401) handleError(err);
    else health.replaceChildren(rows([errorRow("SMART", err.message)]));
  });
  let usage;
  if (du.error) {
    usage = rows([errorRow("the disk usage", du.error)]);
  } else {
    const job = du.job;
    usage = el("div", {},
      rows([jobRow({
        title: "Measure the folders", job,
        detail: "nylm's data, the music, the backups, Docker and each backup entry",
        startLabel: "Measure…", blocked: du.busy ? BUSY : null,
        start: () => ask({ title: "Measure disk usage", submit: "Measure", path: "/api/server/disk-usage",
                           intro: "Sizes each folder with du. On large folders it takes a while.",
                           started: "Measuring disk usage…" }),
        get: async () => (await api("GET", "/api/server/disk-usage")).job,
        doneText: "Disk usage measured",
      })]),
      du.sizes && du.sizes.length && !running(job)
        ? el("table", { class: "ledger named" }, el("tbody", {}, usageRows(du))) : null);
  }
  return shell("storage",
    sec("Disks", host.error ? null : host.mounts.length, null,
      host.error ? rows([errorRow("the disks", host.error)]) : rows(host.mounts.map(mountRow), "No disks.")),
    sec("Disk health", null, "SMART", health),
    sec("Disk usage", null, null, usage));
}

/* ---- maintenance ---------------------------------------------------------- */

function updatesSection(u, uptime) {
  const pkgs = u.packages;
  const list = pkgs && pkgs.length && !running(u.check)
    ? el("details", {}, el("summary", {}, `Show the ${plural(pkgs.length, "package", "packages")}`),
        el("table", { class: "ledger" },
          el("thead", {}, el("tr", {}, el("th", {}, "Package"), el("th", {}, "Installed"),
                                       el("th", {}, "New"))),
          el("tbody", {}, pkgs.map((p) => el("tr", {},
            el("td", {}, v(p.name)), el("td", {}, v(p.old)), el("td", {}, v(p.new)))))))
    : null;
  return sec("Updates", null, u.last_upgrade ? ["last full upgrade ", v(showTime(u.last_upgrade))] : null,
    el("ul", { class: "rows" },
      jobRow({
        title: "Check for updates", job: u.check,
        detail: running(u.check) || !pkgs ? null
          : pkgs.length ? el("span", { class: "t-warn" }, `${plural(pkgs.length, "package", "packages")} can be updated`)
            : "everything is up to date",
        startLabel: "Check…",
        start: () => ask({ title: "Check for updates", submit: "Check", path: "/api/server/updates/check",
                           intro: "Looks in a copy of the package databases: the system's own are not touched.",
                           started: "Checking for updates…" }),
        more: list ? el("div", { class: "more" }, list) : null,
        get: async () => (await api("GET", "/api/server/updates")).check,
        doneText: "Update check finished",
      }),
      jobRow({
        title: "Update every package", job: u.update,
        detail: ["pacman -Syu, on its own: closing this page does not stop it",
                 el("span", {}, "Some updates need steps by hand: ",
                    el("a", { href: "https://archlinux.org/news/", target: "_blank",
                              rel: "noopener noreferrer" }, "read the Arch news"), " first.")],
        startLabel: "Update…", blocked: u.busy ? BUSY : null,
        start: () => ask({ title: "Update every package", submit: "Update now", path: "/api/server/update",
                           intro: "Updates the keyring, then every package (pacman -Syu). " +
                                  "Containers restart if Docker is updated.",
                           started: "Updating…" }),
        get: async () => (await api("GET", "/api/server/updates")).update,
        doneText: "Update finished: see its log",
      }),
      (() => {
        const reboot = button("Reboot…", () => askReboot(uptime), "danger");
        reboot.disabled = u.busy;
        return row({
          kind: u.reboot_needed ? "warn" : "idle", word: u.reboot_needed ? "needed" : "not needed",
          title: "Reboot",
          detail: [u.reboot_needed ? "a newer kernel is installed: rebooting loads it" : "the running kernel is the newest",
                   u.busy ? BUSY : null],
          acts: [reboot],
        });
      })()));
}

function entryRow(e, b) {
  const name = e.name === "nylm" ? "nylm's data" : e.name;
  const latest = e.backups[0];
  const list = e.backups.length
    ? el("details", {}, el("summary", {}, plural(e.backups.length, "backup", "backups")),
        el("table", { class: "ledger" }, el("tbody", {}, e.backups.map((x) => el("tr", {},
          el("td", {}, showTime(x.time)), el("td", {}, v(x.file)),
          el("td", { class: "num" }, v(showSize(x.size))))))))
    : null;
  return jobRow({
    title: name, job: e.job,
    detail: [
      latest ? dots(`newest ${ago(latest.time)}`, v(showSize(latest.size)))
             : el("span", { class: "t-warn" }, "never backed up"),
      dots(e.paths.map(v)),
    ],
    startLabel: "Back up…",
    blocked: !b.available ? "the backup folder is missing" : b.busy ? BUSY : null,
    start: () => askBackup(e.name),
    more: list ? el("div", { class: "more" }, list) : null,
    get: async () => (await api("GET", "/api/server/backups")).entries.find((x) => x.name === e.name).job,
    doneText: `Backup of ${name} finished`,
  });
}

function backupsSection(b, hostname) {
  if (!b.dir) {
    return sec("Backups", null, null, el("p", { class: "note" },
      "Set NYLM_BACKUP_DIR (and NYLM_BACKUP for the containers' folders) in /etc/nylm.conf, " +
      "then restart nylm."));
  }
  return sec("Backups", b.entries.length, ["to ", v(b.dir), ` · the newest ${b.keep} of each kept`],
    b.available ? null : el("p", { class: "note bad" }, `${b.dir} is not there: is the drive mounted?`),
    el("ul", { class: "rows" }, b.entries.map((e) => entryRow(e, b))),
    el("details", {},
      el("summary", {}, "Copy them to your PC"),
      el("div", { class: "sec" },
        el("p", { class: "note" }, "Your PC pulls them over SSH (the server never reaches your PC). " +
                                   "On the PC, after setting up its key as the README says:"),
        el("pre", { class: "cmd" }, `rsync -av YOU@${hostname}:${b.dir}/ ~/nylm-backups/`),
        el("p", { class: "note" }, b.group ? `The group ${b.group} can read them.`
          : "Set NYLM_BACKUP_GROUP to a group your SSH user is in, so it can read them."))));
}

/* What each recorded action was, by its name in the audit log. */
const ACTION_TEXT = {
  "disk-usage": "Measure disk usage",
  "docker-restart": "Restart container",
  "updates-check": "Check for updates",
  update: "System update",
  reboot: "Reboot",
  backup: "Backup",
};

function auditRow(a) {
  const ok = a.result.startsWith("ok");
  return row({
    kind: ok ? "ok" : a.result === "started" ? "run" : "bad",
    word: ok ? "ok" : a.result === "started" ? "started" : "failed",
    title: [ACTION_TEXT[a.action] || a.action, a.detail ? [" ", v(a.detail)] : null],
    detail: dots(v(showTime(a.at)), el("span", {}, "from ", v(a.client)), ok ? null : a.result),
  });
}

async function maintenancePage() {
  const [u, b, h, audit] = await Promise.all([
    orError(api("GET", "/api/server/updates")),
    orError(api("GET", "/api/server/backups")),
    orError(api("GET", "/api/server")),
    orError(api("GET", "/api/server/audit")),
  ]);
  return shell("maintenance",
    u.error ? sec("Updates", null, null, rows([errorRow("the updates", u.error)]))
            : updatesSection(u, h.error ? 0 : h.uptime),
    b.error ? sec("Backups", null, null, rows([errorRow("the backups", b.error)]))
            : backupsSection(b, h.error ? "server" : h.hostname),
    sec("Latest actions", null, "started from here, newest first",
      audit.error ? rows([errorRow("the actions", audit.error)])
                  : rows(audit.actions.slice(0, 20).map(auditRow), "Nothing was started from here yet.")));
}

/* ---- routing -------------------------------------------------------------- */

export function route(parts) {
  const [section, rest] = parts;
  if (rest === undefined) {
    if (section === "overview") return overviewPage();
    if (section === "services") return servicesPage();
    if (section === "network") return networkPage();
    if (section === "storage") return storagePage();
    if (section === "maintenance") return maintenancePage();
  }
  go(`#/${OLD_TABS[section] || "overview"}`);
  return null;
}
