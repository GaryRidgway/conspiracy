// ════════════════════════════════════════════════════════
//  IMAGE PASTE — a screenshot pasted on the canvas becomes a card holding
//  the image; pasted while editing a card it lands inline at the caret.
//  Images are downscaled, stored in the asset store (see IMAGE ASSETS), and
//  referenced from the card body — so they merge/undo/copy like any other
//  card content without putting megabytes of base64 in the board JSON.
// ════════════════════════════════════════════════════════
import './clipboard.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { ASSETS } from '../core/assets.js';
import { createImageNode, imageBox } from '../nodes/image.js';
import { state } from '../state.js';
import { showStorageNotice } from '../sync/drive-sync.js';
import { hydrateAssets, saveCardBody } from '../ui/rich-text.js';
import { checkStoragePressure } from '../ui/settings.js';
import { visibleRect } from '../view/fit.js';
import { nodesPastedAt, pointerDropWorld } from './clipboard.js';

const MAX_IMG_DIM = 1600;                 // px, longest edge after downscale
const MAX_IMG_BYTES = 1.5 * 1024 * 1024;  // per-image budget after re-encode

const canvasToBlob = (canvas, type, q) => new Promise((res) => canvas.toBlob(res, type, q));

// Build the `<img>` a record stores for an asset: a reference plus its
// intrinsic size, and never a src (hydrateAssets supplies that).
function assetImgEl(rec) {
  const img = document.createElement('img');
  img.setAttribute('data-asset', rec.id);
  if (rec.w) img.setAttribute('width', String(rec.w));
  if (rec.h) img.setAttribute('height', String(rec.h));
  return img;
}

// Downscale, re-encode, hand the bytes to the asset store. Resolves to the
// asset record; rejects if the image is unreadable or the store is full.
async function imageFileToAsset(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('unreadable image'));
      i.src = url;
    });
    let blob = null, w = 0, h = 0;
    // Re-encode small (WebP where the browser can, else PNG); if the result
    // is still huge, halve the dimensions and try again.
    for (let attempt = 0; attempt < 3; attempt++) {
      const scale = Math.min(1, MAX_IMG_DIM / Math.max(img.naturalWidth, img.naturalHeight)) / 2 ** attempt;
      const canvas = document.createElement('canvas');
      canvas.width = w = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = h = Math.max(1, Math.round(img.naturalHeight * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      blob = await canvasToBlob(canvas, 'image/webp', 0.85);
      if (!blob || blob.type !== 'image/webp') blob = await canvasToBlob(canvas, 'image/png');
      if (blob && blob.size <= MAX_IMG_BYTES) break;
    }
    if (!blob) throw new Error('could not encode image');
    return await ASSETS.put(blob, w, h);
  } finally { URL.revokeObjectURL(url); }
}

document.addEventListener('paste', (e) => {
  const item = e.clipboardData && [...e.clipboardData.items].find((i) => i.type.startsWith('image/'));
  if (!item) return;
  const file = item.getAsFile();          // must be grabbed during the event
  if (!file) return;

  const ae = document.activeElement;
  const inCardBody = ae && ae.classList && ae.classList.contains('card-body');
  const editingElsewhere = !inCardBody && ae &&
    (ae.isContentEditable || ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA');
  if (editingElsewhere) return;           // don't hijack titles/modals

  // If this same ⌘V already pasted board nodes, a stale screenshot left on the
  // OS clipboard shouldn't land on top of them (see nodesPastedAt).
  if (!inCardBody && performance.now() - nodesPastedAt < 300) return;

  e.preventDefault();
  // Caret range must be captured before the async re-encode.
  const sel = window.getSelection();
  const range = inCardBody && sel && sel.rangeCount && ae.contains(sel.anchorNode)
    ? sel.getRangeAt(0) : null;
  // Drop point too — read now, because the mouse may move during the encode.
  // Falls back to the viewport centre when the cursor isn't over the board.
  const drop = inCardBody ? null : pointerDropWorld();

  imageFileToAsset(file).then((rec) => {
    if (inCardBody) {
      const cardId = ae.closest('.node').dataset.id;
      if (!state.board.cards[cardId]) return;
      const imgEl = assetImgEl(rec);
      if (range) {
        range.deleteContents();
        range.insertNode(imgEl);
        // Collapse the caret after the image. insertNode leaves the range
        // SPANNING what it inserted, so the next keystroke would replace the
        // picture with a letter — but only touch the selection if the body
        // still has it (the encode is async; the user may have clicked away).
        if (document.activeElement === ae) {
          const after = document.createRange();
          after.setStartAfter(imgEl);
          after.collapse(true);
          const s = window.getSelection();
          s.removeAllRanges();
          s.addRange(after);
        }
      } else ae.appendChild(imgEl);
      hydrateAssets(ae);            // the live element still needs its src
      saveCardBody(cardId, ae);
    } else {
      const box = imageBox(rec);
      const r = visibleRect();
      createImageNode(
        drop ? drop.x : r.x + r.w / 2 - box.w / 2,
        drop ? drop.y : r.y + r.h / 2 - box.h / 2, rec, { intoDock: drop && drop.intoDock });
    }
    // The moment the number moved, and the moment the advice is most useful.
    checkStoragePressure();
  }, imageStoreFailed);
});

// A full asset store must not fail silently: the image is simply gone, and the
// board itself saved fine, so nothing else would ever say so.
function imageStoreFailed(err) {
  console.error('Image could not be stored', err);
  if (String(err && err.message) === 'unreadable image') return;   // not the user's problem
  showStorageNotice('That image could not be stored — this device’s browser storage is full.');
}

// Add images from disk — the palette's Image tool and the canvas menu's "Add
// image here". The drop point is captured before the dialog opens: it's modal,
// and the view may well have moved by the time it resolves.
export function pickImageFile(at, opts) {
  const input = document.getElementById('imageFile');
  input.value = '';                     // re-picking the same file must still fire
  input.onchange = async () => {
    let n = 0;
    for (const file of [...input.files]) {
      const rec = await imageFileToAsset(file).catch((err) => { imageStoreFailed(err); return null; });
      if (!rec) continue;
      const box = imageBox(rec);
      // Centred on the chosen point, like every other "add here"; a multi-file
      // pick cascades instead of stacking every image on one spot.
      createImageNode(at.x - box.w / 2 + n * 28, at.y - box.h / 2 + n * 28, rec, opts);
      n++;
    }
    if (n) checkStoragePressure();
  };
  input.click();
}
