// ════════════════════════════════════════════════════════
//  DATA MODEL — one board document. Keyed MAPS for every collection;
//  positions in world coordinates. Synced to Drive as JSON. This module
//  holds the schema, the blank and normalized shapes of a board, and what
//  of it goes to storage. Pure: no DOM, no app state, nothing happens at
//  import, so it loads and tests anywhere (tests/model.spec.js).
// ════════════════════════════════════════════════════════
export const SCHEMA_VERSION = 1;

export function blankBoard() {
  return {
    schema: SCHEMA_VERSION,
    version: 0,                       // bumped on every commit — the sync watermark
    viewport: { x: 0, y: 0, zoom: 1 },// world-space offset + scale
    cards: {},                        // { id: { x, y, title, body } }
    iframes: {},                      // { id: { x, y, w, h, src } }
    connections: {}                   // { id: { from, to } } — from/to are any node id
  };
}

// The document's own top-level names. Anything else up there is a field this
// build has never heard of — mergeBoards carries it through rather than
// rebuilding the document without it, and `schema` is how a future build says
// the fields we DO know have changed meaning. See "Forward compatibility".
export const BOARD_COLLECTIONS = ['cards', 'iframes', 'connections'];
export const BOARD_FIELDS = new Set(['schema', 'version', 'viewport', ...BOARD_COLLECTIONS]);
// A board written by a NEWER deploy. Additive change is safe on its own (the
// unknown fields ride through untouched), but a schema bump is the signal that
// a field we already read now means something else — and no amount of
// preservation survives being misread. Builds that see this stop touching the
// board instead of syncing a wrong interpretation of it back over the original.
export const schemaTooNew = (content) => Number(content && content.schema) > SCHEMA_VERSION;

export function isPlainBoardObject(d) {
  return !!d && typeof d === 'object' && !Array.isArray(d);
}

// Shallow-merge arbitrary data onto a blank board so missing/future fields
// stay valid. Shared by content load and JSON import.
export function normalizeBoard(data) {
  return Object.assign(blankBoard(), data, {
    viewport: Object.assign({ x: 0, y: 0, zoom: 1 }, data && data.viewport),
    cards: (data && data.cards) || {},
    iframes: (data && data.iframes) || {},
    connections: (data && data.connections) || {}
  });
}

export function newBoardId() {
  return 'b_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

export const schemaBlocked = (entry) => Number(entry && entry.remoteSchema) > SCHEMA_VERSION;

// Viewport (pan/zoom) is a per-DEVICE view preference, NOT board content: it's
// stored under its own local key, never written to Drive, and never bumps the
// content version. This stops pans/zooms from churning the sync (and from
// yanking one device's view to another's when a remote change is pulled).
export const contentForStore = (b) => { const { viewport, ...rest } = b; return rest; };

export function safeParse(s) { try { return JSON.parse(s); } catch { return {}; } }
