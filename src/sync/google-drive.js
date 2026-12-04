// ════════════════════════════════════════════════════════
//  GOOGLE DRIVE — opt-in per board. Auth is the Google Identity
//  Services token flow (drive.file scope). Nothing is stored on a
//  server; the access token lives only in memory for the session.
//  External Google scripts load lazily on first Connect, so the
//  app (and tests) never touch the network unless the user opts in.
// ════════════════════════════════════════════════════════
import '../core/assets.js';   // evaluation order — see ARCHITECTURE.md → Module layout

export const DRIVE = (() => {
  const cfg = window.WHITEBOARD_CONFIG || {};
  const SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const BOUNDARY = '-=-=-whiteboard' + Math.random().toString(36).slice(2);
  const TOKEN_CACHE = 'whiteboard:drive:tok';
  let tokenClient = null, accessToken = null, tokenExpiry = 0;
  let pendingAuth = null;   // resolver for the in-flight connect(); see connect()
  let inFlight = null;      // …and the promise every concurrent caller shares

  const configured = () => !!cfg.googleClientId;
  const tokenValid = () => !!accessToken && Date.now() < tokenExpiry - 60000;

  // Cache the short-lived access token in sessionStorage so a page reload
  // within its ~1h life reconnects instantly — no popup, no network. (Session,
  // not local, so it's gone when the tab closes.)
  function persistToken() {
    try { sessionStorage.setItem(TOKEN_CACHE, JSON.stringify({ t: accessToken, e: tokenExpiry })); } catch (e) { /* ignore */ }
  }
  function clearToken() {
    accessToken = null; tokenExpiry = 0;
    try { sessionStorage.removeItem(TOKEN_CACHE); } catch (e) { /* ignore */ }
  }
  (function restoreToken() {
    try {
      const o = JSON.parse(sessionStorage.getItem(TOKEN_CACHE) || 'null');
      if (o && o.t) { accessToken = o.t; tokenExpiry = o.e || 0; }
    } catch (e) { /* ignore */ }
  })();

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.async = true; s.defer = true;
      s.onload = resolve;
      s.onerror = () => reject(new Error('Failed to load ' + src));
      document.head.appendChild(s);
    });
  }
  // Cache the load PROMISE, not a done-flag: two callers arriving during the
  // first load (the warmup and a Connect click) both appended the script, and
  // GIS doesn't promise to survive initializing twice. A failure clears it so
  // a later attempt (back online) can retry.
  let gisLoad = null;
  function ensureGis() {
    if (!gisLoad) gisLoad = loadScript('https://accounts.google.com/gsi/client').catch((e) => { gisLoad = null; throw e; });
    return gisLoad;
  }

  // Request (or silently refresh) an access token. `interactive` shows the
  // Google account chooser / consent popup; a refresh can be silent.
  //
  // Concurrent callers SHARE one request, they don't stack. GIS keeps a single
  // outstanding token request and we keep a single resolver for it, so a second
  // connect() landing on top of the first doesn't queue behind it — it evicts
  // it, and the answer settles whoever holds the slot at fire time while the
  // other promise hangs forever. Every caller wants the same one thing, an
  // access token, so there is nothing to gain by asking twice and a hang to
  // lose. (A rider inherits the outstanding request's answer, silent or not:
  // an interactive caller can therefore inherit a silent refusal. It offers
  // its own button again, which is a far better outcome than a hang, and the
  // app no longer starts two on purpose — see the Connect button.)
  async function connect(interactive = true) {
    if (!configured()) throw new Error('Google Drive is not configured (missing client ID in config.js).');
    await ensureGis();
    if (inFlight) return inFlight;
    const p = new Promise((resolve, reject) => {
      // The token client is created ONCE but every connect() needs its own
      // settlement, so the resolver lives in a slot the callbacks read at fire
      // time. Closing over the first call's resolve/reject instead left every
      // LATER connect() pending forever — which is the state a user hit
      // constantly: one failed silent reconnect, then the Connect button hangs
      // disabled for the rest of the page's life.
      pendingAuth = { resolve, reject };
      if (!tokenClient) {
        tokenClient = google.accounts.oauth2.initTokenClient({
          client_id: cfg.googleClientId,
          scope: SCOPE,
          callback: (resp) => {
            const p = pendingAuth; pendingAuth = null;
            if (resp && resp.error) { if (p) p.reject(new Error(resp.error)); return; }
            // Adopt the token BEFORE looking for someone to hand it to. One
            // that arrives with nobody waiting is still a valid token, and
            // dropping it — what the old `if (!p) return` did to any request
            // whose slot had been evicted — is how a sign-in the user actually
            // completed left the app reading as never connected. A late
            // straggler still mustn't downgrade the session, so only a
            // longer-lived token may replace one we already hold.
            const expiry = Date.now() + (resp.expires_in || 3600) * 1000;
            if (p || expiry > tokenExpiry) {
              accessToken = resp.access_token;
              tokenExpiry = expiry;
              persistToken();
            }
            if (p) p.resolve(accessToken);
          },
          error_callback: (err) => {
            const p = pendingAuth; pendingAuth = null;
            if (p) p.reject(new Error((err && err.type) || 'auth failed'));
          },
        });
      }
      tokenClient.requestAccessToken({ prompt: interactive ? '' : 'none' });
    });
    inFlight = p;
    // Free the slot however it settles. The caller holds `p`, so this branch
    // only clears state — it must swallow the rejection or it becomes an
    // unhandled one on top of the caller's own handling.
    const done = () => { if (inFlight === p) inFlight = null; };
    p.then(done, done);
    return p;
  }
  function signOut() {
    if (accessToken && window.google && google.accounts) {
      try { google.accounts.oauth2.revoke(accessToken); } catch (e) { /* ignore */ }
    }
    clearToken();
  }

  // Requests never ask for a token themselves. They run from timers (the sync
  // tick, a long image upload outliving the token's 60 s margin), where an
  // interactive request has no user gesture: the browser blocks the popup and
  // the user saw an auth failure instead of the reconnect state. Fail fast
  // with the same signal a rejected token gives, so callers show "reconnect";
  // only a click (Connect / the reconnect chip) calls connect() itself.
  async function authed() {
    if (tokenValid()) return accessToken;
    const err = new Error('Drive sign-in expired');
    err.authRejected = true;
    throw err;
  }

  // Every Drive request goes through here: it attaches the token, and a 401
  // means Google rejected it (access revoked, password changed, admin policy).
  // isConnected() is clock-based, so without dropping the token the app kept
  // "connected" and failed every sync for up to an hour — and the session
  // cache restored the dead token on reload. Dropped, it reads as an expired
  // session and the gesture-based reconnect takes over. Only 401: Drive also
  // sends 403 for rate limits and permissions, which a new token won't fix.
  async function driveFetch(url, opts = {}) {
    const token = await authed();
    const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + token } });
    if (res.status === 401) {
      clearToken();
      const err = new Error('Drive rejected the sign-in (401)');
      err.authRejected = true;
      throw err;
    }
    return res;
  }

  // Create a new Drive file holding the board JSON; returns { id, name }.
  async function createFile(name, contentObj, parentId) {
    const meta = { name: name + '.whiteboard.json', mimeType: 'application/json' };
    if (parentId) meta.parents = [parentId];
    const body =
      '--' + BOUNDARY + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(meta) + '\r\n' +
      '--' + BOUNDARY + '\r\nContent-Type: application/json\r\n\r\n' +
      JSON.stringify(contentObj) + '\r\n' +
      '--' + BOUNDARY + '--';
    const res = await driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,version', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/related; boundary=' + BOUNDARY },
      body,
    });
    if (!res.ok) throw new Error('Drive create failed (' + res.status + ')');
    return res.json();
  }
  // Rename an existing Drive file (metadata only); returns { id, name, version }.
  async function renameFile(fileId, name) {
    const res = await driveFetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + '?fields=id,name,version', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name + '.whiteboard.json' }),
    });
    if (!res.ok) throw new Error('Drive rename failed (' + res.status + ')');
    return res.json();
  }
  // Overwrite an existing Drive file's contents; returns { id, name, version }.
  async function updateFile(fileId, contentObj) {
    const res = await driveFetch('https://www.googleapis.com/upload/drive/v3/files/' + encodeURIComponent(fileId) + '?uploadType=media&fields=id,name,version', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(contentObj),
    });
    if (!res.ok) throw new Error('Drive save failed (' + res.status + ')');
    return res.json();
  }
  // Cheap metadata read (no content) to detect remote changes; { id, name, version, modifiedTime }.
  async function getMeta(fileId) {
    const res = await driveFetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + '?fields=id,name,version,modifiedTime', {
    });
    if (!res.ok) throw new Error('Drive metadata failed (' + res.status + ')');
    return res.json();
  }
  // Download a Drive file's JSON contents (parsed).
  async function getFile(fileId) {
    const res = await driveFetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + '?alt=media', {
    });
    if (!res.ok) throw new Error('Drive open failed (' + res.status + ')');
    return res.json();
  }

  // ── Folder layout ──────────────────────────────────────────────────────
  // A Drive board is a FOLDER: the board JSON at its top level, image bytes
  // in an `assets` subfolder. `driveFileId` still names the JSON file, which
  // is what keeps every watermark, guarded write and merge path below
  // untouched by any of this.
  const FOLDER_MIME = 'application/vnd.google-apps.folder';
  const API = 'https://www.googleapis.com/drive/v3/files';

  async function createFolder(name, parentId) {
    const meta = { name, mimeType: FOLDER_MIME };
    if (parentId) meta.parents = [parentId];
    const res = await driveFetch(API + '?fields=id,name', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(meta),
    });
    if (!res.ok) throw new Error('Drive folder create failed (' + res.status + ')');
    return res.json();
  }
  // Rename a folder — no extension, unlike renameFile. A board's name is on
  // both the folder and the JSON inside it, so a rename has to do both.
  async function renameFolder(folderId, name) {
    const res = await driveFetch(API + '/' + encodeURIComponent(folderId) + '?fields=id,name', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw new Error('Drive folder rename failed (' + res.status + ')');
    return res.json();
  }
  // A folder's children, id + name only — this is how the asset index is built.
  async function listChildren(folderId) {
    const q = encodeURIComponent("'" + folderId + "' in parents and trashed=false");
    // Follow every page: callers treat this as the COMPLETE listing, and an
    // assets folder past one page made sync re-upload (and never download)
    // whatever the first page missed — duplicates that grew it further.
    const files = [];
    let pageToken = '';
    do {
      const res = await driveFetch(API + '?q=' + q + '&pageSize=1000&fields=nextPageToken,files(id,name)' +
        (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''), {
        });
      if (!res.ok) throw new Error('Drive list failed (' + res.status + ')');
      const body = await res.json();
      files.push(...(body.files || []));
      pageToken = body.nextPageToken || '';
    } while (pageToken);
    return files;
  }
  async function getParents(fileId) {
    const res = await driveFetch(API + '/' + encodeURIComponent(fileId) + '?fields=parents', {
    });
    if (!res.ok) throw new Error('Drive parents failed (' + res.status + ')');
    return (await res.json()).parents || [];
  }
  // Re-parent a file. Runs ONCE per legacy board, to move a flat board file
  // into its new folder: the file ID survives, so every sync watermark does
  // too. Returns { id, version } — the move bumps the version, and a caller
  // that doesn't record it will see a phantom remote change next tick.
  async function moveFile(fileId, addParents, removeParents) {
    const url = API + '/' + encodeURIComponent(fileId) +
      '?addParents=' + encodeURIComponent(addParents) +
      (removeParents ? '&removeParents=' + encodeURIComponent(removeParents) : '') +
      '&fields=id,version';
    const res = await driveFetch(url, { method: 'PATCH' });
    if (!res.ok) throw new Error('Drive move failed (' + res.status + ')');
    return res.json();
  }
  // Upload raw bytes (an image asset). multipart/related, hand-assembled as a
  // Blob so the binary part isn't forced through a string.
  async function uploadBlob(name, blob, parentId) {
    const meta = { name };
    if (parentId) meta.parents = [parentId];
    const body = new Blob([
      '--' + BOUNDARY + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n',
      JSON.stringify(meta) + '\r\n',
      '--' + BOUNDARY + '\r\nContent-Type: ' + (blob.type || 'application/octet-stream') + '\r\n\r\n',
      blob,
      '\r\n--' + BOUNDARY + '--',
    ], { type: 'multipart/related; boundary=' + BOUNDARY });
    const res = await driveFetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name', {
      method: 'POST',
      headers: { 'Content-Type': body.type },
      body,
    });
    if (!res.ok) throw new Error('Drive asset upload failed (' + res.status + ')');
    return res.json();
  }
  async function getBlob(fileId) {
    const res = await driveFetch(API + '/' + encodeURIComponent(fileId) + '?alt=media', {
    });
    if (!res.ok) throw new Error('Drive asset download failed (' + res.status + ')');
    return res.blob();
  }

  // Google Picker — lets the user choose a board file (including ones shared
  // with them; drive.file then grants this app access to just that file).
  // Same promise caching as ensureGis. gapi.load gets onerror/ontimeout too:
  // with only a callback, a failed load never settled and "Open from Drive"
  // waited forever with no message.
  let pickerLoad = null;
  function ensurePicker() {
    if (!pickerLoad) {
      pickerLoad = loadScript('https://apis.google.com/js/api.js')
        .then(() => new Promise((resolve, reject) => gapi.load('picker', {
          callback: resolve,
          onerror: () => reject(new Error('Google Picker failed to load')),
          timeout: 15000,
          ontimeout: () => reject(new Error('Google Picker timed out loading')),
        })))
        .catch((e) => { pickerLoad = null; throw e; });
    }
    return pickerLoad;
  }
  // Resolves to { id, name } of the picked file, or null if cancelled.
  // The Cloud project number, needed so the Picker actually grants this app
  // drive.file access to a file the user picks (esp. one shared TO them, which
  // the app didn't create). It's the numeric prefix of the OAuth client id.
  const APP_ID = (cfg.googleClientId || '').split('-')[0];
  async function pickFile() {
    const token = await authed();
    await ensurePicker();
    return new Promise((resolve) => {
      // Two views so both owned boards AND ones shared with this user appear;
      // picking either grants drive.file access to just that file.
      const mkView = (ownedByMe) => {
        const v = new google.picker.DocsView(google.picker.ViewId.DOCS)
          .setMimeTypes('application/json')
          .setMode(google.picker.DocsViewMode.LIST);
        if (ownedByMe != null) v.setOwnedByMe(ownedByMe);
        return v;
      };
      const builder = new google.picker.PickerBuilder()
        .setOAuthToken(token)
        .setAppId(APP_ID)                 // required for drive.file grants
        .addView(mkView(true))            // My Drive
        .addView(mkView(false))           // Shared with me
        .setTitle('Open a whiteboard from Drive')
        .setCallback((data) => {
          const a = data[google.picker.Response.ACTION];
          if (a === google.picker.Action.PICKED) {
            const doc = data[google.picker.Response.DOCUMENTS][0];
            resolve({ id: doc[google.picker.Document.ID], name: doc[google.picker.Document.NAME] });
          } else if (a === google.picker.Action.CANCEL) {
            resolve(null);
          }
        });
      if (cfg.googleApiKey) builder.setDeveloperKey(cfg.googleApiKey);
      builder.build().setVisible(true);
    });
  }

  // Load the Google script WITHOUT asking for a token. Callers use this to get
  // the network round-trip out of the way before a gesture arrives, so that
  // connect() runs inside the gesture's activation window instead of after a
  // cold script fetch. Never call it before the user has opted in — the app is
  // network-clean until then.
  const warmup = () => ensureGis().catch(() => { /* offline; connect() will report it */ });

  return { configured, isConnected: tokenValid, connect, signOut, warmup,
           createFile, updateFile, renameFile, getFile, getMeta, pickFile,
           createFolder, renameFolder, listChildren, getParents, moveFile,
           uploadBlob, getBlob };
})();

// Test seam, same spirit as __wb_mergeBoards: lets the suite replace Drive I/O
// with an in-page fake and exercise the real reconcile, folder-layout and
// asset-sync paths without OAuth or a network. Never read by the app itself.
window.__wb_drive = DRIVE;
