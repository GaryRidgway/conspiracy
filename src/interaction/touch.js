// ════════════════════════════════════════════════════════
//  TOUCH GESTURES — one finger pans the canvas or drags a
//  node (through the pointer handlers in canvas.js); two fingers
//  pinch-zoom/pan anywhere; long-press stands in for
//  right-click, and on empty canvas it arms the marquee.
// ════════════════════════════════════════════════════════
import './canvas.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { MAX_ZOOM, MIN_ZOOM } from '../core/constants.js';
import { exitInteract } from '../nodes/iframe.js';
import { state } from '../state.js';
import {
  applyCtxViewport, ctxOrigin, ctxToWorld, ctxViewport, dockSvg, dockViewport,
  dockWorld,
} from '../ui/dock-window.js';
import { endPanLayer, markPanActive, svg, viewport, world } from '../view/view.js';
import { startBoxSelect, startPan } from './canvas.js';

const touchPts = new Map();       // pointerId → live {x, y} of each finger on the board
const claimedTouches = new Set(); // fingers whose lift must NOT click (pinch members, fired long-presses)
let pinch = null;                 // { a, b, d0, z0, w0 } while two fingers own the view
let abortingTouch = 0;            // synthetic pointercancel below must not untrack fingers
let longPress = null;             // { id, x, y, target, onCanvas, timer }
const LONG_PRESS_MS = 500, LONG_PRESS_SLOP = 8;

// Every drag in the app tears down on pointercancel, so a synthetic cancel
// is a universal "the view is taking this finger back" signal — no
// per-gesture abort plumbing. pointerId filtering makes it precise.
function abortTouchGesture(pid) {
  abortingTouch++;
  window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: pid, pointerType: 'touch', bubbles: true }));
  abortingTouch--;
}

function cancelLongPress() {
  if (!longPress) return;
  clearTimeout(longPress.timer);
  longPress = null;
}
function scheduleLongPress(e, ctx) {
  cancelLongPress();
  longPress = {
    id: e.pointerId, x: e.clientX, y: e.clientY, target: e.target, ctx,
    onCanvas: e.target === viewport || e.target === world || e.target === svg ||
              e.target === dockViewport || e.target === dockWorld || e.target === dockSvg,
    timer: setTimeout(fireLongPress, LONG_PRESS_MS),
  };
}
function fireLongPress() {
  const lp = longPress;
  longPress = null;
  if (!lp || pinch || !touchPts.has(lp.id)) return;
  abortTouchGesture(lp.id);       // the pan/drag this press started must not resume
  claimedTouches.add(lp.id);      // …and its lift must not count as a tap/click
  const openMenu = () => lp.target.dispatchEvent(new MouseEvent('contextmenu',
    { bubbles: true, cancelable: true, clientX: lp.x, clientY: lp.y }));
  // Empty canvas: hold-then-drag draws the marquee (the zero-size box that
  // appears under the finger is the cue), hold-then-release opens the menu.
  if (lp.onCanvas) startBoxSelect({ clientX: lp.x, clientY: lp.y, pointerId: lp.id, shiftKey: false }, { onTap: openMenu, ctx: lp.ctx });
  else openMenu();
}

function startPinch(ctx) {
  cancelLongPress();
  exitInteract();
  const [a, b] = [...touchPts.keys()];
  const pa = touchPts.get(a), pb = touchPts.get(b);
  const m0 = { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
  pinch = {
    a, b, ctx,
    d0: Math.max(30, Math.hypot(pa.x - pb.x, pa.y - pb.y)),   // floor: adjacent fingers would explode the ratio
    z0: ctxViewport(ctx).zoom,
    w0: ctxToWorld(ctx, m0.x, m0.y),
  };
  claimedTouches.add(a).add(b);
}
function pinchMove() {
  const pa = touchPts.get(pinch.a), pb = touchPts.get(pinch.b);
  const m = { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
  const d = Math.max(30, Math.hypot(pa.x - pb.x, pa.y - pb.y));
  const vp = ctxViewport(pinch.ctx);
  const o = ctxOrigin(pinch.ctx);
  const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, pinch.z0 * (d / pinch.d0)));
  // Anchor from the START of the pinch: the world point that was under the
  // fingers' midpoint stays under the live midpoint, so pan and zoom fall
  // out of one equation and never drift apart across events.
  if (pinch.ctx === 'main') {
    if (next === vp.zoom) markPanActive();
    else endPanLayer();           // never composite while scaling — keep text crisp
  }
  vp.zoom = next;
  vp.x = (m.x - o.x) - pinch.w0.x * next;
  vp.y = (m.y - o.y) - pinch.w0.y * next;
  applyCtxViewport(pinch.ctx);
  commit({ viewportOnly: true });
}
function endPinch(liftedId) {
  const rem = liftedId === pinch.a ? pinch.b : pinch.a;
  const ctx = pinch.ctx;
  pinch = null;
  const p = touchPts.get(rem);
  // the surviving finger keeps panning from where it stands
  if (p) startPan({ clientX: p.x, clientY: p.y, pointerId: rem, button: 0 }, { ctx });
}

const onTouchViewportDown = (ctx) => (e) => {
  if (e.pointerType !== 'touch') return;
  touchPts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (touchPts.size === 1) { scheduleLongPress(e, ctx); return; }
  // fingers past the first belong to the view, never to nodes
  cancelLongPress();
  e.preventDefault();
  e.stopPropagation();
  if (touchPts.size === 2) {
    const other = [...touchPts.keys()].find((id) => id !== e.pointerId);
    abortTouchGesture(other);     // whatever finger 1 was doing, the view takes over
    startPinch(ctx);              // the window under the LAST finger owns the pinch
  } else {
    claimedTouches.add(e.pointerId);   // 3rd+ finger: swallowed
  }
};
viewport.addEventListener('pointerdown', onTouchViewportDown('main'), true);
dockViewport.addEventListener('pointerdown', onTouchViewportDown('dock'), true);

window.addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'touch') return;
  const p = touchPts.get(e.pointerId);
  if (!p) return;
  p.x = e.clientX; p.y = e.clientY;
  if (longPress && e.pointerId === longPress.id &&
      Math.hypot(e.clientX - longPress.x, e.clientY - longPress.y) > LONG_PRESS_SLOP) cancelLongPress();
  if (pinch && (e.pointerId === pinch.a || e.pointerId === pinch.b)) pinchMove();
}, true);

const onTouchEnd = (e) => {
  if (e.pointerType !== 'touch' || abortingTouch) return;
  if (!touchPts.delete(e.pointerId)) return;
  if (longPress && e.pointerId === longPress.id) cancelLongPress();
  if (pinch && (e.pointerId === pinch.a || e.pointerId === pinch.b)) endPinch(e.pointerId);
  // the click that follows this lift belongs to the gesture, not to a node
  if (claimedTouches.delete(e.pointerId)) state.squelchClickUntil = performance.now() + 400;
};
window.addEventListener('pointerup', onTouchEnd, true);
window.addEventListener('pointercancel', onTouchEnd, true);

window.addEventListener('click', (e) => {
  if (performance.now() < state.squelchClickUntil) { e.stopPropagation(); e.preventDefault(); }
}, true);
