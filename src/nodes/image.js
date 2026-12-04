// ════════════════════════════════════════════════════════
//  IMAGE NODE — a picture as a node in its own right, rather than a card that
//  happens to contain one. A `kind` on the cards collection like buttons and
//  frames (never a new collection — see ARCHITECTURE.md → Node kinds).
//  data: { kind:'image', x, y, w, h, asset, title? }.
//
//  w/h are the DISPLAY box in world px, independent of the asset's own pixels.
//  That independence is not laziness: an asset id's bytes are immutable —
//  every device that has them keeps them, and Drive copies are never reaped —
//  so re-encoding on resize would mint a new id and strand the old bytes.
//  Nothing the user does to an image node ever touches the stored bytes.
//
//  A card body can still hold an inline `<img>` (paste while editing text);
//  the two paths share the asset store and nothing else.
// ════════════════════════════════════════════════════════
import './frame.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { ASSETS } from '../core/assets.js';
import { commit } from '../core/commit.js';
import { deleteNode } from '../interaction/delete.js';
import { startNodeDrag } from '../interaction/drag.js';
import { nodePointerSelect, selectedNodes, selectNode } from '../interaction/selection.js';
import { state } from '../state.js';
import { renderCard } from '../ui/color-filter.js';
import { addToDockTab, pointerWorld, worldFor } from '../ui/dock-window.js';
import { copyNodeLink } from '../view/fit.js';
import { applyNodeColor, applyNodeZ } from './card.js';
import { redrawConnectionsFor } from './connections.js';
import { makeBoxResizable } from './frame.js';
import { addPorts } from './ports.js';
import { newId, nodeEls } from './registry.js';
import { makeRenamable } from './rename.js';

const IMAGE_MAX_DISPLAY = 360;      // world px, longest edge of a fresh image
const IMAGE_MIN_SIZE = 24;
const ASSET_ID_RE = /^a_[a-z0-9]{4,64}$/;

// Shape masks. A mask, emphatically — nothing is removed from the picture, so
// switching back to Rectangle restores all of it. The geometry lives in CSS
// (one `--clip` per shape, keyed on data-shape), which is what lets the
// context menu's preview chips and the node itself share one definition
// instead of drifting apart. This list is the closed set of valid keys:
// board content is untrusted, and only a key from here reaches the DOM.
// `ratio` is the box w/h at which the shape comes out REGULAR — a true circle,
// an equilateral triangle — which is what a modifier held during a crop locks
// to. It isn't 1 for every shape: the polygons are percentages of the box, and
// an equilateral triangle (or a regular hexagon, by the same construction) is
// √3/2 as tall as it is wide.
//
// Removing a key here is safe and needs no migration: imageShape() falls back
// to 'rect' for anything not in this list, so a board that still stores a
// retired shape shows the whole picture rather than a broken mask.
const EQUILATERAL = 2 / Math.sqrt(3);
export const IMAGE_SHAPES = [
  { key: 'rect', label: 'Rectangle', ratio: 1 },
  { key: 'round', label: 'Rounded', ratio: 1 },
  { key: 'circle', label: 'Circle', ratio: 1 },
  { key: 'triangle', label: 'Triangle', ratio: EQUILATERAL },
  { key: 'diamond', label: 'Diamond', ratio: 1 },
  { key: 'hexagon', label: 'Hexagon', ratio: EQUILATERAL },
];
export const imageShape = (data) =>
  (IMAGE_SHAPES.some((s) => s.key === data.shape) ? data.shape : 'rect');
const shapeRatio = (data) =>
  (IMAGE_SHAPES.find((s) => s.key === imageShape(data)) || { ratio: 1 }).ratio;

export function setImagesShape(ids, key) {
  let changed = false;
  for (const id of ids) {
    const d = state.board.cards[id];
    if (!d || d.kind !== 'image' || imageShape(d) === key) continue;
    if (key === 'rect') delete d.shape; else d.shape = key;
    renderImageNode(id);
    changed = true;
  }
  if (changed) commit();
}

// Starting box for an asset, never upscaling: a 16×16 favicon should arrive
// at 16×16, not blown up to 360 wide.
export function imageBox(rec) {
  const w = rec.w || IMAGE_MAX_DISPLAY, h = rec.h || IMAGE_MAX_DISPLAY;
  const scale = Math.min(1, IMAGE_MAX_DISPLAY / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
}

export function renderImageNode(id) {
  const data = state.board.cards[id];
  let el = nodeEls.get(id);
  if (!el) {
    el = document.createElement('div');
    el.className = 'node image-node';
    el.dataset.id = id;
    // The bar sits outside the box (above it), so it stays legible on a
    // 24px-tall image and never covers the picture it describes.
    // .image-shade exists only to cast the shadow: a filter and a clip-path on
    // the SAME element would have the clip cut the shadow away (filters paint
    // before clipping), so the shadow has to sit one level out from .image-clip.
    el.innerHTML = `
        <div class="image-shade"><div class="image-clip"><img class="image-src" alt="" draggable="false"></div></div>
        <div class="image-bar">
          <span class="image-label" title="Double-click to rename" spellcheck="false"></span>
          <button class="copy-link icon-btn" title="Copy link to this image" aria-label="Copy link to this image"><span class="icon icon-tag"></span></button>
          <button class="card-delete icon-btn" title="Delete image" aria-label="Delete image"><span class="icon icon-delete"></span></button>
        </div>
        ${['n', 's', 'e', 'w'].map((d) =>
          `<div class="image-handle handle-${d}" data-dir="${d}"></div>`).join('')}
        ${['nw', 'ne', 'sw', 'se'].map((d) =>
          `<div class="image-handle image-corner corner-${d}" data-dir="${d}"></div>`).join('')}`;
    worldFor(id).appendChild(el);
    nodeEls.set(id, el);
    wireImageNode(id, el);
    addPorts(el, id);
  }
  el.style.left = data.x + 'px';
  el.style.top = data.y + 'px';
  el.style.width = (data.w || IMAGE_MAX_DISPLAY) + 'px';
  el.style.height = (data.h || IMAGE_MAX_DISPLAY) + 'px';
  el.dataset.shape = imageShape(data);
  applyNodeColor(el, data.color);
  applyNodeZ(el, data);
  const labelEl = el.querySelector('.image-label');
  if (document.activeElement !== labelEl) labelEl.textContent = data.title || '';
  applyCropStyle(el, data);
  hydrateImageNode(el, data);
  if (cropId === id) layoutCrop(id);
  return el;
}

// The image node's half of the asset contract — hydrateAssets() does this job
// for images inside card bodies. Idempotent: a node re-renders on every pull,
// merge and undo, and the record only ever holds the id.
export function hydrateImageNode(el, data) {
  const img = el.querySelector('.image-src');
  img.alt = data.title || '';
  const aid = ASSET_ID_RE.test(data.asset || '') ? data.asset : '';
  if (img.dataset.assetLoaded && img.dataset.assetLoaded !== aid) {
    img.removeAttribute('src');                 // a merge repointed the node
    delete img.dataset.assetLoaded;
  }
  if (!aid) { el.classList.add('asset-missing'); return; }
  if (img.dataset.assetLoaded === aid) return;
  ASSETS.url(aid).then((u) => {
    if (!img.isConnected || (state.board.cards[el.dataset.id] || {}).asset !== aid) return;
    if (u) { img.src = u; img.dataset.assetLoaded = aid; el.classList.remove('asset-missing'); }
    // No bytes on this device: a board synced ahead of its images, or an
    // evicted store. The box is stored, so the placeholder holds the layout —
    // and assetLoaded stays unset so a later render tries again.
    else el.classList.add('asset-missing');
  });
}

function wireImageNode(id, el) {
  el.addEventListener('pointerdown', (e) => {
    // Mid-crop, Shift/Ctrl/Cmd mean "keep the shape regular" — they must not
    // ALSO toggle this node out of the selection on the way past.
    if (cropId === id) { if (!selectedNodes.has(id)) selectNode(id); return; }
    nodePointerSelect(id, e);
  }, true);
  // No header: there's no text to place a caret in, so the picture itself is
  // the drag surface. Handles and bar buttons opt out.
  el.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button, .image-handle')) return;
    if (el.querySelector('.image-label').isContentEditable) return;
    if (cropId === id) startCropPan(id, el, e);   // the window pans; the node stays put
    else startNodeDrag(id, el, e);
  });
  // Double-click to crop, matching "double-click an embed to use it": the
  // gesture for "work inside this node" rather than with it.
  el.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, .image-handle')) return;
    e.stopPropagation();
    if (cropId !== id) enterCrop(id);
  });

  const labelEl = el.querySelector('.image-label');
  makeRenamable(labelEl, {
    onInput: (v) => { if (!state.board.cards[id]) return; state.board.cards[id].title = v; commit({ coalesce: true, affects: { ids: [id], color: false } }); },
    onCommit: (v) => {
      if (!state.board.cards[id]) return;
      // Absent, not empty: the label doubles as the image's alt text, and an
      // empty string is the correct alt for a decorative image.
      if (v) state.board.cards[id].title = v; else delete state.board.cards[id].title;
      renderImageNode(id);
      commit();
    },
  });

  const copyBtn = el.querySelector('.copy-link');
  copyBtn.addEventListener('click', (e) => { e.stopPropagation(); copyNodeLink(id, copyBtn); });
  el.querySelector('.card-delete').addEventListener('click', (e) => { e.stopPropagation(); deleteNode(id); });

  makeBoxResizable(id, el, {
    selector: '.image-handle',
    minW: IMAGE_MIN_SIZE, minH: IMAGE_MIN_SIZE,
    // Two different jobs for the modifier, because the default differs:
    //
    // Resizing, the proportions are already held (that's what you want 99% of
    // the time), so the modifier RELEASES them for a deliberate stretch.
    // Cropping, the rect has to be free — most crops anyone wants are a
    // different shape from the original — so the modifier CONSTRAINS instead,
    // to whatever makes the current mask regular: a circle actually round, a
    // triangle equilateral. Any of Shift/Ctrl/Cmd, since which one it is isn't
    // worth remembering (and Ctrl-drag is a right-click on a Mac trackpad).
    lockAspect: (ev, dir, boxAspect) => {
      const mod = ev.shiftKey || ev.ctrlKey || ev.metaKey;
      if (cropId === id) return mod ? shapeRatio(state.board.cards[id]) : null;
      return dir.length === 2 && !mod ? boxAspect : null;
    },
    clamp: (...args) => { if (cropId === id) clampCropBox(...args); },
    onResize: () => {
      if (cropId === id) updateCrop(id);
      redrawConnectionsFor(id);
    },
    // Hold the mode for the length of the gesture — see exitCrop().
    onStart: () => { cropBusy = cropId === id; },
    onEnd: () => { cropBusy = false; },
  });
}

// ── Crop. Non-destructive, like the shape masks: `crop` is a source rect in
// 0..1 of the asset and the bytes are never touched.
//
// The whole model is two rects. The node box is a WINDOW; the GHOST is where
// the whole picture would sit if the window showed all of it. `crop` is
// re-derived from the pair on every frame, and each gesture moves exactly one
// of them: a handle drag moves the box (the edge you pull is the edge you meant
// to move), a drag inside moves the ghost (the picture slides, the node stays
// put on the board). Nothing else to keep in step, no accept step to get wrong,
// and every crop drag is an ordinary undoable edit like any other. ──
const FULL_CROP = { x: 0, y: 0, w: 1, h: 1 };
export const CROP_Z = '60';
export let cropId = null;      // which image node is in crop mode (runtime only)
let cropGhost = null;   // its whole-picture rect in world px, fixed while cropping
let cropBusy = false;   // a crop gesture is in flight and owns the mode
const round4 = (n) => Math.round(n * 1e4) / 1e4;

// Board content is untrusted, and a `w` of 0 (or of "0") divides into an
// infinitely wide image — so read the rect defensively rather than trust it.
function cropRect(data) {
  const c = data && data.crop;
  if (!c || typeof c !== 'object') return FULL_CROP;
  const num = (v, dflt) => (typeof v === 'number' && isFinite(v) ? v : dflt);
  const w = Math.min(1, Math.max(0.01, num(c.w, 1)));
  const h = Math.min(1, Math.max(0.01, num(c.h, 1)));
  return {
    w, h,
    x: Math.min(1 - w, Math.max(0, num(c.x, 0))),
    y: Math.min(1 - h, Math.max(0, num(c.y, 0))),
  };
}

// The crop rect maps onto the node box, so the <img> is sized as a multiple of
// that box and offset by the rect's origin. Percentages throughout, which is
// what lets a later resize rescale the framing with no JS at all.
function applyCropStyle(el, data) {
  const img = el.querySelector('.image-src');
  const c = cropRect(data);
  img.style.width = round4(100 / c.w) + '%';
  img.style.height = round4(100 / c.h) + '%';
  img.style.left = round4(-100 * c.x / c.w) + '%';
  img.style.top = round4(-100 * c.y / c.h) + '%';
}

export function enterCrop(id) {
  const data = state.board.cards[id];
  if (!data || data.kind !== 'image') return;
  exitCrop();
  const el = nodeEls.get(id);
  if (!el) return;
  const c = cropRect(data);
  // Derived ONCE and then held: re-deriving per frame would chase the very box
  // the user is dragging, and the picture would slide out from under them.
  const gw = data.w / c.w, gh = data.h / c.h;
  cropGhost = { x: data.x - c.x * gw, y: data.y - c.y * gh, w: gw, h: gh };
  cropId = id;
  selectNode(id);
  el.classList.add('cropping');
  applyNodeZ(el, data);          // the ghost spills outside the box; keep it above
  layoutCrop(id);
}

export function exitCrop() {
  // A gesture owns the mode until it ends. Every hook in a crop drag reads
  // `cropId` per frame, so anything that dropped the mode mid-drag turned that
  // same drag into a plain resize under the user's hand — the box scaling the
  // picture instead of cropping it, halfway through.
  if (cropBusy || !cropId) return;
  const el = nodeEls.get(cropId);
  const data = state.board.cards[cropId];
  cropId = null;
  cropGhost = null;
  if (!el) return;
  el.classList.remove('cropping');
  const layer = el.querySelector('.crop-layer');
  if (layer) layer.remove();
  if (data) applyNodeZ(el, data); else el.style.zIndex = '';   // stacking back to the record
}

// Place the ghost layer behind the box. Re-run on every frame of a crop
// gesture: the layer is positioned relative to a box that is itself moving.
function layoutCrop(id) {
  const el = nodeEls.get(id);
  const data = state.board.cards[id];
  if (!el || !data || !cropGhost) return;
  let layer = el.querySelector('.crop-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.className = 'crop-layer';
    layer.innerHTML = '<img class="crop-ghost" alt="" draggable="false">' +
      '<span class="crop-hint">drag to crop · ⇧ keeps the shape regular · Esc when done</span>';
    el.insertBefore(layer, el.firstChild);      // painted UNDER the bright window
  }
  const ghostImg = layer.querySelector('.crop-ghost');
  const src = el.querySelector('.image-src').getAttribute('src');
  if (src && ghostImg.getAttribute('src') !== src) ghostImg.src = src;
  layer.style.left = (cropGhost.x - data.x) + 'px';
  layer.style.top = (cropGhost.y - data.y) + 'px';
  layer.style.width = cropGhost.w + 'px';
  layer.style.height = cropGhost.h + 'px';
}

// Box vs. the pinned ghost IS the crop rect, by definition — so a gesture only
// has to move the box and call this.
function updateCrop(id) {
  const data = state.board.cards[id];
  if (!data || !cropGhost) return;
  // Through the same reader the render path uses, so pixel rounding can't leave
  // a hair of negative x in a record — one normalizer, not two.
  const c = cropRect({ crop: {
    x: (data.x - cropGhost.x) / cropGhost.w,
    y: (data.y - cropGhost.y) / cropGhost.h,
    w: data.w / cropGhost.w,
    h: data.h / cropGhost.h,
  } });
  // "The whole picture" is the ABSENCE of the field, not {0,0,1,1}: one less
  // thing in the JSON, and one less field for a merge to conflict over.
  if (c.x <= 0 && c.y <= 0 && c.w >= 1 && c.h >= 1) delete data.crop;
  else data.crop = { x: round4(c.x), y: round4(c.y), w: round4(c.w), h: round4(c.h) };
  applyCropStyle(nodeEls.get(id), data);
  layoutCrop(id);
}

// Keep a crop gesture inside the ghost.
//
// The whole job is to bound the SIZE by the room left between the ANCHORED
// edge and the picture, then place the box from that anchor. The anchor is the
// edge the user isn't dragging, and it must never travel: bounding against the
// ghost's full width instead lets the box grow past the anchor and get shoved
// back inside, so overshooting the picture dragged the opposite edge along with
// it — and pulling back walked it home again, which reads exactly like the crop
// snapping to where it started.
//
// (It can't undershoot the minimum size: the box began inside the ghost, so the
// room from an anchored edge is at least the box's own size.)
function clampCropBox(data, o, { dir, lock, want, base }) {
  const g = cropGhost;
  if (!g) return;
  const maxW = dir.includes('w') ? o.x + o.w - g.x : g.x + g.w - o.x;
  const maxH = dir.includes('n') ? o.y + o.h - g.y : g.y + g.h - o.y;
  if (lock) {
    // Scale both by one factor — capping the overshooting side alone would
    // break the very ratio the user is holding a key to keep, in either
    // direction (see the paired floor in makeBoxResizable).
    // Same paired floor as the drag itself, and it has to come first: the
    // re-drive below can hand this a size the pointer ran past zero, and a
    // negative one would come back out of `s` scaled UP.
    const fw = Math.max(IMAGE_MIN_SIZE, IMAGE_MIN_SIZE * lock);
    const floor = () => ({ w: fw, h: fw / lock });
    const fit = (w, h) => {
      if (!(w > 0) || !(h > 0)) return floor();
      const s = Math.min(1, maxW / w, maxH / h);
      w *= s; h *= s;
      return w >= fw ? { w, h } : floor();
    };
    let r = fit(data.w, data.h);
    // That single factor has a failure mode of its own. The ratio is driven by
    // whichever axis the pointer moved MOST; if that axis is already flush
    // against the picture, scaling back to fit lands on exactly the size we
    // started at — so the drag does nothing at all, and the movement on the
    // other axis (which may have had plenty of room) is thrown away with it.
    // That is what made the four mixed diagonals — pushing one edge out while
    // pulling the other in — dead handles, but only with the modifier held.
    // So when the dominant axis has nowhere to go, re-drive from the other one.
    //
    // "Where we started" is the ratio-holding BASE, not the raw starting rect:
    // measured against a free rect the test never fires on a non-square window,
    // because the ratio snap alone already changed the size.
    const stuck = (v) => Math.round(v.w) === Math.round(base.w) && Math.round(v.h) === Math.round(base.h);
    if (want && stuck(r)) {
      const alt = Math.abs(want.w - base.w) >= Math.abs(want.h - base.h)
        ? fit(want.h * lock, want.h)      // width was driving, and it's pinned
        : fit(want.w, want.w / lock);
      if (!stuck(alt)) r = alt;           // still nothing to give: leave it pinned
    }
    data.w = r.w;
    data.h = r.h;
  } else {
    data.w = Math.min(data.w, maxW);
    data.h = Math.min(data.h, maxH);
  }
  data.w = Math.round(data.w);
  data.h = Math.round(data.h);
  data.x = Math.round(dir.includes('w') ? o.x + o.w - data.w : o.x);
  data.y = Math.round(dir.includes('n') ? o.y + o.h - data.h : o.y);
}

// Slide the picture under the window — what dragging means while cropping.
//
// This moves the GHOST, not the box: the node stays exactly where the user put
// it on the board while they reframe what's inside it. (A handle drag is the
// other way round — there the box moves and the picture holds still, because
// the edge you pull is the edge you meant to move.)
function startCropPan(id, el, e) {
  if (e.button !== 0) return;
  e.preventDefault();
  const data = state.board.cards[id];
  const g = cropGhost;
  if (!data || !g) return;
  const start = pointerWorld(e);
  const pid = e.pointerId;
  const o = { x: g.x, y: g.y };
  let moved = false;
  cropBusy = true;
  const onMove = (ev) => {
    if (ev.pointerId !== pid) return;
    const now = pointerWorld(ev);
    // The window has to stay over the picture: the ghost can't slide past the
    // box's near edge, nor pull its far edge inside it.
    g.x = Math.min(data.x, Math.max(data.x + data.w - g.w, o.x + now.x - start.x));
    g.y = Math.min(data.y, Math.max(data.y + data.h - g.h, o.y + now.y - start.y));
    updateCrop(id);
    moved = true;
  };
  const onUp = (ev) => {
    if (ev.pointerId !== pid) return;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    cropBusy = false;
    if (moved) commit();
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
}

// Keyboard pan: the arrows' step, applied to the ghost. The sign is inverted
// because the arrow names what you want to SEE more of — press Right and the
// window looks further right, so the picture under it slides left.
export function nudgeCrop(dx, dy) {
  const data = state.board.cards[cropId];
  const g = cropGhost;
  if (!data || !g) return;
  g.x = Math.min(data.x, Math.max(data.x + data.w - g.w, g.x - dx));
  g.y = Math.min(data.y, Math.max(data.y + data.h - g.h, g.y - dy));
  updateCrop(cropId);
  commit({ coalesce: true, affects: { ids: [cropId], color: false } });   // a burst is one step
}

// Clicking away is "done", the same as every other in-place editor here. The
// ghost layer takes no pointer events, so a click on the dimmed surround
// counts as away — which is what it looks like.
document.addEventListener('pointerdown', (e) => {
  if (!cropId) return;
  const el = nodeEls.get(cropId);
  const inMenu = e.target.closest && e.target.closest('#context-menu');
  if (inMenu || (el && el.contains(e.target))) return;
  // A press this far away means nothing of ours is mid-drag, so the mode can
  // always be left this way even if a gesture never saw its pointerup.
  cropBusy = false;
  exitCrop();
}, true);

export function createImageNode(worldX, worldY, rec, opts) {   // opts: see createCard
  const id = newId('c_');
  const box = imageBox(rec);
  state.board.cards[id] = {
    kind: 'image', x: Math.round(worldX), y: Math.round(worldY),
    w: box.w, h: box.h, asset: rec.id,
  };
  if (opts && opts.intoDock) addToDockTab([id]);
  commit();
  renderCard(id);
  selectNode(id);
  return id;
}
