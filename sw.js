// ════════════════════════════════════════════════════════
//  OFFLINE SHELL
//  All of a user's data is already local (localStorage + IndexedDB); the only
//  thing that needed the network was the app itself. This caches the shell so
//  the whiteboard opens with no connection at all.
//
//  NETWORK-FIRST, cache as the fallback. Cache-first loads faster and is the
//  wrong trade here: `main` auto-deploys, so cache-first means every user runs
//  one deploy behind until the worker updates — and "an old client is holding a
//  board a newer one wrote" is the exact hazard the app's schema guard exists to
//  contain. Network-first buys offline without ever serving stale code to an
//  online user, which also means NO update prompt and no skipWaiting: there is
//  nothing to hurry, because the page is already fresh whenever the network
//  answers. Its other payoff is that this file is a no-op online, so it cannot
//  change how the app behaves under test either.
//
//  Two things it deliberately does NOT touch:
//  - Anything cross-origin. Google's scripts and every Drive API call fall
//    straight through, so the network-clean guarantee and the auth flow can't
//    be affected by anything in here.
//  - Anything that isn't the shell. An embedded page is CONTENT, not shell:
//    intercepting it would put this worker in the middle of arbitrary iframes it
//    has no business caching.
// ════════════════════════════════════════════════════════
'use strict';

// Bumping this drops the old cache on activate. Forgetting to bump is SAFE:
// every successful online fetch refreshes its own entry, so a stale precache
// self-heals on the next connected load. The version only tidies up entries for
// files that no longer exist.
const CACHE = 'whiteboard-shell-v4';

const SHELL = [
  './',
  './index.html',
  './styles.css',
  // Every module under src/ — a missing one is an offline boot that fails
  // on its import. tests/offline.spec.js checks this list against the tree.
  './src/boot.js',
  './src/core/assets.js',
  './src/core/commit.js',
  './src/core/constants.js',
  './src/core/export.js',
  './src/core/library.js',
  './src/core/persistence.js',
  './src/core/undo.js',
  './src/interaction/canvas.js',
  './src/interaction/clipboard.js',
  './src/interaction/delete.js',
  './src/interaction/drag.js',
  './src/interaction/image-paste.js',
  './src/interaction/keyboard-nav.js',
  './src/interaction/keyboard.js',
  './src/interaction/selection.js',
  './src/interaction/touch.js',
  './src/main.js',
  './src/model/board.js',
  './src/model/labels.js',
  './src/model/merge.js',
  './src/model/sanitize.js',
  './src/nodes/button.js',
  './src/nodes/card.js',
  './src/nodes/connections.js',
  './src/nodes/docked-buttons.js',
  './src/nodes/frame.js',
  './src/nodes/iframe.js',
  './src/nodes/image.js',
  './src/nodes/ports.js',
  './src/nodes/registry.js',
  './src/nodes/rename.js',
  './src/state.js',
  './src/sync/asset-sync.js',
  './src/sync/background-sync.js',
  './src/sync/drive-sync.js',
  './src/sync/google-drive.js',
  './src/sync/merge-review.js',
  './src/sync/other-tabs.js',
  './src/ui/add-tools.js',
  './src/ui/announce.js',
  './src/ui/board-library.js',
  './src/ui/color-filter.js',
  './src/ui/context-menu.js',
  './src/ui/dock-window.js',
  './src/ui/help.js',
  './src/ui/listbox-nav.js',
  './src/ui/modals.js',
  './src/ui/pin-dock.js',
  './src/ui/quick-jump.js',
  './src/ui/rich-text.js',
  './src/ui/settings.js',
  './src/view/fit.js',
  './src/view/hydration.js',
  './src/view/view.js',
  './config.js',
  './icons/add.svg',
  './icons/button.svg',
  './icons/card.svg',
  './icons/center_focus_strong.svg',
  './icons/check.svg',
  './icons/delete.svg',
  './icons/edit.svg',
  './icons/fit_screen.svg',
  './icons/format_bold.svg',
  './icons/format_italic.svg',
  './icons/format_list_bulleted.svg',
  './icons/format_list_numbered.svg',
  './icons/help.svg',
  './icons/image.svg',
  './icons/link.svg',
  './icons/redo.svg',
  './icons/remove.svg',
  './icons/settings.svg',
  './icons/tag.svg',
  './icons/undo.svg',
];

// Resolved against the worker's own location, so the same file works at the
// site root (the test server) and under /conspiracy/ (Pages) with no config.
const SHELL_URLS = new Set(SHELL.map((p) => new URL(p, self.location.href).href));

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // One at a time rather than cache.addAll: addAll is all-or-nothing, so a
    // single missing icon would leave the worker permanently uninstalled and
    // the app with no offline at all. A gap is worth more than a cliff.
    await Promise.all(SHELL.map((p) =>
      cache.add(new Request(p, { cache: 'reload' })).catch(() => {})));
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.map((n) => (n === CACHE ? null : caches.delete(n))));
    // Control the page that registered us, so offline works on the FIRST visit
    // rather than only from the second load onward. Safe precisely because
    // network-first means taking control changes nothing while online.
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (url.origin !== self.location.origin) return;        // Drive, Google, embeds elsewhere
  // A TOP-LEVEL navigation is the app opening, so it's ours. An iframe is also
  // `mode: 'navigate'` — `destination` is the only thing that separates them,
  // and getting this wrong put the worker in the middle of every same-origin
  // embed on the board. Otherwise: the shell, and nothing else the board
  // happens to reference.
  const topLevelNav = req.mode === 'navigate' && req.destination === 'document';
  const isShell = SHELL_URLS.has(url.href.split('#')[0]);
  if (!topLevelNav && !isShell) return;
  e.respondWith(networkFirst(req));
});

async function networkFirst(req) {
  try {
    // The app is many module files with unhashed names, and Pages lets the
    // browser cache each for 10 minutes. A plain fetch could pair a fresh
    // main.js with a stale module from just before a deploy — an import of
    // a name the old file doesn't export, and the app fails to start.
    // `no-cache` revalidates every shell file (a cheap 304 when unchanged),
    // so one load is always one deploy. Not for navigations: re-creating a
    // navigate request changes its mode and redirect handling.
    const res = await fetch(req, req.mode === 'navigate' ? undefined : { cache: 'no-cache' });
    // Only a real same-origin success is worth keeping. Caching an error or an
    // opaque response here would hand it back as the offline answer forever.
    if (res && res.ok && res.type === 'basic') {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
    }
    return res;
  } catch (err) {
    const hit = await caches.match(req, { ignoreSearch: true });
    if (hit) return hit;
    // A deep link (#board=…, ?anything) is still the app asking to start. Serve
    // the shell and let the app read the board out of local storage, which is
    // where it lives anyway.
    if (req.mode === 'navigate' && req.destination === 'document') {
      const shell = await caches.match('./index.html', { ignoreSearch: true })
                 || await caches.match('./', { ignoreSearch: true });
      if (shell) return shell;
    }
    throw err;
  }
}
