// ════════════════════════════════════════════════════════
//  RECORD LABELS — the human name of a record, from the record alone, so
//  the merge can label records that are not on the live board and the
//  node picker, ⌘K and context menu all say the same thing.
// ════════════════════════════════════════════════════════

import { sanitizeHtml } from './sanitize.js';

export function labelFor(src) {
  try { return new URL(src).hostname.replace(/^www\./, ''); }
  catch { return src || 'frame'; }
}

// A card's label: its title, else a short snippet of its body text.
function cardSnippet(data) {
  if (data.title && data.title.trim()) return data.title.trim();
  const tmp = document.createElement('div');
  tmp.innerHTML = sanitizeHtml(data.body || '');
  const t = (tmp.textContent || '').trim().replace(/\s+/g, ' ');
  if (t) return t.slice(0, 40);
  return tmp.querySelector('img') ? '(image)' : '(untitled)';
}

// The same name from a bare record — the merge labels records that may not
// be on the live board.
export function recordTitle(type, d) {
  if (type === 'card') {
    if (d.kind === 'button') return d.title || 'Button';
    if (d.kind === 'frame') return d.title || 'Frame';
    if (d.kind === 'image') return d.title || '(image)';
    return cardSnippet(d);
  }
  return d.title || labelFor(d.src);
}
// One label per kind, shared by the node picker, ⌘K, and the context menu's
// Delete item — a new kind that forgets one of those reads as a bug.
export const CARD_KIND_LABEL = { button: 'Button', frame: 'Frame', image: 'Image' };
