// ════════════════════════════════════════════════════════
//  LISTBOX NAV — shared by the three type-ahead popups (the button-link
//  modal, the node picker, the ⌘K jump): arrow keys move a `.sel` highlight
//  between item buttons, but a class alone is silent to a screen reader —
//  role=listbox/option + aria-activedescendant announce the same thing.
// ════════════════════════════════════════════════════════
import './add-tools.js';   // evaluation order — see ARCHITECTURE.md → Module layout

export function makeListNav(listEl, inputEl) {
  listEl.setAttribute('role', 'listbox');
  let seq = 0;
  const items = () => [...listEl.querySelectorAll('.np-item')];
  // i === null means "no highlight" (used only for node-picker's Remove
  // row, which must NOT be auto-selected — see its call site).
  function setSel(i) {
    const els = items();
    els.forEach((el) => { if (!el.id) el.id = listEl.id + '-opt-' + (seq++); el.setAttribute('role', 'option'); });
    if (i == null || !els.length) {
      els.forEach((el) => { el.classList.remove('sel'); el.setAttribute('aria-selected', 'false'); });
      inputEl.removeAttribute('aria-activedescendant');
      return;
    }
    const idx = ((i % els.length) + els.length) % els.length;
    els.forEach((el, n) => {
      const on = n === idx;
      el.classList.toggle('sel', on);
      el.setAttribute('aria-selected', String(on));
    });
    els[idx].scrollIntoView({ block: 'nearest' });
    inputEl.setAttribute('aria-activedescendant', els[idx].id);
  }
  function selIndex() {
    const idx = items().findIndex((el) => el.classList.contains('sel'));
    return idx === -1 ? null : idx;
  }
  // ArrowDown/ArrowUp from "no highlight" land on the first/last item
  // rather than stepping off one that was never there.
  function move(delta) {
    const i = selIndex();
    setSel(i == null ? (delta > 0 ? 0 : -1) : i + delta);
  }
  function selected() {
    const idx = selIndex();
    return idx == null ? null : items()[idx];
  }
  return { setSel, move, selected };
}
