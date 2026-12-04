// ════════════════════════════════════════════════════════
//  ANNOUNCER — the one polite live region screen readers hear.
// ════════════════════════════════════════════════════════
import '../interaction/keyboard-nav.js';   // evaluation order — see ARCHITECTURE.md → Module layout

// Visually-hidden polite live region: screen readers hear selection changes
// and merge notices; nothing on screen. Debounced so holding Tab reads only
// where you landed, not every stop along the way.
const announcer = document.createElement('div');
announcer.className = 'visually-hidden';
announcer.setAttribute('aria-live', 'polite');
document.body.appendChild(announcer);
let announceTimer = null;
export function announce(msg) {
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => { announcer.textContent = msg; }, 150);
}
