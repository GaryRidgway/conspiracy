// ════════════════════════════════════════════════════════
//  ADD TOOLS — one registry behind every "add a node" entry point: the
//  palette buttons AND the canvas context menu are both generated from it,
//  so a new node kind cannot appear in one and silently miss the other.
// ════════════════════════════════════════════════════════
import '../view/fit.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { pickImageFile } from '../interaction/image-paste.js';
import { createButton } from '../nodes/button.js';
import { createFrameNode } from '../nodes/frame.js';
import { toWorld } from '../view/view.js';
import { createCard } from './color-filter.js';
import { openFrameModal } from './modals.js';

export const ADD_TOOLS = [
  { btn: 'addCard', menu: 'Add card here', at: (w, o) => createCard(w.x - 120, w.y - 24, o) },
  { btn: 'addFrameNode', menu: 'Add frame here', at: (w, o) => createFrameNode(w.x - 320, w.y - 200, o) },
  { btn: 'addFrame', menu: 'Add embed here', at: (w, o) => openFrameModal({ type: 'create', at: w, intoDock: o && o.intoDock }), center: () => openFrameModal({ type: 'create' }) },
  { btn: 'addImage', menu: 'Add image here', at: (w, o) => pickImageFile(w, { intoDock: o && o.intoDock }) },
  { btn: 'addButton', menu: 'Add button here', at: (w, o) => createButton(w.x - 60, w.y - 18, o) },
];
for (const t of ADD_TOOLS) {
  document.getElementById(t.btn).addEventListener('click', () =>
    t.center ? t.center() : t.at(toWorld(innerWidth / 2, innerHeight / 2)));
}
