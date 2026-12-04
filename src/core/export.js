// ════════════════════════════════════════════════════════
//  EXPORT / IMPORT — a JSON backup of the open board, the same shape
//  as the Drive document plus its viewport, with image bytes inlined
//  as data URIs so the file stands alone.
// ════════════════════════════════════════════════════════
import '../ui/modals.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { isPlainBoardObject, normalizeBoard } from '../model/board.js';
import { inertHtml } from '../model/sanitize.js';
import { state } from '../state.js';
import { reconcileToBoard } from '../view/hydration.js';
import { ASSETS, extractInlineImages } from './assets.js';
import { commit } from './commit.js';

export function boardIsEmpty() {
  return !Object.keys(state.board.cards).length &&
         !Object.keys(state.board.iframes).length &&
         !Object.keys(state.board.connections).length;
}

const blobToDataUri = (blob) => new Promise((res, rej) => {
  const fr = new FileReader();
  fr.onload = () => res(String(fr.result));
  fr.onerror = () => rej(fr.error || new Error('unreadable blob'));
  fr.readAsDataURL(blob);
});

// Inline every asset reference back into a data URI. An export is a PORTABLE
// backup — the file is the whole board, opened on a machine that has no
// IndexedDB store of ours — so it can't ship bare references. This is the one
// place data URIs are still generated, and importBoardFromFile reverses it.
async function inlineAssetsForExport(content) {
  const cache = new Map();
  const inline = async (id) => {
    if (!cache.has(id)) {
      const rec = await ASSETS.get(id);
      cache.set(id, rec && rec.blob ? await blobToDataUri(rec.blob).catch(() => null) : null);
    }
    return cache.get(id);
  };
  for (const card of Object.values(content.cards || {})) {
    if (card.kind === 'image') {
      // The reference stays even when the bytes don't: dropping the node
      // instead would take its position and its connections with it, silently,
      // whereas a dangling reference arrives as a placeholder that says so.
      const uri = card.asset ? await inline(card.asset) : null;
      if (uri) card.assetData = uri;
      continue;
    }
    if (!card.body || !/data-asset=/.test(card.body)) continue;
    const tmp = inertHtml(card.body);   // unsanitized here — must not load or run
    for (const img of tmp.querySelectorAll('img[data-asset]')) {
      const id = img.dataset.asset;
      const uri = await inline(id);
      // No bytes for it here: drop the reference rather than exporting a
      // pointer into a store the importing device doesn't have.
      if (!uri) { img.remove(); continue; }
      img.removeAttribute('data-asset');
      img.removeAttribute('data-asset-loaded');
      img.setAttribute('src', uri);
    }
    card.body = tmp.innerHTML;
  }
  return content;
}

export async function exportBoard() {
  const content = await inlineAssetsForExport(JSON.parse(JSON.stringify(state.board)));
  const blob = new Blob([JSON.stringify(content, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'whiteboard.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// Replace the whole board (matches the 90% milestone: import restores
// every node, connection, and the viewport exactly as saved).
function replaceBoard(data) {
  state.board = normalizeBoard(data);
  reconcileToBoard();
  commit();   // recorded as one undo step, so an import can be undone
}

function importBoardFromFile(file) {
  const reader = new FileReader();
  reader.onload = async () => {
    let data;
    try { data = JSON.parse(reader.result); }
    catch { alert('Import failed: that file is not valid JSON.'); return; }
    if (!isPlainBoardObject(data)) { alert('Import failed: not a whiteboard file.'); return; }
    if (!boardIsEmpty() && !confirm('Replace the current board with the imported file?')) return;
    // An export file carries its images inline; unpack them before the board
    // lands, so the imported board is in the same shape as any other.
    await extractInlineImages(data);
    replaceBoard(data);
  };
  reader.onerror = () => alert('Import failed: could not read the file.');
  reader.readAsText(file);
}

document.getElementById('exportBtn').addEventListener('click', exportBoard);
const importInput = document.getElementById('importFile');
document.getElementById('importBtn').addEventListener('click', () => importInput.click());
importInput.addEventListener('change', () => {
  const file = importInput.files && importInput.files[0];
  if (file) importBoardFromFile(file);
  importInput.value = '';     // let the same file be re-imported later
});
