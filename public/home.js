/*
 * nylm home page: a card per app, each in its app's own look, and nothing
 * else: no request, so it shows at once. The app picker in the bar is the
 * way between apps; Home is where nylm opens.
 */

/* Each card: the app, a line about it, and the pieces of its picture (empty
 * spans that /style.css draws: lines, leaves, covers, bars, dots). */
const CARDS = [
  { id: "notes", name: "Notes", about: "Reminders and notes", art: 5 },
  { id: "plants", name: "Plants", about: "What to water today", art: 3 },
  { id: "library", name: "Library", about: "Tags of the music", art: 6 },
  { id: "music", name: "Music", about: "In and out of the library", art: 7 },
  { id: "server", name: "Server", about: "How the server is", art: 4 },
];

function homePage() {
  return el("section", { class: "home" },
    el("h1", { class: "visually-hidden" }, "nylm"),
    el("nav", { class: "home-cards", "aria-label": "Apps" },
      CARDS.map((c) => el("a", { class: `home-card home-${c.id}`, href: `#/${c.id}` },
        el("span", { class: "home-art", "aria-hidden": "true" },
          Array.from({ length: c.art }, () => el("span"))),
        el("strong", {}, c.name),
        el("span", { class: "home-about" }, c.about)))));
}

/* Home has one page, whatever the hash says. */
export function route() {
  return homePage();
}
