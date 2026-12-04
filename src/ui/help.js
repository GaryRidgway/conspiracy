// ════════════════════════════════════════════════════════
//  HELP — the ? button (top right) and its shortcuts panel.
//  Replaces the old always-on hint strip: complete reference on
//  demand instead of a partial one permanently on screen.
// ════════════════════════════════════════════════════════
import './settings.js';   // evaluation order — see ARCHITECTURE.md → Module layout
import { MODALS } from './modals.js';
import { setSettingsOpen } from './settings.js';

const helpBtn = document.getElementById('helpBtn');
const helpPanel = document.getElementById('help-panel');
export function helpOpen() { return !!helpPanel && !helpPanel.classList.contains('hidden'); }
// No rememberModalFocus/restoreModalFocus here: the panel is reference text
// with no focusable content, so focus can never end up inside it.
export function setHelpOpen(open) {
  if (!helpPanel) return;
  if (open) setSettingsOpen(false);   // the two dropdowns share the corner
  helpPanel.classList.toggle('hidden', !open);
  if (helpBtn) helpBtn.setAttribute('aria-expanded', String(open));
}
if (helpBtn) {
  helpBtn.addEventListener('click', (e) => { e.stopPropagation(); setHelpOpen(!helpOpen()); });
  document.addEventListener('click', (e) => {
    if (helpOpen() && !e.target.closest('#help-wrap')) setHelpOpen(false);
  });
  MODALS.push({ el: helpPanel, close: () => setHelpOpen(false) });
}
