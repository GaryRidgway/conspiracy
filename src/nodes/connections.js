// ════════════════════════════════════════════════════════
//  CONNECTIONS — bezier arrows, dynamically anchored
// ════════════════════════════════════════════════════════
import './iframe.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { commit } from '../core/commit.js';
import { ensureNodeVisible, orderedNodeIds } from '../interaction/keyboard-nav.js';
import { selectConn } from '../interaction/selection.js';
import { state } from '../state.js';
import { announce } from '../ui/announce.js';
import { dockSvg, dockWorld, inDock, isRegionTab } from '../ui/dock-window.js';
import { nodeKind, nodeTitle } from '../ui/rich-text.js';
import { svg, SVGNS, world } from '../view/view.js';
import { NODE_COLORS } from './card.js';
import { connEls, connsByNode, getNode, newId, nodeEls, nodeGeom } from './registry.js';
import { beginRename, makeRenamable } from './rename.js';

// Point on a rect's border along the line from its center toward (tx, ty).
export function borderPoint(g, tx, ty) {
  const cx = g.x + g.w / 2, cy = g.y + g.h / 2;
  const dx = tx - cx, dy = ty - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const sx = dx !== 0 ? (g.w / 2) / Math.abs(dx) : Infinity;
  const sy = dy !== 0 ? (g.h / 2) / Math.abs(dy) : Infinity;
  const s = Math.min(sx, sy);
  return { x: cx + dx * s, y: cy + dy * s };
}

function pathBetween(fromId, toId) {
  const g1 = nodeGeom(fromId), g2 = nodeGeom(toId);
  if (!g1 || !g2) return null;
  const c1 = { x: g1.x + g1.w / 2, y: g1.y + g1.h / 2 };
  const c2 = { x: g2.x + g2.w / 2, y: g2.y + g2.h / 2 };
  const a = borderPoint(g1, c2.x, c2.y);
  const b = borderPoint(g2, c1.x, c1.y);

  // push control points out along each node's outward normal for a clean curve
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  const k = Math.max(30, Math.min(160, dist * 0.4));
  const n1 = unit(a.x - c1.x, a.y - c1.y);
  const n2 = unit(b.x - c2.x, b.y - c2.y);
  const cp1 = { x: a.x + n1.x * k, y: a.y + n1.y * k };
  const cp2 = { x: b.x + n2.x * k, y: b.y + n2.y * k };
  return { d: `M${a.x},${a.y} C${cp1.x},${cp1.y} ${cp2.x},${cp2.y} ${b.x},${b.y}`, a, b, cp1, cp2 };
}

// The stroke color for an endpoint: its node's color, else the default line
// color. Connections fade between their two endpoints' colors (see below).
const DEFAULT_CONN_HEX =
  getComputedStyle(document.documentElement).getPropertyValue('--text-3').trim() || '#ABB3C5';
function nodeColorHex(id) {
  const n = getNode(id);
  const c = n && n.data.color && NODE_COLORS.find((x) => x.key === n.data.color);
  return c ? c.hex : DEFAULT_CONN_HEX;
}

function hexToHsl(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255,
        g = parseInt(hex.slice(3, 5), 16) / 255,
        b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0; const l = (max + min) / 2;
  const s = d === 0 ? 0 : (l > 0.5 ? d / (2 - max - min) : d / (max + min));
  if (d) {
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return { h, s, l };
}
function hslToHex(h, s, l) {
  h /= 360;
  const f = (n) => {
    const k = (n + h * 12) % 12;
    const a = s * Math.min(l, 1 - l);
    const c = l - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
    return Math.round(c * 255).toString(16).padStart(2, '0');
  };
  return '#' + f(0) + f(8) + f(4);
}
// A punchier version of a color, for selection highlights.
export function saturate(hex) {
  const { h, s, l } = hexToHsl(hex);
  return hslToHex(h, Math.min(1, s * 1.5 + 0.12), Math.max(0, Math.min(1, l * 0.9)));
}

// Stops that rotate through the color wheel from one hex to another, so the
// fade stays saturated (a straight RGB blend grays out through the middle).
// Endpoints are exact; the middle sweeps hue along the shorter arc. If one end
// is (near-)gray its hue is undefined, so we borrow the other's hue and just
// fade saturation — no phantom rainbow toward red.
const CONN_STOPS = 7;
function spectrumStops(fromHex, toHex, n) {
  const A = hexToHsl(fromHex), B = hexToHsl(toHex);
  if (A.s < 0.06 && B.s >= 0.06) A.h = B.h;
  if (B.s < 0.06 && A.s >= 0.06) B.h = A.h;
  let dh = B.h - A.h;
  if (dh > 180) dh -= 360; else if (dh < -180) dh += 360;
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const h = (((A.h + dh * t) % 360) + 360) % 360;
    const s = A.s + (B.s - A.s) * t;
    const l = A.l + (B.l - A.l) * t;
    out.push(`hsl(${h.toFixed(1)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%)`);
  }
  out[0] = fromHex; out[n - 1] = toHex;   // keep endpoints exactly on the node colors
  return out;
}

function unit(x, y) {
  const m = Math.hypot(x, y) || 1;
  return { x: x / m, y: y / m };
}

function indexConn(id, from, to) {
  for (const nid of [from, to]) {
    let s = connsByNode.get(nid);
    if (!s) connsByNode.set(nid, (s = new Set()));
    s.add(id);
  }
}
function unindexConn(id, from, to) {
  for (const nid of [from, to]) {
    const s = connsByNode.get(nid);
    if (s) { s.delete(id); if (!s.size) connsByNode.delete(nid); }
  }
}
// Single teardown for a connection's DOM entry + its index rows — every
// removal path must come through here or the index goes stale.
export function removeConnEntry(id) {
  const entry = connEls.get(id);
  if (!entry) return;
  entry.g.remove(); entry.labelEl.remove();
  connEls.delete(id);
  unindexConn(id, entry.from, entry.to);
}

export function renderConnection(id) {
  const data = state.board.connections[id];
  if (!data) return;
  // drop dangling connections whose endpoints no longer exist
  if (!getNode(data.from) || !getNode(data.to)) {
    delete state.board.connections[id];
    removeConnEntry(id);
    return;
  }

  let entry = connEls.get(id);
  if (!entry) {
    const g = document.createElementNS(SVGNS, 'g');
    g.setAttribute('class', 'conn');
    g.dataset.id = id;

    // Per-connection gradient + arrowhead, kept inside this <g> so g.remove()
    // cleans them up. The line fades from the source color to the target
    // color; the arrowhead takes the target color. Both are referenced by id.
    const grad = document.createElementNS(SVGNS, 'linearGradient');
    grad.setAttribute('id', 'cg-' + id);
    grad.setAttribute('gradientUnits', 'userSpaceOnUse');   // stops track world coords
    const stops = [];
    for (let i = 0; i < CONN_STOPS; i++) {
      const s = document.createElementNS(SVGNS, 'stop');
      s.setAttribute('offset', (i / (CONN_STOPS - 1)).toFixed(4));
      grad.appendChild(s);
      stops.push(s);
    }

    const marker = document.createElementNS(SVGNS, 'marker');
    marker.setAttribute('id', 'ca-' + id);
    marker.setAttribute('viewBox', '0 0 10 10');
    marker.setAttribute('refX', '8.5'); marker.setAttribute('refY', '5');
    marker.setAttribute('markerWidth', '7'); marker.setAttribute('markerHeight', '7');
    marker.setAttribute('orient', 'auto-start-reverse');
    const mpath = document.createElementNS(SVGNS, 'path');
    mpath.setAttribute('d', 'M0,0 L10,5 L0,10 z');
    marker.appendChild(mpath);

    const hit = document.createElementNS(SVGNS, 'path');
    hit.setAttribute('class', 'hit');
    const line = document.createElementNS(SVGNS, 'path');
    line.setAttribute('class', 'line');
    line.setAttribute('marker-end', 'url(#ca-' + id + ')');
    // Fed to CSS `stroke: var(--conn-stroke, …)`, so hover/selected rules
    // (which set `stroke` directly) still override the gradient.
    line.style.setProperty('--conn-stroke', 'url(#cg-' + id + ')');

    g.appendChild(grad); g.appendChild(marker); g.appendChild(hit); g.appendChild(line);
    svg.appendChild(g);
    g.addEventListener('pointerdown', (e) => { e.stopPropagation(); selectConn(id); });

    // Label: an HTML pill in #world (not the SVG) so it pans/zooms with the
    // board and takes contenteditable. Hidden until the connection has text.
    const labelEl = document.createElement('div');
    labelEl.className = 'conn-label hidden';
    labelEl.dataset.connId = id;
    world.appendChild(labelEl);
    labelEl.addEventListener('pointerdown', (e) => { e.stopPropagation(); selectConn(id); });
    makeRenamable(labelEl, {
      onCommit: (v) => {
        const c = state.board.connections[id];
        if (!c) return;
        const prev = c.label || '';
        if (v) c.label = v; else delete c.label;
        drawConnection(id);
        if (v !== prev) commit();
      },
    });
    // Double-click anywhere on the line to add (or edit) its label.
    g.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      selectConn(id);
      beginConnLabelEdit(id);
    });

    entry = { g, line, hit, grad, stops, mpath, labelEl };
    connEls.set(id, entry);
  }
  // (Re)index by CURRENT endpoints — a merge-review flip can rewrite an
  // existing record's from/to in place, and reconcileToBoard re-renders
  // every id, so checking here keeps the index true through that path too.
  if (entry.from !== data.from || entry.to !== data.to) {
    if (entry.from) unindexConn(id, entry.from, entry.to);
    indexConn(id, data.from, data.to);
    entry.from = data.from; entry.to = data.to;
  }
  drawConnection(id);
}

export function beginConnLabelEdit(id) {
  const entry = connEls.get(id);
  if (!entry) return;
  entry.labelEl.classList.remove('hidden');
  beginRename(entry.labelEl);
  drawConnection(id);   // now that it's focused, this places the empty pill at the curve's midpoint
}

export function drawConnection(id) {
  const entry = connEls.get(id);
  const data = state.board.connections[id];
  if (!entry || !data) return;
  // which window does this arrow live in? Both ends in the docked panel →
  // the panel's SVG; both on the canvas → the main SVG; one on each side →
  // hidden (records survive; the arrow returns when the ends reunite)
  // A docked frame is in neither window: hidden on the canvas (it keeps its
  // box, so a path would still compute — to an empty spot) and not a panel
  // node either. Same treatment as spanning: hidden, record kept, back on undock.
  const spanning = inDock(data.from) !== inDock(data.to) ||
    isRegionTab(data.from) || isRegionTab(data.to);
  // An item-tab endpoint needs no clause of its own: it has no geometry, so
  // pathBetween returns null and the arrow collapses the way it does for a
  // pinned or not-yet-hydrated end. The record survives either way.
  const p = spanning ? null : pathBetween(data.from, data.to);
  // an endpoint without DOM (pending hydration, or pinned to the chrome
  // dock) has no geometry — hide the arrow until both ends exist again
  entry.g.style.display = p ? '' : 'none';
  if (!p) { entry.labelEl.classList.add('hidden'); return; }
  const tSvg = inDock(data.from) ? dockSvg : svg;
  if (entry.g.parentNode !== tSvg) {
    tSvg.appendChild(entry.g);
    (inDock(data.from) ? dockWorld : world).appendChild(entry.labelEl);
  }
  entry.line.setAttribute('d', p.d);
  entry.hit.setAttribute('d', p.d);
  // Gradient runs along the curve's endpoints and rotates through the color
  // wheel so the fade stays vivid; stops = each node's color at the ends.
  const from = nodeColorHex(data.from), to = nodeColorHex(data.to);
  entry.grad.setAttribute('x1', p.a.x); entry.grad.setAttribute('y1', p.a.y);
  entry.grad.setAttribute('x2', p.b.x); entry.grad.setAttribute('y2', p.b.y);
  // The stop colors depend only on the endpoint hexes — during a drag those
  // can't change, so skip the 7 stop writes + hue math on every frame. The
  // key derives from the LIVE colors, so a recolor invalidates it by itself.
  if (entry.gradKey !== from + '|' + to) {
    entry.gradKey = from + '|' + to;
    entry.gradColors = spectrumStops(from, to, CONN_STOPS);
    entry.stops.forEach((s, i) => s.setAttribute('stop-color', entry.gradColors[i]));
    entry.mpath.setAttribute('fill', to);
  }
  const colors = entry.gradColors;

  // Label pill sits at the curve's midpoint (cubic bezier at t=0.5) and is
  // tinted with the gradient's middle color so it reads as part of the line.
  const lbl = entry.labelEl;
  const editing = document.activeElement === lbl;
  if (!editing) lbl.textContent = data.label || '';
  lbl.classList.toggle('hidden', !data.label && !editing);
  if (data.label || editing) {
    const mx = (p.a.x + 3 * p.cp1.x + 3 * p.cp2.x + p.b.x) / 8;
    const my = (p.a.y + 3 * p.cp1.y + 3 * p.cp2.y + p.b.y) / 8;
    lbl.style.left = mx + 'px';
    lbl.style.top = my + 'px';
    lbl.style.setProperty('--conn-label-color', colors[(CONN_STOPS - 1) / 2]);
  }
}

export function redrawConnectionsFor(nodeId) {
  const set = connsByNode.get(nodeId);
  if (set) for (const cid of set) drawConnection(cid);
}

export function createConnection(from, to) {
  // skip exact duplicates (same direction)
  for (const c of Object.values(state.board.connections)) {
    if (c.from === from && c.to === to) return;
  }
  const id = newId('cn_');
  state.board.connections[id] = { from, to };
  renderConnection(id);
  commit();
}

export function deleteConnection(id) {
  delete state.board.connections[id];
  removeConnEntry(id);
  if (state.selectedConn === id) state.selectedConn = null;
  commit();
}

// ── Keyboard connect mode — ports are drag-only, so this is the keyboard
//    path to the same createConnection: C aims at the nearest node, Tab or
//    arrows retarget, Enter connects, Escape cancels. A preview arrow and
//    the shared .drop-target outline show where it will land. ──
export let kbConnect = null;   // { fromId, targetId, temp } while aiming
// Same window only: Tab order spans the canvas AND the open panel tab, but an
// arrow between the two is hidden the moment it exists (drawConnection), and
// the preview would mix two windows' coordinates. The port drag's rule (6.5).
function kbConnectTargets(fromId) {
  const side = inDock(fromId);
  return orderedNodeIds().filter((id) => id !== fromId && inDock(id) === side);
}
export function startKbConnect(fromId) {
  // A second C while aiming lands here too; overwriting the state would
  // orphan the first preview arrow and its target outline on the canvas.
  endKbConnect(false);
  const g0 = nodeGeom(fromId);
  if (!g0) { announce('This can’t start a connection while it’s docked'); return; }
  const targets = kbConnectTargets(fromId);
  if (!targets.length) { announce('Nothing to connect to'); return; }
  const temp = document.createElementNS(SVGNS, 'path');
  temp.setAttribute('class', 'conn-temp');
  temp.setAttribute('marker-end', 'url(#arrow)');
  (inDock(fromId) ? dockSvg : svg).appendChild(temp);
  kbConnect = { fromId, targetId: null, temp };
  // start aimed at the nearest node — most connections are local
  let best = targets[0], bd = Infinity;
  for (const t of targets) {
    const g = nodeGeom(t);
    if (!g) continue;
    const d = (g.x + g.w / 2 - g0.x - g0.w / 2) ** 2 + (g.y + g.h / 2 - g0.y - g0.h / 2) ** 2;
    if (d < bd) { bd = d; best = t; }
  }
  setKbConnectTarget(best);
}
function setKbConnectTarget(id) {
  const prev = kbConnect.targetId && nodeEls.get(kbConnect.targetId);
  if (prev) prev.classList.remove('drop-target');
  kbConnect.targetId = id;
  const el = nodeEls.get(id);
  if (el) el.classList.add('drop-target');
  kbConnect.temp.setAttribute('d', pathBetween(kbConnect.fromId, id).d);
  ensureNodeVisible(id);
  announce(`Connect to ${nodeKind(id)} “${nodeTitle(id)}” — Enter confirms, Escape cancels`);
}
export function stepKbConnect(dir) {
  const targets = kbConnectTargets(kbConnect.fromId);
  if (!targets.length) { endKbConnect(false); return; }
  const i = targets.indexOf(kbConnect.targetId);
  setKbConnectTarget(targets[(i + dir + targets.length) % targets.length]);
}
export function endKbConnect(create) {
  if (!kbConnect) return;
  const { fromId, targetId, temp } = kbConnect;
  kbConnect = null;
  temp.remove();
  const el = targetId && nodeEls.get(targetId);
  if (el) el.classList.remove('drop-target');
  if (create && el && nodeEls.has(fromId)) {
    createConnection(fromId, targetId);
    announce('Connected');
  }
}
// any pointer interaction means the user has moved on — drop the aim state
document.addEventListener('pointerdown', () => endKbConnect(false), true);
