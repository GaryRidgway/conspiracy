// ════════════════════════════════════════════════════════
//  INLINE RENAME — shared by card titles and iframe titles:
//  double-click to edit, drag otherwise, commit on blur/Enter.
// ════════════════════════════════════════════════════════
import './ports.js';   // evaluation order — see ARCHITECTURE.md → Module layout

export function beginRename(labelEl) {
  labelEl.setAttribute('contenteditable', 'plaintext-only');
  labelEl.focus();
  document.execCommand('selectAll', false);
}
export function makeRenamable(labelEl, { onInput, onCommit, onEnter, viaDblclick = true } = {}) {
  // pin-dock chips opt out: their single click already acts (navigates), so
  // renaming arms only from the context menu
  if (viaDblclick) labelEl.addEventListener('dblclick', (e) => { e.stopPropagation(); beginRename(labelEl); });
  labelEl.addEventListener('input', () => { if (onInput) onInput(labelEl.textContent); });
  labelEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); labelEl.blur(); if (onEnter) onEnter(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); labelEl.blur(); }
  });
  labelEl.addEventListener('blur', () => {
    labelEl.removeAttribute('contenteditable');
    // Removed from the page mid-rename (a merge deleted or pinned the node,
    // and Chrome blurs on removal): don't commit. The record may be gone —
    // writing its title threw and cut the reconcile short — and if it isn't,
    // a commit in the middle of a reconcile is wrong anyway. onInput already
    // saved every keystroke up to here.
    if (!labelEl.isConnected) return;
    if (onCommit) onCommit(labelEl.textContent.trim());
  });
}
