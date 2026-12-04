// ════════════════════════════════════════════════════════
//  UNTRUSTED CONTENT — card-body HTML and URLs arrive from shared,
//  imported and merged boards, so they are cleaned here before they reach
//  a live element, an <iframe src> or window.open(). See ARCHITECTURE.md
//  → Security boundaries. No app state and no side effects at import;
//  it needs a DOM (DOMParser, document) only when called.
// ════════════════════════════════════════════════════════

// A malformed %-escape ("#node=%E0") makes decodeURIComponent throw; hashes
// and pasted links are user input, so a bad one must read as "no id", not
// abort boot or a half-rendered picker.
export function safeDecode(s) { try { return decodeURIComponent(s); } catch { return null; } }

export function normalizeUrl(input) {
  const s = (input || '').trim();
  if (!s) return null;
  return /^https?:\/\//i.test(s) ? s : 'https://' + s;
}
// Only http(s) may reach an <iframe src> or window.open(). Board content is
// untrusted input — a shared Drive board or imported JSON can carry any
// string — and an iframe with a `javascript:` src executes IN THIS PAGE's
// origin (no sandbox), which would be stored XSS with access to every board
// in localStorage and the Drive token in sessionStorage. `data:` embeds get
// an opaque origin (can't touch us) but can host phishing, so block them too.
// Returns the URL if safe, else '' — callers treat '' as "don't navigate".
export function safeNavUrl(u) {
  // Records come from imports and shared boards unvalidated; a non-string
  // src threw here mid-render and aborted the rest of boot.
  if (typeof u !== 'string') return '';
  return /^https?:\/\//i.test(u.trim()) ? u : '';
}

// ── Linking to nodes ──
// Copy a #node=<id> deep link to the clipboard; opening that link frames
// the node (see focusFromHash). Inline links inside cards are a future,
// WYSIWYG-dependent enhancement; this is the navigation primitive.
// `/app/` and `/app/index.html` serve the same page: one spelling for links
// we write, and either accepted in links we read.
export const pagePath = (p) => p.replace(/\/index\.html$/i, '/');

// A Copy-ID link names a board item, not a web page. Everywhere a URL is
// accepted (card links, button links), "#node=<id>" — bare or inside the
// full deep link — should navigate on THIS board, not open a new tab.
// A bare `#node=` fragment, or a full URL to THIS app (what Copy-ID writes).
// Any other site's URL is a web link even if its fragment happens to say
// node= — read as a deep link, it showed as a deleted item and never opened.
export function deepLinkNodeId(str) {
  const s = String(str || '').trim();
  const m = s.match(/#node=([^\s&]+)/);
  if (!m) return null;
  const base = s.slice(0, m.index);
  if (base) {
    let u;
    try { u = new URL(base, location.href); } catch { return null; }
    if (u.origin !== location.origin || pagePath(u.pathname) !== pagePath(location.pathname)) return null;
  }
  return safeDecode(m[1]);
}

// Tables aren't offered by the toolbar, but pasted ones (GitHub, docs)
// keep their structure rather than collapsing to a run of text.
const ALLOWED_TAGS = new Set(['B', 'I', 'EM', 'STRONG', 'U', 'UL', 'OL', 'LI', 'BR', 'DIV', 'P', 'SPAN', 'A', 'IMG',
  'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TH', 'TD', 'CAPTION']);

// Parse UNTRUSTED markup where nothing in it can act. An element made with
// document.createElement belongs to the live page even while detached: give
// it `<img src=x onerror=…>` via innerHTML and the image starts loading and
// the handler RUNS in our origin — before any sanitizer reads a node. A
// DOMParser document has no browsing context, so nothing loads, fetches or
// executes there. Every parse of stored/imported/merged HTML that hasn't been
// through sanitizeHtml() yet must come through here (sanitizeHtml included).
export function inertHtml(html) {
  return new DOMParser().parseFromString(String(html || ''), 'text/html').body;
}

export function sanitizeHtml(html) {
  const src = inertHtml(html);
  const out = document.createElement('div');
  const copy = (from, to) => {
    from.childNodes.forEach((n) => {
      if (n.nodeType === 3) {
        to.appendChild(document.createTextNode(n.nodeValue));
      } else if (n.nodeType === 1 && ALLOWED_TAGS.has(n.tagName)) {
        // Images: an asset reference, or an embedded data URI. A remote src
        // would leak views (and break offline), so anything else is dropped.
        //
        // The blob: URL that hydrateAssets() puts on a live image is dropped
        // right here on its way back into a record — which is what lets the
        // src whitelist stay data:-only even though rendered images now carry
        // a blob src. Nothing but data: ever earns its way into stored HTML.
        if (n.tagName === 'IMG') {
          const asset = n.getAttribute('data-asset') || '';
          const src = n.getAttribute('src') || '';
          const img = document.createElement('img');
          if (/^a_[a-z0-9]{4,64}$/.test(asset)) img.setAttribute('data-asset', asset);
          else if (/^data:image\//.test(src)) img.setAttribute('src', src);   // legacy inline, or pasted HTML
          else return;
          // Intrinsic size, so an image that hasn't resolved yet (or whose
          // bytes are on another device) holds its box instead of collapsing.
          for (const attr of ['width', 'height']) {
            const v = n.getAttribute(attr);
            if (v && /^\d{1,5}$/.test(v)) img.setAttribute(attr, v);
          }
          to.appendChild(img);
          return;
        }
        const el = document.createElement(n.tagName.toLowerCase());
        // Cell spans are structure, not styling — without them a spanned
        // table re-flows into the wrong columns.
        if (n.tagName === 'TD' || n.tagName === 'TH') {
          for (const attr of ['colspan', 'rowspan']) {
            const v = n.getAttribute(attr);
            if (v && /^\d+$/.test(v)) el.setAttribute(attr, v);
          }
        }
        if (n.tagName === 'A') {
          const href = n.getAttribute('href') || '';
          // A chip is a `#node=` href, full stop — the form insertLink writes.
          // Trusting the class let shared content dress an outside URL as a
          // board chip, and copying data-node let the chip and its href name
          // different items; both now derive from the href.
          const chipId = /^#node=/.test(href) && n.classList.contains('node-link')
            ? deepLinkNodeId(href) : null;
          if (/^#node=/.test(href) || /^https?:\/\//i.test(href)) el.setAttribute('href', href);
          if (chipId) {
            el.className = 'node-link';
            el.setAttribute('data-node', chipId);
            el.setAttribute('contenteditable', 'false');
          } else if (/^https?:\/\//i.test(href)) {
            el.setAttribute('target', '_blank');
            el.setAttribute('rel', 'noopener noreferrer');
          }
        }
        copy(n, el);
        to.appendChild(el);
      } else if (n.nodeType === 1 && !/^(SCRIPT|STYLE)$/.test(n.tagName)) {
        copy(n, to);     // drop the tag, keep its sanitized children
      }
    });
  };
  copy(src, out);
  return out.innerHTML;
}
