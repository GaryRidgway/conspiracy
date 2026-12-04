// ════════════════════════════════════════════════════════
//  ENTRY
//  The one module index.html loads. It decides whether the app may start
//  at all, and only then calls boot(). The import is static on purpose: a
//  dynamic import() can finish after the page's `load` event, and then the
//  first keypress can land before any handler is attached.
// ════════════════════════════════════════════════════════
import { boot } from './boot.js';

// Some privacy modes and policies make merely touching localStorage throw.
// Boot reads it in a dozen unguarded places, so probe once and explain,
// rather than die on the first read and leave a blank page.
let storageOk = true;
try { window.localStorage.getItem('whiteboard:library'); }
catch (e) { storageOk = false; }

if (storageOk) {
  boot();
} else {
  const msg = document.createElement('div');
  msg.id = 'storage-blocked';
  msg.setAttribute('role', 'alert');
  msg.textContent = 'This browser is blocking storage for this site, so the whiteboard ' +
    'can’t open. Allow site data (cookies) for this page, then reload.';
  document.body.replaceChildren(msg);
}
