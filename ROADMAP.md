# Roadmap

Ideas that are wanted but unbuilt. This is the "what we might build"
list; `ARCHITECTURE.md` is the "what you must not break" list, and its
**Deferred optimizations** section covers performance work specifically —
those are investigated-and-parked with revisit triggers, not candidates.

These were harvested from `whiteboard-plan.html`, the original 30/60/90
planning document, when it was retired: both its tracks had shipped, and
its storage section had gone stale enough to mislead (it specified
version-sentinel polling with last-write-wins whole-file saves — exactly
the design the sync work replaced with three-way merge + `guardedUpdate`).
The full plan survives in git history.

Nothing here is scheduled. The point is that each was a deliberate idea
rather than an oversight, so a later "why isn't there X?" has an answer.

## Drive sharing and ownership

The one slice of the Drive work that was planned and never started. Drive
sync itself is done (see `ARCHITECTURE.md` → *Drive sync*); what's missing
is everything around handing a board to somebody else:

- **Share through Drive's own dialog.** View vs. edit is enforced by
  Google, not by us — which is the whole appeal. A collaborator opens the
  shared file in the app via the existing Picker path. **Share the folder,
  not the file**: a board is a folder now, and `drive.file` on the JSON
  alone leaves the collaborator's copy without its images
  (`ARCHITECTURE.md` → *Known limitations*). That needs the Picker to offer
  a folder view, which it currently doesn't.
- **"Make a copy"** — duplicate the Drive file so a shared board can be
  forked instead of co-edited. Needs `files.copy` plus a new library entry.
- **Make the ownership obvious** — an open-in-Drive link (`webViewLink`)
  and a plain statement that the data lives in the user's Drive. Currently
  nothing in the UI tells you where the file actually is.

Worth pairing with a **subtle syncing/synced affordance during background
pushes**. The status strip now surfaces the one state that can't wait for
you to open a menu — `Drive: reconnect`, i.e. edits are not reaching Drive
— but `syncing…`/`synced`/`changes pending…` are still board-menu-only.

## Board history

Periodic content snapshots stored alongside the board, so there's an undo
that survives a refresh.

This has a specific motivation beyond convenience. `ARCHITECTURE.md`
records two accepted limitations that both bottom out in undo being purely
in-memory: a Drive pull or merge clears the undo stacks, and rebasing undo
history across a merge is "a project of its own." Durable snapshots are
the cheaper answer to the same problem — you can't rewind the merge, but
you can recover what the board looked like before it.

The merge-review panel is the precedent for the interaction: show the
alternative, let the user commit it as ordinary undoable edits.

## Live co-editing

If real-time multiplayer ever matters, a CRDT (Yjs) wraps the same data
model. **Deliberately out of scope** while "boards are rarely
simultaneously edited" holds — the three-way merge plus the review panel
is the bet that it does.

Revisit trigger: users routinely hitting merge conflicts rather than
occasionally, i.e. the merge notice becoming familiar instead of rare.

## Embed URL presets

A saved list of URLs per embed node, with quick-switch buttons — so one
embed becomes a browsable panel rather than a fixed page.

Fits the docked-frame side panel especially well: a reference tab whose
single embed cycles between a few known pages. Note the constraint that
makes this attractive in the first place — changing an `<iframe>`'s `src`
is cheap, whereas re-parenting the element reloads it.

Storage-wise this is a field on the iframe record (an array of URLs), and
every URL still has to pass `safeNavUrl()` at the sink.

## More node types

Code blocks and sticky notes. (Images landed: `kind:'image'` — see
`ARCHITECTURE.md` → *Image assets*.)

**The shape of this work is fixed, not open**: a new node type is a new
`kind` on the cards collection, dispatched in `renderCard()`. Never a new
top-level collection — deployed clients' `mergeBoards` would silently drop
it. See `ARCHITECTURE.md` → *Node kinds*.

## Intent-based frame membership

Replace `frameContents()` — which is purely geometric — with an explicit
member list, so a frame carries what you *put* in it rather than whatever
happens to be inside its rectangle.

This is the last place in the app where geometry silently reassigns
ownership. The docked panel already fixed the same flaw for itself:
`ARCHITECTURE.md` → *Docked frame window* records membership as **sticky,
not geometric**, an explicit `dockMembers` list on the frame's own card
record, seeded once and changed only by gestures, with "the drop/creation
position is law." Canvas frames never got the same treatment, so
`moveContents` still means "drag whatever my rectangle encloses."

The concrete bug: `landRegionInView` centres an undocking frame in your
view, and it can land on unrelated cards. Those cards are now geometrically
inside it, so the next drag of that frame carries them off. Nothing tells
you it happened.

**The design is already settled by precedent** — don't redesign it:

- A member list array on the frame's own card record, exactly like
  `dockMembers`. Its merge behavior is known and accepted: non-overlapping
  edits to different frames both survive; the same frame edited on both
  sides is a field conflict, local wins, shown in merge review.
- Membership changes only by gesture. The dock enumerated the full set once
  and it transfers: drop in joins, drop out leaves, create-inside joins,
  paste joins, a duplicate follows its source, an attached-button assembly
  follows its root — and undo/redo of every one of those.
- Moving or resizing the *frame* changes nothing. That's the whole point.

Two decisions are open, and both are one-way:

- **Migration.** Do existing frames snapshot their current geometric
  contents, permanently adopting any unrelated overlap, or start empty and
  silently stop carrying on boards that rely on it? Snapshotting matches how
  docking seeds membership center-in-rect, and `migrateLegacyDockMembers` is
  the precedent for the upgrade path.
- **The mixed-version window.** A deployed client without this change keeps
  using geometric contents, so for a while an old client dragging a frame
  carries different items than a new one. The field itself survives
  per-record merge, so this is divergent behavior, not data loss — and
  `main` auto-deploys, so the window is short.

Worth deciding at the same time whether `moveContents` survives as a toggle
at all. Once membership is deliberate, "carry my members" may just be what a
frame does.

## Design pass

Revisit the whole visual language as one piece rather than per-feature:
color scheme, type scale, spacing, card and frame chrome, connection
styling, toolbar. The original plan called the gold-on-slate palette
(`--accent: #FFC629`) provisional pending this pass, and it still is.

## Scaling a very large board

Two size ceilings that haven't been hit yet, recorded so the reasoning
isn't lost:

- **Browser storage.** localStorage holds the board JSON; image bytes moved
  to IndexedDB (`ARCHITECTURE.md` → *Image assets*), which raised the image
  ceiling by orders of magnitude. What's left is that both stores are
  **evictable** — a big local-only image library is one the browser may
  discard — so the remaining ceiling is durability, not size. Surfaced
  rather than solved: see *Storage pressure*. The unsolved half is board
  TEXT against localStorage's fixed ~5 MB, which Drive can't relieve
  because a Drive board caches content and a merge base locally too.
- **Splitting a board across files.** The original plan proposed
  per-node documents for this; its stated 1 MiB trigger was Firestore's
  limit, and doesn't transfer to a Drive file, so the premise needs
  redoing before the idea does. The keyed-map data model does keep the
  change mechanical whenever it's actually needed.
- **Image sizes on the asset record.** `ASSETS.usage` sums `blob.size`
  over a `getAll()`. That's cheap (IndexedDB blobs are disk handles, not
  loaded bytes), but it still touches one record per image. Store `size` on
  the record at save time and sum it with a cursor, falling back to
  `blob.size` for records written before the field existed.

## Split app.js into modules

`app.js` is one IIFE of ~10,000 lines; `MAP.md` and the section banners are
what keep it navigable. Split it into separate files, following current
best practice for a static web app. Native ES modules (`<script
type="module">`) need no build step, since the browser loads them directly
from Pages; a bundler, dependencies or dev tooling are also open if they
serve the app better. That choice belongs to the refactor, not to the
app's current layout. A build step that changes what Pages serves needs a
deploy workflow.

- **Seams already exist.** The banner sections are the module boundaries,
  and `MAP.md` lists them. Pure logic (three-way merge, `normalizeBoard`,
  `sanitizeHtml`, schema checks) moves first and can then be unit-tested
  without a page.
- **The hard part is shared mutable state.** `board`, `currentBoardId`,
  `selectedNodes`, `pendingNodes`, `dock` and friends are closure variables
  every section reads and writes. They need one owning module that
  exports accessors, or a single state object, before anything else
  moves, or the split just turns closure coupling into import cycles.
- **Keep the test seams.** `window.__wb_*` hooks stay, set from whichever
  module owns the function.
- **Tooling follows.** `npm run map` and the `@docs` tests generate from
  `app.js` banners and would need to read per-file banners instead.

## Docked buttons: position relative to their root

A docked button stores an absolute canvas `x/y` that `layoutAttachments()`
rewrites whenever its root moves or grows (`ARCHITECTURE.md` → *Docked
buttons*). That churn makes every root move look like an edit to every
docked button, which the merge has to special-case (a delete beats a
derived-only change; see `onlyDerivedChanged`).

Alternatives, recorded with why they weren't taken yet:

- **Store an offset from the root instead of an absolute position.** Moving
  the root would no longer touch the button's record. Doesn't remove the
  special case on its own: a root that grows (a card's text gets longer)
  still moves its tray, so the offset still changes. It also changes what
  `x/y` means, so it needs a schema bump; older deployed clients would
  otherwise place buttons at the offset as if it were a canvas position.
- **Parent the button's element to its root and store no position.** The
  button would follow its root for free. But the stored position is the
  only DOM-free geometry for a docked button: lazy hydration decides what
  to draw from record `x/y` (`estGeom`) before the root is rendered, a
  card's height usually isn't stored, and an orphaned button (its root
  deleted, possibly by a merge) needs a last-known position to stay put.
  It would also break code that assumes nodes sit directly in `#world`:
  drag, selection, z-order, connections, the side panel and button chains.

Worth revisiting together with any wider redesign of how docked items are
stored, not as a standalone change.

## One shared search for canvas targets

Several gestures look for "the node near this point" by walking
`board.cards` themselves, and each has to remember to skip what the canvas
isn't really showing: a docked frame (`isRegionTab`) — hidden by
`.frame-docked` but still holding its layout box — and nodes that live in
the other window (`dockMembers`). Each one that forgot became its own bug:

- button snapping attached to a docked frame's hidden title tab
  (fixed with a check in `buildSnapCandidates`);
- keyboard connect could aim from the canvas at a side-panel node, making an
  arrow that's hidden immediately (fixed with a same-window check in
  `kbConnectTargets`);
- Tab, Alt+Arrow and keyboard connect could land on a docked frame's hidden
  outline (fixed with `isRegionTab` checks in `orderedNodeIds` and
  `spatialNav`);
- box-select already has the check (`isRegionTab` in its scan).

A tag or class on the element wouldn't help: the scans iterate records, not
elements, and would still have to test for it. What would help is one
helper — e.g. `canvasTargets(windowGroup)` — that yields only the nodes
visible and interactive in that window, with snapping, box-select, keyboard
navigation and keyboard connect built on it. A new kind of hidden or stowed node then gets
excluded in one place instead of in every scan.

Small and local, but it changes four scans at once, so it wants its own
change with tests for each, not a ride-along on a single fix.
