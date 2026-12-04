// ════════════════════════════════════════════════════════
//  CONSTANTS — tuning values that more than one part of the app
//  reads: zoom limits and speed, the embed logical width and its
//  lazy-load thresholds, and the legacy single-board storage key.
// ════════════════════════════════════════════════════════
export const STORAGE_KEY = 'whiteboard';
export const MIN_ZOOM = 0.1;   // 10% overview
export const MAX_ZOOM = 4;     // 400% detail (past this, DOM text blurs)
export const ZOOM_SPEED = 0.0035; // wheel/pinch → zoom sensitivity (higher = faster)
// Every iframe lays its page out at this logical width (a desktop layout),
// then we CSS-scale that render down to fit the node's box. Zoomed out it's
// a crisp thumbnail; zoomed in it sharpens to a normal desktop view instead
// of a magnified narrow/mobile layout.
export const IFRAME_LOGICAL_WIDTH = 1440;
// Lazy-load iframes in tiers: frames the user can SEE load immediately;
// frames within a prefetch ring around the viewport load one at a time in
// idle moments (nearest first); everything else stays a placeholder.
// Heavy embeds (e.g. Google Docs) far off-screen or shrunk to a dot never
// cost anything until approached or clicked.
export const FRAME_MIN_LOAD_PX = 120;      // skip loading if narrower than this on screen
export const FRAME_PREFETCH_MARGIN = 1;    // idle-prefetch ring: within one viewport of every edge
