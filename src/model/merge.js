// ════════════════════════════════════════════════════════
//  THREE-WAY MERGE — reconcile a Drive board without clobbering
//  changes the other side made. Given the common ancestor (the
//  last-synced "base"), we know what each side actually edited, so
//  non-overlapping edits both survive; only the SAME field of the
//  SAME node edited on both sides is a true conflict (local wins).
// ════════════════════════════════════════════════════════
import {
  blankBoard, BOARD_COLLECTIONS, BOARD_FIELDS, normalizeBoard, SCHEMA_VERSION,
} from './board.js';
import { recordTitle } from './labels.js';

// Records are MOSTLY primitives, but some fields nest one object deep
// (a button's action: { type, target }), and the three sides come from
// different JSON parses — so equality must be by VALUE, recursively.
// Strict === here would flag every button as "edited on both sides".
export function valueEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => valueEqual(a[k], b[k]));
}
// Merge one record (node/connection) edited on both sides, field by field.
// Returns [mergedRecord, hadFieldConflict].
function mergeRecord(base, local, remote) {
  base = base || {};
  const merged = Object.create(null);   // a "__proto__" field must stay a field (see mergeCollection)
  let conflict = false;
  const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
  for (const k of keys) {
    const bv = base[k], lv = local[k], rv = remote[k];
    const lChanged = !valueEqual(lv, bv), rChanged = !valueEqual(rv, bv);
    let v;
    if (lChanged && rChanged && !valueEqual(lv, rv)) { v = lv; conflict = true; }  // true tie → local wins
    else if (lChanged) v = lv;
    else if (rChanged) v = rv;
    else v = lv !== undefined ? lv : rv;
    // a side deleting a field yields undefined — leave the key out entirely
    // (a present-but-undefined key would break value equality on later merges)
    if (v !== undefined) merged[k] = v;
  }
  return [merged, conflict];
}
// Docked buttons store x/y DERIVED from their root (ARCHITECTURE.md → Docked
// buttons). True when `kept` differs from `base` only in those fields.
const DOCKED_DERIVED = ['x', 'y'];
function onlyDerivedChanged(base, kept) {
  if (!base || !kept || !base.attachedTo || !kept.attachedTo) return false;
  const strip = (r) => { const o = { ...r }; for (const k of DOCKED_DERIVED) delete o[k]; return o; };
  return valueEqual(strip(base), strip(kept));
}
// Merge one keyed collection (cards | iframes | connections).
// Each conflict carries `alt` — the record as it would read with the OTHER
// side winning (undefined = the alternative is the delete) — so the merge
// review panel can flip a record after the fact instead of the losing
// version being discarded here. keptSide names whose edit survived.
function mergeCollection(base, local, remote) {
  // Null prototype: JSON.parse gives a record keyed "__proto__" an own key,
  // but ASSIGNING that key on a plain {} sets the prototype instead — the
  // record vanished from the merge and `out` inherited its fields. Board
  // content is untrusted input (imports, shared boards).
  const out = Object.create(null);
  const conflicts = [];
  const ids = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
  for (const id of ids) {
    const b = base[id], l = local[id], r = remote[id];
    const lChanged = !valueEqual(b, l);   // includes add (b undefined) and delete (l undefined)
    const rChanged = !valueEqual(b, r);
    if (!lChanged && !rChanged) { if (l !== undefined) out[id] = l; continue; }   // untouched
    if (lChanged && !rChanged)  { if (l !== undefined) out[id] = l; continue; }   // only this side (edit/add/delete)
    if (!lChanged && rChanged)  { if (r !== undefined) out[id] = r; continue; }   // only the other side
    // both sides changed this id:
    if (l === undefined && r === undefined) continue;                 // both deleted → gone
    if (l === undefined || r === undefined) {                         // delete vs edit → keep the edit
      // …unless the "edit" is only a docked button's derived x/y, which
      // layoutAttachments rewrites whenever its root moves or grows. That's
      // nobody's edit, and keeping it resurrected the deleted button behind a
      // conflict notice the user never caused.
      if (onlyDerivedChanged(b, l || r)) continue;
      out[id] = l || r;
      conflicts.push({ id, alt: undefined, keptSide: l === undefined ? 'remote' : 'local' });
      continue;
    }
    const [merged, hadConflict] = mergeRecord(b, l, r);
    out[id] = merged;
    // swapping the sides makes mergeRecord resolve every tie the other way
    if (hadConflict) conflicts.push({ id, alt: mergeRecord(b, r, l)[0], keptSide: 'local' });
  }
  return { out, conflicts };
}
// Three-way merge of whole boards. Keeps THIS device's viewport, bumps
// version. Returns { merged, conflicts }.
export function mergeBoards(base, local, remote) {
  base = base || blankBoard();
  const conflictItems = [];
  const merged = {
    // the NEWER side's: labelling newer content with the older schema hides
    // it from every schemaTooNew guard, and an old build then syncs its misreading
    schema: Math.max(Number(local.schema) || 0, Number(remote.schema) || 0) || SCHEMA_VERSION,
    version: Math.max(local.version || 0, remote.version || 0) + 1,
    viewport: local.viewport || remote.viewport || { x: 0, y: 0, zoom: 1 },
  };
  for (const coll of BOARD_COLLECTIONS) {
    const res = mergeCollection(base[coll] || {}, local[coll] || {}, remote[coll] || {});
    merged[coll] = res.out;
    for (const c of res.conflicts) conflictItems.push({ coll, id: c.id, alt: c.alt, keptSide: c.keptSide });
  }
  // Everything ELSE at the top level came from a build that knows something we
  // don't — Pages ships continuously, so "the other device is a version ahead"
  // is the normal case, not the exotic one. Rebuilding the document from the
  // fixed list above would silently delete that work, and the victim is always
  // whoever upgraded FIRST. Carry it through instead, at whole-value
  // granularity (local wins a true tie): we can't merge inside a shape we
  // can't read, and coarse is recoverable where a drop is not. The build that
  // understands the field merges it properly; this path only has to not
  // destroy it. mergeRecord is exactly the field-wise three-way we want, so
  // hand it the unknown keys and nothing else.
  const unknownOf = (b) => {
    const o = Object.create(null);
    for (const k of Object.keys(b || {})) if (!BOARD_FIELDS.has(k)) o[k] = b[k];
    return o;
  };
  Object.assign(merged, mergeRecord(unknownOf(base), unknownOf(local), unknownOf(remote))[0]);
  const normalized = normalizeBoard(merged);
  // label each conflicted item from the merged content, for the notice — the
  // same name the rest of the app uses (most cards have no title, and a notice
  // naming "Untitled card" twice says nothing about which cards they were)
  for (const it of conflictItems) {
    const n = normalized[it.coll][it.id];
    it.label = it.coll === 'connections' ? 'a connection'
      : !n ? (it.coll === 'iframes' ? 'Embed' : 'Untitled card')
      : recordTitle(it.coll === 'iframes' ? 'iframe' : 'card', n);
  }
  return { merged: normalized, conflicts: conflictItems.length, conflictItems };
}
