# Infinite Whiteboard

Vanilla JS infinite-canvas whiteboard with optional Google Drive sync.
`index.html` + `styles.css` + native ES modules under `src/`, served as-is
by GitHub Pages: no bundler and no runtime dependencies. That is the
current state, not a requirement — a build step, dependencies or dev
tooling are open to adopt where they are the better practice for a static
web app. What binds is under **Hard rules**.

**Read `ARCHITECTURE.md` before touching sync, merge, persistence, node
kinds, keyboard handling, or how modules import each other** — it records
invariants that were learned from real data-loss bugs and are invisible
from any single code site.

**Use `MAP.md` to find code in `src/`** — it lists every module's section
banners with a one-line gist and a grep marker unique across the tree
(`grep -rn '//  PORTS' src`). Generated; see Commands.

## Commands

- `npm test` — full Playwright suite (spins up `python3 -m http.server 8123`
  itself). Run it twice after changes to timing-sensitive areas; flakes are
  treated as failures.
- `npm run test:<bucket>` — one feature area while iterating (seconds, vs
  ~2 min for the suite). Buckets: `canvas` `cards` `connections` `frames`
  `buttons` `boards` `nav` `select` `undo` `chrome` `a11y` `dock` `touch`
  `docs` `offline` `model`. Every test carries a
  Playwright `tag:`; tag new tests (cross-cutting tests take two tags).
  Buckets are for iteration only — the FULL suite still gates every commit.
- `npm run lint` — ESLint (dev-only; also runs inside `npm test` as a
  `@docs` test). Its job is mainly `no-undef` and `no-import-assign`: a
  missing import is otherwise a runtime error only on the path that hits it.
- `npm run map` — regenerate `MAP.md` + the `ARCHITECTURE.md` contents from
  the section banners in `src/`. Run it after adding, removing or retitling
  a section or module; the `@docs` tests fail while either is stale.
- No build step — Pages serves the repo root as-is, and nothing in `tools/`
  runs at load or deploy time. `tools/` holds developer tooling only (doc
  generation, `bench-commit.mjs`). A build step that changes what Pages
  serves also needs a deploy workflow, so raise it with the user first.
- `node tools/bench-commit.mjs` — per-keystroke commit cost against boards up
  to the storage ceiling. Needs the dev server on :8123; not part of `npm
  test`. Re-run before re-litigating the undo-snapshot cost (ARCHITECTURE.md →
  Deferred optimizations).

## Hard rules

- `main` auto-deploys to GitHub Pages on push.
- Every content mutation goes through `commit()`; pan/zoom uses
  `commit({viewportOnly:true})` and must never bump `version`.
- New node types are a `kind` on the **cards** collection, never a new
  top-level collection (deployed clients' merge would silently drop it).
- Record fields must survive a JSON round-trip; remove fields with `delete`,
  never by assigning `undefined`.
- Keep the app (and tests) network-clean until the user opts into Drive.
- Card-body HTML goes through `sanitizeHtml()`; `<img>` only as a
  `data-asset` reference or with a `data:image/` src. Image *bytes* live in
  IndexedDB, never in the board JSON — referenced by an image node's
  `asset` field or a card body's `data-asset`, and **both spellings must
  stay in `ASSET_REF_RE`**: the boot GC reaps what it can't see.
- Keyboard handlers must check `onCanvas` / `editing` before intercepting
  keys — chrome focus keeps native key behavior.
- Tests: wait for `#saveState` = `saved` before reading stored content; pin
  nodes by `data-id`, not `.last()`.
- Modules (ARCHITECTURE.md → *Module layout*): a module-level variable that
  more than one module reassigns lives on `state` (`src/state.js`);
  `src/model/` imports nothing from the app and does nothing at import; a
  new module goes in `sw.js`'s `SHELL` list; and keep each app module's
  load-order import (`import './previous.js'`) first.

## Style

Comments explain *why*, not what. Every module opens with a section
banner; match the existing layout and the existing test helpers
(`addCardAt`, `drag`) before writing new ones.
