import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { drag, worldScale, installErrorGuard } from './helpers.js';

const EMBED_URL = 'http://localhost:8123/tests/fixtures/embed.html';

// ── helpers ─────────────────────────────────────────────
// the open board's content now lives under a per-board key
const board = (page) => page.evaluate(() => {
  const cur = localStorage.getItem('whiteboard:current');
  return cur ? localStorage.getItem('whiteboard:board:' + cur) : null;
});

// Wait for the debounced auto-save to flush something into localStorage.
async function expectSaved(page, substr) {
  await expect.poll(() => board(page), { timeout: 3000 }).toContain(substr);
}

const center = (b) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });

// Create an iframe through the themed modal.
async function addFrame(page, url) {
  await page.click('#addFrame');
  await expect(page.locator('#frame-modal')).toBeVisible();
  await page.fill('#frame-url', url);
  await page.click('#frame-add');
  await expect(page.locator('#frame-modal')).toBeHidden();
}

// Screen-space midpoint of a connection path, correct under any pan/zoom.
async function connectionMidpoint(page) {
  return page.locator('#connections .line').evaluate((line) => {
    const p = line.getPointAtLength(line.getTotalLength() / 2);
    const s = p.matrixTransform(line.getScreenCTM());
    return { x: s.x, y: s.y };
  });
}

// Create a card via the tool palette (it appears at the view centre, title
// already in edit mode), then drag it so its centre sits at screen (x, y).
async function makeCardAt(page, x, y, { title, body } = {}) {
  // pin by data-id, never .last(): dock members render after #world in
  // document order, so .last() can grab a panel node, not the new card
  const ids = () => page.evaluate(() => [...document.querySelectorAll('.node.card')].map((e) => e.dataset.id));
  const before = await ids();
  await page.click('#addCard');
  await expect(page.locator('.node.card')).toHaveCount(before.length + 1);
  const id = (await ids()).find((i) => !before.includes(i));
  const node = page.locator(`.node.card[data-id="${id}"]`);
  if (title != null) await page.keyboard.type(title);
  if (body != null) { await page.keyboard.press('Enter'); await page.keyboard.type(body); }
  await page.keyboard.press('Escape');               // leave title edit mode
  // reposition: grab the header (left of the buttons) and move centre → (x, y)
  const bb = await node.boundingBox();
  const hb = await node.locator('.card-header').boundingBox();
  const cx = bb.x + bb.width / 2, cy = bb.y + bb.height / 2;
  const gx = hb.x + 24, gy = hb.y + hb.height / 2;
  await drag(page, { x: gx, y: gy }, { x: gx + (x - cx), y: gy + (y - cy) });
  return node;
}

installErrorGuard(test);

// ════════════════════════════════════════════════════════
test('boots with an empty board and a toolbar', { tag: '@chrome' }, async ({ page }) => {
  for (const id of ['#addCard', '#addFrame', '#fitContent', '#resetView', '#clearBoard']) {
    await expect(page.locator(id)).toBeVisible();
  }
  await expect(page.locator('.node')).toHaveCount(0);
});

test('+ Card creates a card; title/body persist across reload', { tag: '@cards' }, async ({ page }) => {
  await page.click('#addCard');
  await page.keyboard.type('My Title');
  await page.keyboard.press('Enter');
  await page.keyboard.type('My Body');
  await page.keyboard.press('Escape');

  await expect(page.locator('.node.card')).toHaveCount(1);
  await expectSaved(page, 'My Title');

  await page.reload();
  await expect(page.locator('.card-title')).toHaveText('My Title');
  await expect(page.locator('.card-body')).toHaveText('My Body');
});

test('double-click empty canvas creates a card', { tag: '@cards' }, async ({ page }) => {
  await makeCardAt(page, 400, 300, { title: 'DblClick' });
  await expect(page.locator('.node.card')).toHaveCount(1);
  await expectSaved(page, 'DblClick');
});

test('dragging a card moves it and the new position persists', { tag: '@cards' }, async ({ page }) => {
  await makeCardAt(page, 300, 300, { title: 'Movable' });
  const node = page.locator('.node.card');
  const before = await node.boundingBox();

  const header = page.locator('.card-header');
  const hb = await header.boundingBox();
  // grab header to the right of the title, left of the delete button
  await drag(page, { x: hb.x + hb.width * 0.55, y: hb.y + hb.height / 2 },
                   { x: hb.x + hb.width * 0.55 + 160, y: hb.y + hb.height / 2 + 90 });

  const after = await node.boundingBox();
  expect(after.x).toBeGreaterThan(before.x + 100);
  expect(after.y).toBeGreaterThan(before.y + 50);

  const left = await node.evaluate((el) => el.style.left);
  await expectSaved(page, '"title":"Movable"');
  await page.reload();
  await expect(page.locator('.node.card')).toHaveCount(1);
  expect(await page.locator('.node.card').evaluate((el) => el.style.left)).toBe(left);
});

test('rich text: bold formatting is applied and saved as HTML', { tag: '@cards' }, async ({ page }) => {
  const node = await makeCardAt(page, 350, 300, { title: 'Rich' });
  await node.locator('.card-body').click();
  await page.keyboard.type('hello');
  await page.keyboard.press('ControlOrMeta+A');
  await expect(page.locator('#text-toolbar')).toBeVisible();
  await page.click('#text-toolbar [data-cmd="bold"]');
  await expectSaved(page, '<b>hello</b>');
});

// The toolbar has to report the caret's state, not just issue commands —
// otherwise there's no way to tell mid-sentence whether the next character comes
// out bold, or that a click turned bold OFF rather than on.
test('rich text: the toolbar shows which formatting is in force', { tag: '@cards' }, async ({ page }) => {
  const node = await makeCardAt(page, 350, 300, { title: 'State' });
  const bold = page.locator('#text-toolbar [data-cmd="bold"]');
  const italic = page.locator('#text-toolbar [data-cmd="italic"]');
  await node.locator('.card-body').click();
  await expect(page.locator('#text-toolbar')).toBeVisible();
  await expect(bold).toHaveAttribute('aria-pressed', 'false');

  await bold.click();
  await expect(bold).toHaveAttribute('aria-pressed', 'true');   // typing now would be bold
  await expect(bold).toHaveClass(/active/);
  await expect(italic).toHaveAttribute('aria-pressed', 'false'); // and only bold
  await page.keyboard.type('loud');
  await expect(bold).toHaveAttribute('aria-pressed', 'true');    // still on, mid-word

  await bold.click();                                            // a second press is OFF
  await expect(bold).toHaveAttribute('aria-pressed', 'false');
  await expect(bold).not.toHaveClass(/active/);

  // walking the caret back into the bold run lights it up again
  await page.keyboard.type(' quiet');
  await expect(bold).toHaveAttribute('aria-pressed', 'false');
  for (let i = 0; i < 8; i++) await page.keyboard.press('ArrowLeft');
  await expect(bold).toHaveAttribute('aria-pressed', 'true');
});

test('rich text: bulleted and numbered lists', { tag: '@cards' }, async ({ page }) => {
  const node = await makeCardAt(page, 350, 300, { title: 'Lists' });
  await node.locator('.card-body').click();
  await page.keyboard.type('item');
  await page.keyboard.press('ControlOrMeta+A');
  await page.click('#text-toolbar [data-cmd="insertOrderedList"]');
  await expectSaved(page, '<ol>');

  await node.locator('.card-body').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.click('#text-toolbar [data-cmd="insertUnorderedList"]');
  await expectSaved(page, '<ul>');
});

test('rich text: insert a node link and ⌘/Ctrl-click to jump', { tag: '@nav' }, async ({ page }) => {
  await makeCardAt(page, 250, 280, { title: 'Source' });
  const target = await makeCardAt(page, 700, 600, { title: 'Target' });
  const targetId = await target.getAttribute('data-id');

  const source = page.locator('.node.card', { hasText: 'Source' }).first();
  await source.locator('.card-body').click();
  await page.keyboard.type('go ');
  await page.click('#tt-link');
  await expect(page.locator('#node-picker')).toBeVisible();
  await page.fill('#np-filter', 'Target');
  await page.click('.np-item');

  const link = source.locator('.card-body a.node-link');
  await expect(link).toHaveCount(1);
  await expect(link).toHaveAttribute('data-node', targetId);

  await link.click({ modifiers: ['ControlOrMeta'] });
  await expect(page.locator(`.node.card[data-id="${targetId}"]`)).toHaveClass(/selected/);
});

test('node picker lists cards and matches by ID', { tag: '@nav' }, async ({ page }) => {
  await makeCardAt(page, 250, 280, { title: 'Src' });
  const target = await makeCardAt(page, 700, 560, { title: 'Tgt' });
  const targetId = await target.getAttribute('data-id');

  const source = page.locator('.node.card', { hasText: 'Src' }).first();
  await source.locator('.card-body').click();
  await page.click('#tt-link');
  await expect(page.locator('#node-picker')).toBeVisible();
  await expect(page.locator('.np-item .np-type').first()).toHaveText('Card');

  await page.fill('#np-filter', targetId);          // filter by raw ID
  await expect(page.locator('.np-item')).toHaveCount(1);
  await page.click('.np-item');
  await expect(source.locator('.card-body a.node-link')).toHaveAttribute('data-node', targetId);
});

test('rich text: clicking the link icon on an existing link re-targets it', { tag: '@nav' }, async ({ page }) => {
  await makeCardAt(page, 250, 280, { title: 'Src' });
  await makeCardAt(page, 700, 300, { title: 'First' });
  await makeCardAt(page, 700, 600, { title: 'Second' });
  const id1 = await page.locator('.node.card', { hasText: 'First' }).getAttribute('data-id');
  const id2 = await page.locator('.node.card', { hasText: 'Second' }).getAttribute('data-id');

  const source = page.locator('.node.card', { hasText: 'Src' }).first();
  await source.locator('.card-body').click();
  await page.click('#tt-link');
  await page.fill('#np-filter', 'First');
  await page.click('.np-item');

  const link = source.locator('.card-body a.node-link');
  await expect(link).toHaveAttribute('data-node', id1);
  await expect(link).toHaveText('First');

  // put the selection on the link, then edit it via the link icon
  await link.evaluate((a) => {
    const body = a.closest('.card-body');
    body.focus();
    const r = document.createRange();
    r.selectNode(a);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(r);
  });
  await page.click('#tt-link');
  await expect(page.locator('#node-picker')).toBeVisible();
  await expect(page.locator('#np-filter')).toHaveAttribute('placeholder', /Change link target/);
  await page.fill('#np-filter', 'Second');
  await page.click('.np-item:not(.np-remove)');   // the Remove row sits on top while editing

  await expect(link).toHaveAttribute('data-node', id2);
  await expect(link).toHaveText('Second');   // auto label updated to the new target
  await expect(source.locator('.card-body a.node-link')).toHaveCount(1);   // re-targeted, not duplicated
});

test('plain-clicking a card link follows it when not editing', { tag: '@nav' }, async ({ page }) => {
  await makeCardAt(page, 250, 280, { title: 'Src' });
  const target = await makeCardAt(page, 800, 600, { title: 'Tgt' });
  const targetId = await target.getAttribute('data-id');

  const source = page.locator('.node.card', { hasText: 'Src' }).first();
  await source.locator('.card-body').click();
  await page.click('#tt-link');
  await page.fill('#np-filter', 'Tgt');
  await page.click('.np-item');
  await page.keyboard.press('Escape');   // stop editing the card

  await source.locator('.card-body a.node-link').click();   // plain click
  await expect(page.locator(`.node.card[data-id="${targetId}"]`)).toHaveClass(/selected/);
});

// Web links must never actually open a tab here: the suite stays network-clean.
const stubWindowOpen = (page) => page.evaluate(() => {
  window.__opened = [];
  window.open = (u) => { window.__opened.push(u); return null; };
});
const putCaretIn = (link) => link.evaluate((a) => {
  a.closest('.card-body').focus();
  const r = document.createRange();
  r.setStart(a.firstChild, 1);
  r.collapse(true);
  const s = window.getSelection();
  s.removeAllRanges();
  s.addRange(r);
});

test('the link button inserts a web link from a pasted URL, and clicking it opens a tab', { tag: '@nav' }, async ({ page }) => {
  const card = await makeCardAt(page, 300, 300, { title: 'Src' });
  const body = card.locator('.card-body');
  await body.click();
  await page.keyboard.type('see ');
  await page.click('#tt-link');
  await page.fill('#np-filter', 'example.com/page');    // no scheme: normalized to https
  await expect(page.locator('#node-picker .np-url .np-label')).toHaveText('https://example.com/page');
  await page.keyboard.press('Enter');                   // the only hit is auto-highlighted

  const link = body.locator('a[href="https://example.com/page"]');
  await expect(link).toHaveText('https://example.com/page');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).not.toHaveClass(/node-link/);
  await expectSaved(page, 'href=\\"https://example.com/page\\"');

  await stubWindowOpen(page);
  await page.keyboard.press('Escape');                  // stop editing; a plain click now follows
  await link.click();
  expect(await page.evaluate(() => window.__opened)).toEqual(['https://example.com/page']);
});

test('a web link wraps the selected text, and a bare domain yields to board hits', { tag: '@nav' }, async ({ page }) => {
  await makeCardAt(page, 700, 300, { title: 'v1.2 notes' });
  const card = await makeCardAt(page, 300, 300, { title: 'Src' });
  const body = card.locator('.card-body');
  await body.click();
  await page.keyboard.type('the docs');
  await page.keyboard.down('Shift');
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowLeft');
  await page.keyboard.up('Shift');

  await page.click('#tt-link');
  await page.fill('#np-filter', 'v1.2');                // URL-shaped, but also a card's title
  await expect(page.locator('#node-picker .np-item').first()).not.toHaveClass(/np-url/);
  await expect(page.locator('#node-picker .np-item').last()).toHaveClass(/np-url/);
  await page.fill('#np-filter', 'https://docs.example.com');   // explicit scheme goes on top
  await expect(page.locator('#node-picker .np-item').first()).toHaveClass(/np-url/);
  await page.keyboard.press('Enter');

  const link = body.locator('a[href="https://docs.example.com"]');
  await expect(link).toHaveText('docs');
  await expect(body).toContainText('the docs');
});

test('the link button edits a web link: re-target, turn into a node link, or remove', { tag: '@nav' }, async ({ page }) => {
  const target = await makeCardAt(page, 700, 300, { title: 'Tgt' });
  const targetId = await target.getAttribute('data-id');
  const card = await makeCardAt(page, 300, 300, { title: 'Src' });
  const body = card.locator('.card-body');
  await body.click();
  await page.click('#tt-link');
  await page.fill('#np-filter', 'https://old.example.com');
  await page.keyboard.press('Enter');
  const web = body.locator('a[href^="http"]');
  await expect(web).toHaveText('https://old.example.com');

  // caret inside the link → the picker edits it, starting from its URL
  await putCaretIn(web);
  await page.click('#tt-link');
  await expect(page.locator('#np-filter')).toHaveValue('https://old.example.com');
  await expect(page.locator('#np-filter')).toHaveAttribute('placeholder', /Change link target/);
  await page.fill('#np-filter', 'https://new.example.com');
  await page.keyboard.press('Enter');
  await expect(web).toHaveCount(1);
  await expect(web).toHaveAttribute('href', 'https://new.example.com');
  await expect(web).toHaveText('https://new.example.com');   // auto label follows

  // re-target to a board item: becomes a chip
  await putCaretIn(web);
  await page.click('#tt-link');
  await page.fill('#np-filter', 'Tgt');
  await page.click(`#node-picker .np-item[data-id="${targetId}"]`);
  await expect(body.locator('a[href^="http"]')).toHaveCount(0);
  await expect(body.locator('a.node-link')).toHaveAttribute('data-node', targetId);

  // and a hand-labelled web link unwraps to its text on Remove
  await body.evaluate((b) => { b.innerHTML = 'read <a href="https://x.example.com">this</a>'; });
  await putCaretIn(body.locator('a[href^="http"]'));
  await page.click('#tt-link');
  await page.click('#node-picker .np-remove');
  await expect(body.locator('a')).toHaveCount(0);
  await expect(body).toHaveText('read this');
});

// Put the selection on `.card-body` of `card` via fn(body, sel-setter) in the page.
const selectIn = (body, fn) => body.evaluate((b, src) => {
  b.focus();
  const set = (sc, so, ec, eo) => {
    const r = document.createRange();
    r.setStart(sc, so); r.setEnd(ec, eo);
    const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
  };
  new Function('b', 'set', src)(b, set);
}, fn);

test('the link button finds a web link beside the caret, but not one a selection runs past', { tag: '@nav' }, async ({ page }) => {
  const card = await makeCardAt(page, 300, 300, { title: 'Src' });
  const body = card.locator('.card-body');
  await body.click();
  await body.evaluate((b) => { b.innerHTML = 'see <a href="https://a.example">alpha</a> beta'; });
  const remove = page.locator('#node-picker .np-remove');

  // caret right after the link (element container): edits it
  await selectIn(body, 'set(b, 2, b, 2)');
  await page.click('#tt-link');
  await expect(remove).toHaveCount(1);
  await expect(page.locator('#np-filter')).toHaveValue('https://a.example');
  await page.keyboard.press('Escape');

  // the whole link selected from its parent: edits it
  await selectIn(body, 'set(b, 1, b, 2)');
  await page.click('#tt-link');
  await expect(remove).toHaveCount(1);
  await page.keyboard.press('Escape');

  // a drag from inside the link on past it: links the wider text instead
  await selectIn(body, 'const a = b.querySelector("a"); set(a.firstChild, 2, b.lastChild, 5)');
  await page.click('#tt-link');
  await expect(remove).toHaveCount(0);
  await expect(page.locator('#np-filter')).toHaveValue('');
  await page.fill('#np-filter', 'https://b.example');
  await page.keyboard.press('Enter');
  await expect(body.locator('a[href="https://b.example"]')).toHaveText('pha beta');
  await expect(body.locator('a[href="https://a.example"]')).toHaveText('al');
});

test('turning a hand-labelled web link into a node link keeps its formatting', { tag: '@nav' }, async ({ page }) => {
  const target = await makeCardAt(page, 700, 300, { title: 'Tgt' });
  const targetId = await target.getAttribute('data-id');
  const card = await makeCardAt(page, 300, 300, { title: 'Src' });
  const body = card.locator('.card-body');
  await body.click();
  await body.evaluate((b) => { b.innerHTML = 'x <a href="https://x.example"><b>Important</b> doc</a>'; });
  await putCaretIn(body.locator('a[href] b'));
  await page.click('#tt-link');
  await page.fill('#np-filter', 'Tgt');
  await page.click(`#node-picker .np-item[data-id="${targetId}"]`);
  const chip = body.locator('a.node-link');
  await expect(chip).toHaveAttribute('data-node', targetId);
  await expect(chip).toHaveText('Important doc');
  await expect(chip.locator('b')).toHaveText('Important');
  await expectSaved(page, '<b>Important</b> doc</a>');
});

test('the link picker hints at IDs and survives a malformed #node= escape', { tag: '@nav' }, async ({ page }) => {
  const card = await makeCardAt(page, 300, 300, { title: 'Src' });
  await card.locator('.card-body').click();
  await page.click('#tt-link');
  await expect(page.locator('#np-filter')).toHaveAttribute('placeholder', /paste an ID or URL/);
  // a bad %-escape used to throw mid-render (the error guard fails the test)
  await page.fill('#np-filter', 'example.com/#node=%E0');
  await expect(page.locator('#node-picker .np-url .np-label')).toHaveText('https://example.com/#node=%E0');
  await page.fill('#np-filter', '#node=%');
  await expect(page.locator('#node-picker .np-empty')).toBeVisible();
});

test('card links show a hand exactly when a click would follow them', { tag: ['@nav', '@chrome'] }, async ({ page }) => {
  const targetId = await (await makeCardAt(page, 700, 300, { title: 'Tgt' })).getAttribute('data-id');
  const card = await makeCardAt(page, 300, 300, { title: 'Src' });
  const body = card.locator('.card-body');
  await body.evaluate((b, t) => {
    b.innerHTML = `x <a href="https://a.example">web</a> <a class="node-link" href="#node=${t}" data-node="${t}" contenteditable="false">chip</a>`;
  }, targetId);
  const cursors = () => body.locator('a').evaluateAll((as) => as.map((a) => getComputedStyle(a).cursor));

  await page.keyboard.press('Escape');
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  await expect.poll(cursors).toEqual(['pointer', 'pointer']);       // not editing: plain click follows

  await body.focus();                                               // start editing the card
  await expect(body).toBeFocused();
  await expect.poll(cursors).toEqual(['text', 'text']);             // editing: plain click places the caret
  await page.keyboard.down('ControlOrMeta');
  await expect.poll(cursors).toEqual(['pointer', 'pointer']);       // …and ⌘/Ctrl-click follows
  await page.keyboard.up('ControlOrMeta');
  await expect.poll(cursors).toEqual(['text', 'text']);
});

// A picker opened from one card must never save into another: clicking into
// card B with A's picker open used to land the link in A's DOM while writing
// B's body over A's record.
// A press on the link button records where the link goes, and only its click
// cleared the "already recorded" flag — so a press released elsewhere left it
// set, and a later keyboard press reused that old spot instead of the caret.
test('a link button press that never clicks doesn’t pin a later link’s spot', { tag: '@nav' }, async ({ page }) => {
  await page.evaluate(() => localStorage.setItem('whiteboard', JSON.stringify({ schema: 1, version: 1,
    viewport: { x: 0, y: 0, zoom: 1 }, cards: { a: { x: 200, y: 200, title: 'A', body: 'one two' },
      b: { x: 600, y: 200, title: 'Bee', body: '' } }, connections: {}, iframes: {} })));
  await page.reload();
  const body = page.locator('.node[data-id="a"] .card-body');
  await body.click();
  const caretAt = (end) => page.evaluate((end) => {
    const t = document.querySelector('.node[data-id="a"] .card-body').firstChild;
    const r = document.createRange(); r.setStart(t, end ? t.length : 3); r.collapse(true);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  }, end);
  await caretAt(false);                     // after "one"
  const box = await page.locator('#tt-link').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x - 200, box.y + 200);
  await page.mouse.up();                    // released off the button: no click
  await caretAt(true);                      // caret now after "two"
  await page.evaluate(() => document.getElementById('tt-link').focus());
  await page.keyboard.press('Enter');
  await page.locator('#node-picker .np-item', { hasText: 'Bee' }).click();
  await expect(body.locator('a.node-link')).toHaveCount(1);
  expect(await body.evaluate((el) => el.textContent.trim())).toMatch(/^one two\s*Bee$/);
});

test('the link picker never writes one card’s text into another', { tag: '@nav' }, async ({ page }) => {
  const tgtId = await (await makeCardAt(page, 700, 520, { title: 'Tgt' })).getAttribute('data-id');
  const a = await makeCardAt(page, 300, 300, { title: 'A', body: 'alpha' });
  const b = await makeCardAt(page, 700, 300, { title: 'B', body: 'beta words' });
  const aId = await a.getAttribute('data-id'), bId = await b.getAttribute('data-id');
  const stored = () => board(page).then((raw) => { const c = JSON.parse(raw).cards; return [c[aId].body, c[bId].body]; });

  // open A's picker, then click into B: the picker closes, nothing is written
  await a.locator('.card-body').click();
  await page.click('#tt-link');
  await expect(page.locator('#node-picker')).toBeVisible();
  await b.locator('.card-body').click();
  await expect(page.locator('#node-picker')).toBeHidden();
  await expect(page.locator('#saveState')).toHaveText('saved');
  let [aBody, bBody] = await stored();
  expect(aBody).toContain('alpha');
  expect(bBody).toContain('beta words');

  // keyboard activation (no mousedown) in B must not reuse A's old range
  await b.locator('.card-body').click();
  await page.keyboard.press('End');
  await page.locator('#tt-link').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#node-picker')).toBeVisible();
  await page.fill('#np-filter', 'Tgt');
  await page.click(`#node-picker .np-item[data-id="${tgtId}"]`);
  await expect(b.locator('a.node-link')).toHaveAttribute('data-node', tgtId);
  await expect(a.locator('a')).toHaveCount(0);
  await expect(page.locator('#saveState')).toHaveText('saved');
  [aBody, bBody] = await stored();
  expect(aBody).toContain('alpha');
  expect(aBody).not.toContain('beta');
  expect(bBody).toContain('beta words');
  expect(bBody).toContain(`data-node="${tgtId}"`);
});

// Link Src's body to Tgt through the picker; returns both ids.
async function linkedPair(page) {
  const target = await makeCardAt(page, 700, 300, { title: 'Tgt' });
  const targetId = await target.getAttribute('data-id');
  const card = await makeCardAt(page, 300, 300, { title: 'Src' });
  const body = card.locator('.card-body');
  await body.click();
  await page.keyboard.type('see ');
  await page.click('#tt-link');
  await page.fill('#np-filter', 'Tgt');
  await page.click(`#node-picker .np-item[data-id="${targetId}"]`);
  await expect(body.locator('a.node-link')).toHaveAttribute('data-node', targetId);
  await page.keyboard.press('Escape');
  await expect(page.locator('#saveState')).toHaveText('saved');
  return { target, targetId, card, body };
}

test('deleting a linked item asks first; Delete and unlink keeps the text, and one undo restores both', { tag: ['@nav', '@undo'] }, async ({ page }) => {
  const { target, targetId, body } = await linkedPair(page);
  await target.locator('.card-delete').click();
  const modal = page.locator('#unlink-modal');
  await expect(modal).toBeVisible();
  await expect(page.locator('#unlink-title')).toHaveText('Delete “Tgt”?');
  await expect(page.locator('#unlink-note')).toHaveText('It is linked from 1 card. Unlinking keeps the linked text.');
  await expect(page.locator('#unlink-confirm')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(modal).toBeHidden();
  await expect(page.locator(`.node.card[data-id="${targetId}"]`)).toHaveCount(0);
  await expect(body.locator('a')).toHaveCount(0);
  await expect(body).toContainText('see Tgt');

  await page.click('#undoBtn');                                  // ONE step brings back both
  await expect(page.locator(`.node.card[data-id="${targetId}"]`)).toHaveCount(1);
  await expect(body.locator('a.node-link')).toHaveAttribute('data-node', targetId);
});

test('Cancel or Escape keeps a linked item; Cut never asks', { tag: '@nav' }, async ({ page }) => {
  const { target, targetId } = await linkedPair(page);
  await target.locator('.card-delete').click();
  await page.click('#unlink-cancel');
  await expect(page.locator('#unlink-modal')).toBeHidden();
  await target.locator('.card-delete').click();
  await page.keyboard.press('Escape');
  await expect(page.locator('#unlink-modal')).toBeHidden();
  await expect(page.locator(`.node.card[data-id="${targetId}"]`)).toHaveCount(1);

  await target.locator('.card-header').click({ position: { x: 20, y: 10 } });
  await page.keyboard.press('ControlOrMeta+x');
  await expect(page.locator(`.node.card[data-id="${targetId}"]`)).toHaveCount(0);
  await expect(page.locator('#unlink-modal')).toBeHidden();
});

test('a kept link to a deleted item shows as broken, explains itself, and heals on undo', { tag: ['@nav', '@undo'] }, async ({ page }) => {
  const { target, targetId, body } = await linkedPair(page);
  await target.locator('.card-delete').click();
  await page.click('#unlink-keep');
  const chip = body.locator('a.node-link');
  await expect(chip).toHaveClass(/link-broken/);
  await expect(chip).toHaveAttribute('title', 'Linked item was deleted');
  expect(await chip.evaluate((a) => getComputedStyle(a).cursor)).toBe('default');
  expect(await chip.evaluate((a) => getComputedStyle(a, '::after').content)).toContain('⚠');
  await expect(page.locator('#saveState')).toHaveText('saved');
  expect(await board(page)).not.toContain('link-broken');     // view state, never stored

  await chip.click();                                            // not editing: a plain click
  const notice = page.locator('#link-notice');
  await expect(notice).toBeVisible();
  await expect(notice.locator('.notice-text')).toHaveText('The item this links to was just deleted.');
  await notice.locator('.notice-show').click();                  // Undo
  await expect(page.locator(`.node.card[data-id="${targetId}"]`)).toHaveCount(1);
  await expect(notice).toBeHidden();
  await expect(chip).not.toHaveClass(/link-broken/);
  await expect(chip).not.toHaveAttribute('title', /.+/);
});

test('the broken-link notice offers Undo only when the next undo restores the item', { tag: '@nav' }, async ({ page }) => {
  const { target, body } = await linkedPair(page);
  await target.locator('.card-delete').click();
  await page.click('#unlink-keep');
  await makeCardAt(page, 500, 600, { title: 'Later' });          // a later edit now sits on top of the stack
  await page.keyboard.press('Escape');
  await body.locator('a.node-link').click();
  await expect(page.locator('#link-notice .notice-text')).toHaveText('The item this links to was deleted.');
  await expect(page.locator('#link-notice .notice-show')).toBeHidden();
});

// Undo is decided when the notice opens, but the button lives for 6 s: an edit
// made in that window must not be what the click reverts.
test('the broken-link notice Undo does nothing stale after a later edit', { tag: ['@nav', '@undo'] }, async ({ page }) => {
  const { target, targetId, body } = await linkedPair(page);
  await target.locator('.card-delete').click();
  await page.click('#unlink-keep');
  await body.locator('a.node-link').click();
  const notice = page.locator('#link-notice');
  await expect(notice.locator('.notice-show')).toBeVisible();     // Undo offered…
  const later = await makeCardAt(page, 500, 600, { title: 'Later' }); // …then an edit lands
  await page.keyboard.press('Escape');
  await expect(page.locator('#saveState')).toHaveText('saved');
  const before = await board(page);
  await notice.locator('.notice-show').click();
  await expect(notice).toBeHidden();
  await expect(later).toHaveCount(1);
  await expect(page.locator('#saveState')).toHaveText('saved');
  expect(await board(page)).toBe(before);                           // the edit survives
  await expect(page.locator(`.node.card[data-id="${targetId}"]`)).toHaveCount(0);
});

test('a multi-delete asks once, ignores links inside the selection, and clears a button that targets an item', { tag: ['@nav', '@buttons'] }, async ({ page }) => {
  const { target, targetId, card, body } = await linkedPair(page);
  await page.click('#addButton');
  await page.fill('#bl-input', 'Tgt');
  await page.locator('#bl-list .np-item', { hasText: 'Tgt' }).click();
  const btn = page.locator('.btn-node');
  await expect(btn).toHaveAttribute('title', 'Go to: Tgt');
  await page.keyboard.press('Escape');

  // Src + Tgt together: Src's link is inside the selection, so only the button counts
  await target.locator('.card-header').click({ position: { x: 20, y: 10 } });
  await card.locator('.card-header').click({ position: { x: 20, y: 10 }, modifiers: ['Shift'] });
  await page.keyboard.press('Delete');
  await expect(page.locator('#unlink-title')).toHaveText('Delete 2 items?');
  await expect(page.locator('#unlink-note')).toHaveText('They are linked from 1 button. Unlinking clears the button’s target.');
  await page.click('#unlink-confirm');
  await expect(page.locator('.node.card')).toHaveCount(0);
  await expect(btn).toHaveAttribute('title', 'Click to set this button’s link');

  await page.click('#undoBtn');
  await expect(page.locator(`.node.card[data-id="${targetId}"]`)).toHaveCount(1);
  await expect(body.locator('a.node-link')).toHaveAttribute('data-node', targetId);
  await expect(btn).toHaveAttribute('title', 'Go to: Tgt');
});

// Board content is untrusted (imports, shared Drive boards, merges). Parsing a
// card body must never load its images or run its handlers — not while
// sanitizing for render, not in the inline-image migration, not in export.
test('a hostile card body never runs script or fetches anything', { tag: ['@cards', '@boards'] }, async ({ page }) => {
  const offsite = [];
  await page.route((url) => !/^(localhost|127\.0\.0\.1)$/.test(url.hostname) && url.protocol !== 'data:', (route) => {
    offsite.push(route.request().url());
    return route.abort();
  });
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const evil = 'onerror="window.__pwned=(window.__pwned||0)+1"';
  const body = `<b>ok</b> <img src="https://tracker.invalid/p.gif" ${evil}> <img src="nope" ${evil}>` +
    ` <img src="${png}"> <img data-asset="a_missing01" ${evil}>`;
  await page.evaluate((b) => {
    const cur = localStorage.getItem('whiteboard:current');
    const k = 'whiteboard:board:' + cur;
    const d = JSON.parse(localStorage.getItem(k));
    d.cards.c_hostile = { x: 200, y: 200, title: 'Hostile', body: b };
    localStorage.setItem(k, JSON.stringify(d));
  }, body);
  await page.reload();
  const card = page.locator('.node.card[data-id="c_hostile"]');
  await expect(card.locator('.card-body b')).toHaveText('ok');
  // the boot migration hoists the inline PNG — so extractInlineImages parsed it too
  await expect.poll(() => board(page)).not.toContain('data:image/png');
  await page.click('#exportBtn');                         // the export inliner parses bodies as well
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
  expect(offsite).toEqual([]);
});

test('iframes get default "Webpage N" titles and are renamable', { tag: '@frames' }, async ({ page }) => {
  await addFrame(page, EMBED_URL);
  await addFrame(page, EMBED_URL);
  const frames = page.locator('.node.iframe-node');
  await expect(frames.nth(0).locator('.iframe-label')).toHaveText('Webpage 1');
  await expect(frames.nth(1).locator('.iframe-label')).toHaveText('Webpage 2');

  const label = frames.nth(1).locator('.iframe-label');   // top-most (the two stack)
  await label.dblclick();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('My Frame');
  await page.keyboard.press('Enter');
  await expect(label).toHaveText('My Frame');
  await expectSaved(page, 'My Frame');
});

test('delete a card via the × button', { tag: '@cards' }, async ({ page }) => {
  await makeCardAt(page, 350, 350, { title: 'ToDelete' });
  await page.locator('.node.card').hover();
  await page.click('.card-delete');
  await expect(page.locator('.node.card')).toHaveCount(0);
});

test('delete a selected card via the Delete key', { tag: '@cards' }, async ({ page }) => {
  await makeCardAt(page, 350, 350, { title: 'KeyDelete' });
  // select by clicking the header (not the editable title)
  const hb = await page.locator('.card-header').boundingBox();
  await page.mouse.click(hb.x + hb.width * 0.55, hb.y + hb.height / 2);
  await page.keyboard.press('Delete');
  await expect(page.locator('.node.card')).toHaveCount(0);
});

test('+ Frame embeds a URL with sandbox; label + src persist', { tag: '@frames' }, async ({ page }) => {
  await addFrame(page, EMBED_URL);

  const frame = page.locator('.node.iframe-node');
  await expect(frame).toHaveCount(1);
  await expect(frame.locator('iframe')).toHaveAttribute('src', EMBED_URL);
  await expect(frame.locator('iframe')).toHaveAttribute('sandbox', /allow-scripts/);
  await expect(frame.locator('.iframe-label')).toHaveText('Webpage 1');   // default title
  await expect(frame.locator('.ph-host')).toHaveText('localhost');        // hostname in placeholder

  await expectSaved(page, EMBED_URL);
  await page.reload();
  await expect(page.locator('.node.iframe-node iframe')).toHaveAttribute('src', EMBED_URL);
});

test('edit a frame URL in place from its header', { tag: '@frames' }, async ({ page }) => {
  await addFrame(page, EMBED_URL);
  const frame = page.locator('.node.iframe-node');
  await expect(frame.locator('iframe')).toHaveAttribute('src', EMBED_URL);

  await frame.locator('.iframe-edit').click();
  await expect(page.locator('#frame-modal')).toBeVisible();
  await expect(page.locator('#frame-url')).toHaveValue(EMBED_URL);   // prefilled
  await expect(page.locator('#frame-add')).toHaveText('Save');

  await page.fill('#frame-url', 'https://example.org/');
  await page.click('#frame-add');
  await expect(page.locator('#frame-modal')).toBeHidden();

  await expect(frame.locator('iframe')).toHaveAttribute('src', 'https://example.org/');
  await expect(frame.locator('.iframe-label')).toHaveText('Webpage 1');   // title unchanged by URL edit

  await expectSaved(page, 'example.org');
  await page.reload();
  await expect(page.locator('.node.iframe-node iframe')).toHaveAttribute('src', 'https://example.org/');
});

test('iframe interact mode toggles on double-click and off on Escape', { tag: '@frames' }, async ({ page }) => {
  await addFrame(page, EMBED_URL);
  const frame = page.locator('.node.iframe-node');
  await expect(frame).toHaveCount(1);

  const wrap = await frame.locator('.iframe-wrap').boundingBox();
  await page.mouse.dblclick(center(wrap).x, center(wrap).y);
  await expect(frame).toHaveClass(/interactive/);

  await page.keyboard.press('Escape');
  await expect(frame).not.toHaveClass(/interactive/);
});

test('resizing a frame changes its size and persists', { tag: '@frames' }, async ({ page }) => {
  await addFrame(page, EMBED_URL);
  const frame = page.locator('.node.iframe-node');
  await expect(frame).toHaveCount(1);

  const before = await frame.boundingBox();
  const handle = await frame.locator('.resize-handle').boundingBox();
  await drag(page, center(handle), { x: center(handle).x + 80, y: center(handle).y + 60 });

  const after = await frame.boundingBox();
  expect(after.width).toBeGreaterThan(before.width + 50);
  expect(after.height).toBeGreaterThan(before.height + 40);

  await expectSaved(page, '"w":');
  await page.reload();
  const restored = await page.locator('.node.iframe-node').boundingBox();
  expect(Math.round(restored.width)).toBe(Math.round(after.width));
});

test('drag a port to another node to create a connection; it persists', { tag: '@connections' }, async ({ page }) => {
  await makeCardAt(page, 250, 300, { title: 'A' });
  await makeCardAt(page, 700, 320, { title: 'B' });
  const cards = page.locator('.node.card');
  await expect(cards).toHaveCount(2);

  const a = cards.nth(0);
  const b = cards.nth(1);
  await a.hover(); // reveal ports (pointer-events become active on hover)
  const port = await a.locator('.port.right').boundingBox();
  const bBox = await b.boundingBox();
  await drag(page, center(port), center(bBox));

  await expect(page.locator('#connections g.conn')).toHaveCount(1);
  const d = await page.locator('#connections .line').getAttribute('d');
  expect(d).toMatch(/^M[\d.-]+,[\d.-]+ C/); // a real bezier

  await expectSaved(page, '"from"');
  await page.reload();
  await expect(page.locator('#connections g.conn')).toHaveCount(1);
});

test('a connection re-routes when a connected node moves', { tag: '@connections' }, async ({ page }) => {
  await makeCardAt(page, 250, 300, { title: 'A' });
  await makeCardAt(page, 700, 320, { title: 'B' });
  const a = page.locator('.node.card').nth(0);
  const b = page.locator('.node.card').nth(1);

  await a.hover();
  const port = await a.locator('.port.right').boundingBox();
  await drag(page, center(port), center(await b.boundingBox()));
  await expect(page.locator('#connections g.conn')).toHaveCount(1);

  const before = await page.locator('#connections .line').getAttribute('d');
  // move B downward
  const hb = await b.locator('.card-header').boundingBox();
  await drag(page, { x: hb.x + hb.width * 0.55, y: hb.y + hb.height / 2 },
                   { x: hb.x + hb.width * 0.55, y: hb.y + hb.height / 2 + 200 });
  const after = await page.locator('#connections .line').getAttribute('d');
  expect(after).not.toBe(before);
});

test('select a connection and delete it with the Delete key', { tag: '@connections' }, async ({ page }) => {
  await makeCardAt(page, 200, 250, { title: 'A' });
  await makeCardAt(page, 750, 250, { title: 'B' });
  const a = page.locator('.node.card').nth(0);
  await a.hover();
  const port = await a.locator('.port.right').boundingBox();
  await drag(page, center(port), center(await page.locator('.node.card').nth(1).boundingBox()));
  await expect(page.locator('#connections g.conn')).toHaveCount(1);

  // click the curve midpoint (converted world→screen via getScreenCTM)
  const mid = await connectionMidpoint(page);
  await page.mouse.click(mid.x, mid.y);
  await expect(page.locator('#connections g.conn.selected')).toHaveCount(1);

  await page.keyboard.press('Delete');
  await expect(page.locator('#connections g.conn')).toHaveCount(0);
});

// Regression: redrawConnectionsFor consults a node→connections index instead
// of scanning every connection per drag-frame. Undo rebuilds board.connections
// wholesale — if the restored connection weren't re-indexed, its arrow would
// freeze in place the next time an endpoint moved (drag redraws come only
// through the index) while every static assertion still passed.
test('a connection restored by undo still re-routes when its node moves', { tag: ['@connections', '@undo'] }, async ({ page }) => {
  await makeCardAt(page, 250, 300, { title: 'A' });
  await makeCardAt(page, 700, 320, { title: 'B' });
  const a = page.locator('.node.card').nth(0);
  const b = page.locator('.node.card').nth(1);
  await a.hover();
  const port = await a.locator('.port.right').boundingBox();
  await drag(page, center(port), center(await b.boundingBox()));
  await expect(page.locator('#connections g.conn')).toHaveCount(1);

  const mid = await connectionMidpoint(page);
  await page.mouse.click(mid.x, mid.y);
  await page.keyboard.press('Delete');
  await expect(page.locator('#connections g.conn')).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('#connections g.conn')).toHaveCount(1);

  const before = await page.locator('#connections .line').getAttribute('d');
  const hb = await b.locator('.card-header').boundingBox();
  await drag(page, { x: hb.x + hb.width * 0.55, y: hb.y + hb.height / 2 },
                   { x: hb.x + hb.width * 0.55, y: hb.y + hb.height / 2 + 200 });
  const after = await page.locator('#connections .line').getAttribute('d');
  expect(after).not.toBe(before);
});

test('deleting a node removes its connections', { tag: '@connections' }, async ({ page }) => {
  await makeCardAt(page, 250, 300, { title: 'A' });
  await makeCardAt(page, 700, 320, { title: 'B' });
  const a = page.locator('.node.card').nth(0);
  await a.hover();
  const port = await a.locator('.port.right').boundingBox();
  await drag(page, center(port), center(await page.locator('.node.card').nth(1).boundingBox()));
  await expect(page.locator('#connections g.conn')).toHaveCount(1);

  await a.hover();
  await a.locator('.card-delete').click();
  await expect(page.locator('.node.card')).toHaveCount(1);
  await expect(page.locator('#connections g.conn')).toHaveCount(0);
});

test('Clear requires typing CLEAR, then empties the whole board', { tag: '@boards' }, async ({ page }) => {
  await makeCardAt(page, 300, 300, { title: 'A' });
  await makeCardAt(page, 500, 400, { title: 'B' });
  await expect(page.locator('.node.card')).toHaveCount(2);

  await page.click('#clearBoard');
  await expect(page.locator('#clear-modal')).toBeVisible();
  // confirm button is disabled until the exact word is typed
  await expect(page.locator('#clear-confirm-btn')).toBeDisabled();
  await page.fill('#clear-confirm', 'clear');          // wrong case → still disabled
  await expect(page.locator('#clear-confirm-btn')).toBeDisabled();
  await page.fill('#clear-confirm', 'CLEAR');
  await expect(page.locator('#clear-confirm-btn')).toBeEnabled();

  await page.click('#clear-confirm-btn');
  await expect(page.locator('#clear-modal')).toBeHidden();
  await expect(page.locator('.node')).toHaveCount(0);
  await expectSaved(page, '"cards":{}');
});

test('Clear modal can be cancelled without clearing', { tag: '@boards' }, async ({ page }) => {
  await makeCardAt(page, 300, 300, { title: 'Keep' });
  await page.click('#clearBoard');
  await page.fill('#clear-confirm', 'CLEAR');
  await page.click('#clear-cancel');
  await expect(page.locator('#clear-modal')).toBeHidden();
  await expect(page.locator('.node.card')).toHaveCount(1);
});

// The readout is a WORLD position. It used to print the screen-pixel pan
// offset, so at 200% it showed double the real coordinate.
test('the x/y readout shows world coordinates at any zoom', { tag: '@canvas' }, async ({ page }) => {
  const readout = async () => {
    const m = (await page.locator('#coords').textContent()).match(/x: (-?\d+)\s+y: (-?\d+)/);
    return { x: +m[1], y: +m[2] };
  };
  await page.click('#zoomIn');
  await page.click('#zoomIn');
  const zoom = parseInt(await page.locator('#zoomReset').textContent(), 10) / 100;
  expect(zoom).toBeGreaterThan(1);
  const a = await readout();
  await page.evaluate(() => document.getElementById('viewport').dispatchEvent(
    new WheelEvent('wheel', { deltaX: 400, deltaY: 300, bubbles: true, cancelable: true })));
  await expect.poll(async () => (await readout()).x).not.toBe(a.x);
  const b = await readout();
  expect(Math.abs(b.x - a.x - 400 / zoom)).toBeLessThanOrEqual(1);
  expect(Math.abs(b.y - a.y - 300 / zoom)).toBeLessThanOrEqual(1);
});

test('Export downloads the board as JSON', { tag: '@boards' }, async ({ page }) => {
  await makeCardAt(page, 350, 300, { title: 'ExportMe' });
  await expectSaved(page, 'ExportMe');

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#exportBtn'),
  ]);
  expect(download.suggestedFilename()).toBe('whiteboard.json');
  const data = JSON.parse(readFileSync(await download.path(), 'utf8'));
  expect(Object.values(data.cards).map((c) => c.title)).toContain('ExportMe');
});

test('Import replaces the board and restores the viewport', { tag: '@boards' }, async ({ page }) => {
  await makeCardAt(page, 300, 300, { title: 'Original' });

  const imported = {
    schema: 1, version: 9,
    viewport: { x: -150, y: 75, zoom: 1 },
    cards: { c_imp: { x: 220, y: 140, title: 'Imported', body: 'hi' } },
    iframes: {}, connections: {},
  };
  page.once('dialog', (d) => d.accept());   // confirm the replace
  await page.locator('#importFile').setInputFiles({
    name: 'board.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(imported)),
  });

  await expect(page.locator('.card-title')).toHaveText('Imported');
  await expect(page.locator('.node.card')).toHaveCount(1);
  // viewport applied immediately (no need to wait for the debounced save)
  const t = await page.evaluate(() => document.getElementById('world').style.transform);
  expect(t).toContain('translate(-150px, 75px)');
});

test('Import rejects invalid JSON and leaves the board untouched', { tag: '@boards' }, async ({ page }) => {
  await makeCardAt(page, 300, 300, { title: 'Keep' });

  const [dialog] = await Promise.all([
    page.waitForEvent('dialog'),
    page.locator('#importFile').setInputFiles({
      name: 'bad.json', mimeType: 'application/json',
      buffer: Buffer.from('not json {{{'),
    }),
  ]);
  expect(dialog.message()).toContain('Import failed');
  await dialog.accept();
  await expect(page.locator('.card-title')).toHaveText('Keep');
  await expect(page.locator('.node.card')).toHaveCount(1);
});

test('copy-link puts a #node=<id> deep link on the clipboard', { tag: '@nav' }, async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const node = await makeCardAt(page, 350, 300, { title: 'Linkable' });
  const id = await node.getAttribute('data-id');

  await node.hover();
  await node.locator('.copy-link').click();

  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip).toContain('#node=' + id);
});

test('opening #node=<id> frames and selects that node', { tag: '@nav' }, async ({ page }) => {
  // make a node far from origin so framing visibly changes the viewport
  const node = await makeCardAt(page, 1100, 650, { title: 'Target' });
  const id = await node.getAttribute('data-id');
  await expectSaved(page, 'Target');

  await page.goto('/#node=' + id);
  // framed: world is zoomed in; node is selected
  await expect(page.locator('.node.card.selected')).toHaveCount(1);
  const scale = await page.evaluate(() => {
    const m = document.getElementById('world').style.transform.match(/scale\(([^)]+)\)/);
    return m ? parseFloat(m[1]) : 1;
  });
  expect(scale).toBeGreaterThan(1);
});

test('Tab and Shift+Tab cycle selection between nodes', { tag: '@select' }, async ({ page }) => {
  await makeCardAt(page, 250, 300, { title: 'A' });
  await makeCardAt(page, 620, 300, { title: 'B' });
  await page.keyboard.press('Escape');   // clear the post-create selection

  await page.keyboard.press('Tab');
  await expect(page.locator('.node.selected')).toHaveCount(1);
  const first = await page.locator('.node.selected').getAttribute('data-id');

  await page.keyboard.press('Tab');
  const second = await page.locator('.node.selected').getAttribute('data-id');
  expect(second).not.toBe(first);

  await page.keyboard.press('Shift+Tab');
  expect(await page.locator('.node.selected').getAttribute('data-id')).toBe(first);
});

test('off-screen iframes are not loaded until brought into view', { tag: '@frames' }, async ({ page }) => {
  await page.evaluate((url) => {
    localStorage.setItem('whiteboard', JSON.stringify({
      schema: 1, version: 1, viewport: { x: 0, y: 0, zoom: 1 },
      cards: {}, connections: {},
      iframes: { f_far: { x: 4000, y: 4000, w: 480, h: 320, src: url, logicalWidth: 1440 } },
    }));
  }, EMBED_URL);
  await page.reload();

  await expect(page.locator('.node.iframe-node')).toHaveCount(1);
  await expect(page.locator('.node.iframe-node')).not.toHaveClass(/loaded/);
  expect(await page.locator('.node.iframe-node iframe').getAttribute('src')).toBeNull();

  await page.goto('/#node=f_far');   // deep-link frames it into view
  await expect(page.locator('.node.iframe-node')).toHaveClass(/loaded/);
  await expect(page.locator('.node.iframe-node iframe')).toHaveAttribute('src', EMBED_URL);
});

// A pre-library board is upgraded to a per-board key at boot. Those boards
// kept images inline, so they're the ones near the quota: the upgrade must
// fit in the space the old copy held, and never delete the old copy unless
// the new one was saved.
const bigLegacyBoard = () => JSON.stringify({
  schema: 1, version: 3, viewport: { x: 0, y: 0, zoom: 1 }, iframes: {}, connections: {},
  cards: { c_old: { x: 100, y: 100, title: 'Old board', body: 'x'.repeat(300000) } },
});
// Make localStorage throw like a full browser once `fails(key, value)` says so.
const capStorage = (page, fails) => page.addInitScript((src) => {
  const fails = new Function('return ' + src)();
  const real = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k, v) {
    if (this === window.localStorage && fails(this, k, String(v))) throw new DOMException('full', 'QuotaExceededError');
    return real.call(this, k, v);
  };
}, fails.toString());

test('upgrading a pre-library board near the storage limit keeps it', { tag: ['@boards', '@offline'] }, async ({ page }) => {
  const legacy = bigLegacyBoard();
  await page.evaluate((l) => { localStorage.clear(); localStorage.setItem('whiteboard', l); }, legacy);
  // room for one copy of the board, not two
  await capStorage(page, (store, k, v) => {
    let used = 0;
    for (let i = 0; i < store.length; i++) { const key = store.key(i); if (key !== k) used += key.length + store.getItem(key).length; }
    return used + k.length + v.length > 450000;
  });
  await page.reload();
  await expect(page.locator('.node[data-id="c_old"]')).toBeVisible();
  await expect(page.locator('.node[data-id="c_old"] .card-title')).toHaveText('Old board');
  const state = await page.evaluate(() => {
    const cur = localStorage.getItem('whiteboard:current');
    return { legacy: localStorage.getItem('whiteboard'), board: JSON.parse(localStorage.getItem('whiteboard:board:' + cur)) };
  });
  expect(state.legacy).toBeNull();
  expect(state.board.cards.c_old.body.length).toBe(300000);
});

test('a pre-library board whose upgrade cannot be saved is kept for next time', { tag: ['@boards', '@offline'] }, async ({ page }) => {
  const legacy = bigLegacyBoard();
  await page.evaluate((l) => { localStorage.clear(); localStorage.setItem('whiteboard', l); }, legacy);
  await capStorage(page, (store, k, v) => k.startsWith('whiteboard:board:') && v.length > 100000);
  await page.reload();
  await expect(page.locator('#saveState')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('whiteboard'))).toBe(legacy);
});

// Off-screen nodes draw lazily, a slice per idle callback (300 ms timers on
// Safari, so a big board takes seconds). Ids still waiting from the OLD
// content used to throw in queueHydration and abort a board switch or merge.
async function bootWithUndrawnCards(page) {
  await page.evaluate(() => {
    const cards = {};
    for (let i = 0; i < 30; i++) cards['far' + i] = { x: 20000 + i * 300, y: 20000, title: 'far ' + i, body: '' };
    localStorage.clear();
    localStorage.setItem('whiteboard', JSON.stringify({ schema: 1, version: 1, viewport: { x: 0, y: 0, zoom: 1 }, cards, iframes: {}, connections: {} }));
  });
  // idle slices never come, so the far cards stay pending
  await page.addInitScript(() => { window.requestIdleCallback = () => 0; });
  await page.reload();
  await expect(page.locator('.node[data-id="far0"]')).toHaveCount(0);
}

test('switching boards while far-off nodes are still drawing finishes the switch', { tag: '@boards' }, async ({ page }) => {
  await bootWithUndrawnCards(page);
  await page.click('#boardMenuBtn');
  await page.click('#newBoardBtn');
  const id = await page.evaluate(() => localStorage.getItem('whiteboard:current'));
  await expect(page.locator('#board-name')).toHaveText('Board 2');
  await expect(page).toHaveURL(new RegExp('board=' + id));
  await page.click('#addCard');
  await page.keyboard.press('Escape');
  await expect(page.locator('#undoBtn')).toBeEnabled();
  await page.click('#undoBtn');
  await expect(page.locator('.node.card')).toHaveCount(0);
});

test('a pull that deletes a node still waiting to draw applies cleanly', { tag: ['@boards', '@undo'] }, async ({ page }) => {
  await bootWithUndrawnCards(page);
  await page.evaluate(() => {
    const id = localStorage.getItem('whiteboard:current');
    const b = JSON.parse(localStorage.getItem('whiteboard:board:' + id));
    delete b.cards.far0;
    b.cards.near = { x: 100, y: 100, title: 'near', body: '' };
    b.version++;
    window.__wb_applyPulledBoard(id, b, null);
  });
  await expect(page.locator('.node[data-id="near"]')).toBeVisible();
  await page.click('#zoomFit');   // hydrates everything still pending
  await expect(page.locator('.node[data-id="far1"]')).toHaveCount(1);
  await expect(page.locator('.node[data-id="far0"]')).toHaveCount(0);
});

// Imported and shared boards aren't validated record by record; an embed whose
// src wasn't a string threw mid-render and cut boot short (no arrows, no undo
// baseline, no Drive sync).
test('an embed whose saved URL is not text does not stop startup', { tag: '@frames' }, async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('whiteboard', JSON.stringify({
      schema: 1, version: 1, viewport: { x: 0, y: 0, zoom: 1 },
      cards: { a: { x: 100, y: 100, title: 'A', body: '' }, b: { x: 500, y: 100, title: 'B', body: '' } },
      connections: { c1: { from: 'a', to: 'b' } },
      iframes: { f_bad: { x: 100, y: 400, w: 480, h: 320, src: 5, logicalWidth: 1440 } },
    }));
  });
  await page.reload();
  await expect(page.locator('.node.iframe-node')).toHaveCount(1);
  await page.click('#zoomFit');   // in view, so it would load if it had a URL
  await expect(page.locator('.node.iframe-node iframe:not([src=""])[src]')).toHaveCount(0);
  await expect(page.locator('#connections g.conn')).toHaveCount(1);
  await page.click('#addCard');
  await page.keyboard.press('Escape');
  await expect(page.locator('.node.card')).toHaveCount(3);
  await page.click('#undoBtn');
  await expect(page.locator('.node.card')).toHaveCount(2);
});

// Chrome blurs a focused element when it's removed. A merge deleting the card
// whose title was being edited used to run the rename's commit against the
// deleted record, throw, and cut the rest of that merge short.
test('a sync that deletes the card being renamed applies cleanly', { tag: ['@cards', '@boards'] }, async ({ page }) => {
  const card = await makeCardAt(page, 300, 300, { title: 'Old' });
  const id = await card.getAttribute('data-id');
  await expect(page.locator('#saveState')).toHaveText('saved');
  await card.locator('.card-title').dblclick();
  await page.keyboard.type('New');
  await page.evaluate((cid) => {
    const bid = localStorage.getItem('whiteboard:current');
    const b = JSON.parse(localStorage.getItem('whiteboard:board:' + bid));
    delete b.cards[cid];
    b.cards.c_arrived = { x: 600, y: 300, title: 'Arrived', body: '' };
    b.version += 5;
    window.__wb_applyPulledBoard(bid, b, null);
  }, id);
  await expect(page.locator(`.node[data-id="${id}"]`)).toHaveCount(0);
  await expect(page.locator('.node[data-id="c_arrived"]')).toBeVisible();
  await expect(page.locator('#saveState')).toHaveText('saved');
});

test('iframes too small on screen stay unloaded until fit/zoomed', { tag: '@frames' }, async ({ page }) => {
  await page.evaluate((url) => {
    localStorage.setItem('whiteboard', JSON.stringify({
      schema: 1, version: 1, viewport: { x: 0, y: 0, zoom: 0.1 },
      cards: {}, connections: {},
      iframes: { f_tiny: { x: 50, y: 50, w: 480, h: 320, src: url, logicalWidth: 1440 } },
    }));
  }, EMBED_URL);
  await page.reload();
  await expect(page.locator('.node.iframe-node')).not.toHaveClass(/loaded/);   // 48px wide < 120

  await page.click('#zoomFit');
  await expect(page.locator('.node.iframe-node')).toHaveClass(/loaded/);
});

// Typing is coalesced into one undo step 600ms after it stops. A new edit
// must end the redo branch at once, not when that burst flushes: Redo used to
// replay the old branch over fresh typing and file the burst out of order.
test('typing right after Undo ends the redo branch immediately', { tag: '@undo' }, async ({ page }) => {
  const a = await makeCardAt(page, 300, 300, { title: 'A' });
  await page.click('#addCard');
  await page.keyboard.press('Escape');
  await expect(page.locator('.node.card')).toHaveCount(2);
  await page.click('#undoBtn');
  await expect(page.locator('.node.card')).toHaveCount(1);
  await expect(page.locator('#redoBtn')).toBeEnabled();

  await a.locator('.card-body').click();
  await page.keyboard.type('xy');
  await expect(page.locator('#redoBtn')).toBeDisabled();      // within the 600ms burst
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(page.locator('.node.card')).toHaveCount(1);    // the undone card stays undone
  await expect(a.locator('.card-body')).toHaveText('xy');

  await page.keyboard.press('ControlOrMeta+z');                // undoes the typing, nothing else
  await expect(a.locator('.card-body')).toHaveText('');
  await expect(page.locator('.node.card')).toHaveCount(1);
});

test('toolbar Undo/Redo buttons work and reflect availability', { tag: '@undo' }, async ({ page }) => {
  await expect(page.locator('#undoBtn')).toBeDisabled();
  await expect(page.locator('#redoBtn')).toBeDisabled();

  await page.click('#addCard');             // single create step (no reposition)
  await page.keyboard.press('Escape');
  await expect(page.locator('#undoBtn')).toBeEnabled();

  await page.click('#undoBtn');
  await expect(page.locator('.node.card')).toHaveCount(0);
  await expect(page.locator('#redoBtn')).toBeEnabled();

  await page.click('#redoBtn');
  await expect(page.locator('.node.card')).toHaveCount(1);
});

test('⌘/Ctrl+Z undoes an iframe move even when the frame had focus', { tag: '@undo' }, async ({ page }) => {
  await addFrame(page, EMBED_URL);
  const node = page.locator('.node.iframe-node');
  await expect(node).toHaveClass(/loaded/);
  const before = await node.evaluate((el) => el.style.left);

  // simulate the embedded page grabbing keyboard focus (e.g. Google Docs)
  await node.locator('iframe').evaluate((f) => f.focus());
  expect(await page.evaluate(() => document.activeElement.tagName)).toBe('IFRAME');

  // drag from the title label, not a fraction of the header's width — the
  // header's other buttons are fixed-width and the label absorbs whatever's
  // left, so a width-based fraction can drift onto a button as they resize
  const lb = await node.locator('.iframe-label').boundingBox();
  await drag(page, { x: lb.x + lb.width * 0.3, y: lb.y + lb.height / 2 },
                   { x: lb.x + lb.width * 0.3 + 140, y: lb.y + lb.height / 2 + 70 });
  expect(await page.evaluate(() => document.activeElement.tagName)).not.toBe('IFRAME');  // focus returned

  await page.keyboard.press('ControlOrMeta+z');
  expect(await node.evaluate((el) => el.style.left)).toBe(before);
});

test('undoing a move keeps the same iframe element (no reload)', { tag: '@undo' }, async ({ page }) => {
  await addFrame(page, EMBED_URL);
  const node = page.locator('.node.iframe-node');
  await expect(node).toHaveClass(/loaded/);
  await node.locator('iframe').evaluate((f) => { f.dataset.marker = 'KEEP'; });

  const before = await node.evaluate((el) => el.style.left);
  const lb = await node.locator('.iframe-label').boundingBox();
  await drag(page, { x: lb.x + lb.width * 0.3, y: lb.y + lb.height / 2 },
                   { x: lb.x + lb.width * 0.3 + 140, y: lb.y + lb.height / 2 + 70 });
  expect(await node.evaluate((el) => el.style.left)).not.toBe(before);

  await page.click('#undoBtn');
  expect(await node.evaluate((el) => el.style.left)).toBe(before);          // position restored
  expect(await node.locator('iframe').evaluate((f) => f.dataset.marker)).toBe('KEEP');  // same element → not reloaded
});

test('undo/redo a card creation', { tag: '@undo' }, async ({ page }) => {
  await page.click('#addCard');            // single create step (no reposition)
  await page.keyboard.press('Escape');     // stop editing the empty title
  await expect(page.locator('.node.card')).toHaveCount(1);

  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('.node.card')).toHaveCount(0);

  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(page.locator('.node.card')).toHaveCount(1);
});

test('undo restores a moved card to its position', { tag: '@undo' }, async ({ page }) => {
  const node = await makeCardAt(page, 320, 320, { title: 'M' });
  await page.keyboard.press('Escape');
  const before = await node.evaluate((el) => el.style.left);

  const hb = await page.locator('.card-header').boundingBox();
  await drag(page, { x: hb.x + hb.width * 0.5, y: hb.y + hb.height / 2 },
                   { x: hb.x + hb.width * 0.5 + 160, y: hb.y + hb.height / 2 + 90 });
  expect(await node.evaluate((el) => el.style.left)).not.toBe(before);

  await page.keyboard.press('ControlOrMeta+z');
  expect(await page.locator('.node.card').evaluate((el) => el.style.left)).toBe(before);
});

test('undo works right after dragging a card whose body was focused', { tag: '@undo' }, async ({ page }) => {
  await makeCardAt(page, 320, 320);
  await page.locator('.card-body').click();       // focus the body (editing)
  await page.keyboard.type('note');
  const node = page.locator('.node.card');
  const before = await node.evaluate((el) => el.style.left);

  const hb = await page.locator('.card-header').boundingBox();
  await drag(page, { x: hb.x + hb.width * 0.5, y: hb.y + hb.height / 2 },
                   { x: hb.x + hb.width * 0.5 + 150, y: hb.y + hb.height / 2 + 80 });
  expect(await node.evaluate((el) => el.style.left)).not.toBe(before);

  await page.keyboard.press('ControlOrMeta+z');   // should undo the move, not native text undo
  expect(await node.evaluate((el) => el.style.left)).toBe(before);
});

test('undo restores a deleted card', { tag: '@undo' }, async ({ page }) => {
  await makeCardAt(page, 320, 320, { title: 'Restore me' });
  await page.keyboard.press('Escape');
  const hb = await page.locator('.card-header').boundingBox();
  await page.mouse.click(hb.x + hb.width * 0.5, hb.y + hb.height / 2);   // select
  await page.keyboard.press('Delete');
  await expect(page.locator('.node.card')).toHaveCount(0);

  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('.node.card')).toHaveCount(1);
  await expect(page.locator('.card-title')).toHaveText('Restore me');
});

// A full localStorage quota is the one way an edit can fail to persist, and
// pasted images are big enough to cause it. The indicator used to read "saved"
// through it, so a reload silently rolled the board back to the last write
// that fit — the failure has to be visible instead.
test('a rejected local write reports "save failed", not "saved"', { tag: '@boards' }, async ({ page }) => {
  await page.evaluate(() => {
    const real = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (k.startsWith('whiteboard:board:')) throw new DOMException('quota', 'QuotaExceededError');
      return real.call(this, k, v);
    };
  });
  await makeCardAt(page, 320, 300, { title: 'Unsaved' });
  await expect(page.locator('#saveState')).toHaveText(/save failed/i);
  await expect(page.locator('#saveState')).toHaveClass(/error/);
  // and the live region says so, for anyone not watching the status strip
  await expect(page.locator('.visually-hidden[aria-live="polite"]')).toContainText(/save failed/i);
});

// Switching boards used to drop a failed outgoing save on the floor and then
// report "saved" for the board it opened — the edits were gone, and past the
// first failure of the session there was no notice either.
test('a board whose save fails stays open instead of switching away', { tag: '@boards' }, async ({ page }) => {
  await page.click('#boardMenuBtn');
  await page.click('#newBoardBtn');
  await expect(page.locator('.board-row')).toHaveCount(2);
  await page.click('#boardMenuBtn');
  await page.locator('.board-row:not(.current)').click();           // back to the first
  await page.keyboard.press('Escape');
  const first = await page.evaluate(() => localStorage.getItem('whiteboard:current'));
  await page.evaluate((id) => {
    const real = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (k === 'whiteboard:board:' + id) throw new DOMException('quota', 'QuotaExceededError');
      return real.call(this, k, v);
    };
  }, first);
  await makeCardAt(page, 320, 300, { title: 'Unsaved' });
  await expect(page.locator('#saveState')).toHaveText(/save failed/i);

  await page.click('#boardMenuBtn');
  await page.locator('.board-row:not(.current)').click();
  await expect(page.locator('#storage-notice .notice-text')).toContainText(/stays open/);
  expect(await page.evaluate(() => localStorage.getItem('whiteboard:current'))).toBe(first);
  await expect(page.locator('.card-title')).toHaveText(['Unsaved']);
  await expect(page.locator('#saveState')).toHaveText(/save failed/i);
});

// The library is an INDEX, so a quota failure there doesn't lose the board — it
// makes it unreachable, which looks the same to the user and is worse, since the
// bytes still occupy the space that caused the failure. It used to fail in
// silence: every write except the board content swallowed its own quota error.
test('a rejected library write is reported, not swallowed', { tag: '@boards' }, async ({ page }) => {
  await page.evaluate(() => {
    const real = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (k === 'whiteboard:library') throw new DOMException('quota', 'QuotaExceededError');
      return real.call(this, k, v);
    };
  });
  await page.click('#boardMenuBtn');
  await page.click('#newBoardBtn');
  // The notice is the assertion, not #saveState: the indicator tracks the
  // CONTENT write, and the very next one succeeds and clears it back to
  // "saved" — true of the content, and no longer true of the library. Only the
  // notice (no auto-dismiss) still says so a moment later.
  await expect(page.locator('#storage-notice')).toBeVisible();
  await expect(page.locator('#storage-notice .notice-text')).toContainText(/out of storage/i);
});

// The other half of the same failure: content on disk with no index entry. The
// board is still there, so boot re-adopts it rather than leaving the user with
// an invisible board they can neither open nor delete to reclaim the space.
test('a board whose library entry went missing is recovered at boot', { tag: '@boards' }, async ({ page }) => {
  await makeCardAt(page, 350, 300, { title: 'Orphaned but alive' });
  await expect(page.locator('#saveState')).toHaveText('saved');
  // drop just the index entry, exactly as a failed saveLibrary would leave it
  const id = await page.evaluate(() => {
    const cur = localStorage.getItem('whiteboard:current');
    const lib = JSON.parse(localStorage.getItem('whiteboard:library')).filter((b) => b.id !== cur);
    localStorage.setItem('whiteboard:library', JSON.stringify(lib));
    return cur;
  });
  await page.reload();
  // it opens with its content intact — a blank stand-in would be the failure
  await expect(page.locator('.card-title')).toHaveText('Orphaned but alive');
  const lib = await page.evaluate(() => JSON.parse(localStorage.getItem('whiteboard:library')));
  expect(lib.map((b) => b.id)).toContain(id);
  // and it's reachable from the picker again, which is the whole point
  await page.click('#boardMenuBtn');
  await expect(page.locator(`.board-row[data-id="${id}"]`)).toBeVisible();
});

// Two tabs share localStorage and neither knows the other exists. Both hold
// their own in-memory copy of the open board and write it WHOLE, so plain
// last-write-wins loses the other's edits. The other tab is just a remote
// device that syncs instantly: `diskState` is the base, so mergeBoards resolves
// it exactly as it resolves two devices.
const titles = (p) => p.locator('.card-title').allTextContents();

test('two tabs editing one board keep both sets of edits', { tag: '@boards' }, async ({ page }) => {
  await makeCardAt(page, 350, 300, { title: 'From tab one' });
  await expect(page.locator('#saveState')).toHaveText('saved');

  const second = await page.context().newPage();
  await second.goto('/');
  await expect(second.locator('.card-title')).toHaveText(['From tab one']);
  await makeCardAt(second, 600, 300, { title: 'From tab two' });
  await expect(second.locator('#saveState')).toHaveText('saved');

  // tab one merges tab two's card in rather than being overwritten by it
  await expect(page.locator('.node.card')).toHaveCount(2);
  expect((await titles(page)).sort()).toEqual(['From tab one', 'From tab two']);

  // …and the reverse direction: an edit here reaches tab two
  await makeCardAt(page, 850, 300, { title: 'From tab one again' });
  await expect(second.locator('.node.card')).toHaveCount(3);
  expect((await titles(second)).sort())
    .toEqual(['From tab one', 'From tab one again', 'From tab two']);
  await second.close();
});

// Both tabs merge symmetrically, so A's write wakes B whose write wakes A.
// It settles in VALUE on the first round, but it has to actually stop: without
// the "caught up" test each tab would write back a version-bumped copy of what
// it just received, forever — and `version` is the Drive sync watermark, so
// every round would also push a no-op to Drive.
test('a cross-tab merge converges instead of ping-ponging', { tag: '@boards' }, async ({ page }) => {
  await makeCardAt(page, 350, 300, { title: 'One' });
  await expect(page.locator('#saveState')).toHaveText('saved');
  const second = await page.context().newPage();
  await second.goto('/');
  await expect(second.locator('.card-title')).toHaveText(['One']);
  await makeCardAt(second, 600, 300, { title: 'Two' });

  await expect(page.locator('.node.card')).toHaveCount(2);
  const read = (p) => p.evaluate(() =>
    JSON.parse(localStorage.getItem('whiteboard:board:' + localStorage.getItem('whiteboard:current'))).version);

  // let any ping-pong run: if the tabs kept waking each other the version would
  // climb without a single edit being made
  const settled = await read(page);
  await page.waitForTimeout(1200);
  expect(await read(page)).toBe(settled);
  expect(await read(second)).toBe(settled);
  await second.close();
});

// Both tabs changing the SAME field is a true conflict, and it gets the same
// treatment a Drive merge gives it: this tab's value wins, and the reversible
// review panel is offered. Driven with a synthetic StorageEvent rather than a
// real second tab — the divergence has to straddle the 400ms save debounce
// exactly (base = what's on disk, local = an edit that hasn't landed yet), and
// racing two real tabs into that window is how flaky tests get written. The
// two-real-tab path is covered above.
test('two tabs changing the same field conflict, and this tab wins', { tag: '@boards' }, async ({ page }) => {
  const node = await makeCardAt(page, 350, 300, { title: 'Shared' });
  const id = await node.getAttribute('data-id');
  await page.locator(`[data-id="${id}"] .card-body`).click();
  await page.keyboard.type('original');
  await expect(page.locator('#saveState')).toHaveText('saved');

  await page.evaluate((cardId) => {
    const key = 'whiteboard:board:' + localStorage.getItem('whiteboard:current');
    const onDisk = JSON.parse(localStorage.getItem(key));      // the shared base

    // this tab edits the body, and the write is still sitting in the debounce
    const bodyEl = document.querySelector(`[data-id="${cardId}"] .card-body`);
    bodyEl.textContent = 'mine';
    bodyEl.dispatchEvent(new InputEvent('input', { bubbles: true }));

    // the other tab, having started from the same base, saved something else
    const remote = JSON.parse(JSON.stringify(onDisk));
    remote.cards[cardId].body = 'theirs';
    remote.version = onDisk.version + 1;
    const raw = JSON.stringify(remote);
    localStorage.setItem(key, raw);
    window.dispatchEvent(new StorageEvent('storage', {
      key, oldValue: JSON.stringify(onDisk), newValue: raw, storageArea: localStorage,
    }));
  }, id);

  await expect(page.locator('#conflict-notice')).toBeVisible();
  // another TAB on this device: worded as such, not as a Drive merge (5.7)
  await expect(page.locator('#conflict-notice .notice-text')).toContainText(/merged with another tab — kept this tab/i);
  await expect(page.locator('#conflict-notice .notice-text')).not.toContainText(/Drive/);
  await expect(page.locator(`[data-id="${id}"] .card-body`)).toHaveText('mine');
  // and the losing value is recoverable, not discarded
  await page.click('#conflict-notice .notice-show');
  await expect(page.locator('#merge-review')).toBeVisible();
});

// A tab left open across a deploy that bumps the schema used to merge the new
// tab's save and relabel it with ITS older schema, hiding it from every
// schemaTooNew guard. It must refuse the merge and stop writing that board.
test('a tab whose board another tab saved in a newer schema stops saving it', { tag: '@boards' }, async ({ page }) => {
  const id = await (await makeCardAt(page, 300, 300, { title: 'A' })).getAttribute('data-id');
  await expect(page.locator('#saveState')).toHaveText('saved');
  const newer = await page.evaluate(() => {
    const key = 'whiteboard:board:' + localStorage.getItem('whiteboard:current');
    const onDisk = localStorage.getItem(key);
    const remote = JSON.parse(onDisk);
    remote.schema = 99; remote.version++;
    remote.futureField = { kept: true };
    const raw = JSON.stringify(remote);
    localStorage.setItem(key, raw);
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue: onDisk, newValue: raw, storageArea: localStorage }));
    return raw;
  });
  await expect(page.locator('#tab-notice')).toBeVisible();
  await expect(page.locator('#tab-notice .notice-text')).toContainText(/newer version/i);
  // keep editing here: nothing reaches storage
  await page.locator(`.node[data-id="${id}"] .card-title`).dblclick();
  await page.keyboard.type('more');
  await page.keyboard.press('Escape');
  await page.click('#addCard');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);           // past the 400ms save debounce
  const stored = await page.evaluate(() => localStorage.getItem('whiteboard:board:' + localStorage.getItem('whiteboard:current')));
  expect(stored).toBe(newer);
});

// The library is read from disk on every access, but the PICKER is drawn from
// whatever was there last time — so a board created in another tab used to
// linger missing from an already-open list.
test('the open board picker picks up a board created in another tab', { tag: '@boards' }, async ({ page }) => {
  await page.click('#boardMenuBtn');
  await expect(page.locator('.board-row')).toHaveCount(1);

  const second = await page.context().newPage();
  await second.goto('/');
  await second.click('#boardMenuBtn');
  await second.click('#newBoardBtn');
  await expect(second.locator('#saveState')).toHaveText('saved');

  // the first tab's list updates without it being reopened (which would redraw
  // it anyway and prove nothing)
  await expect(page.locator('.board-row')).toHaveCount(2);
  await second.close();
});

test('board picker: create, switch, and isolate content between boards', { tag: '@boards' }, async ({ page }) => {
  // start with one board; put a card on it
  await makeCardAt(page, 350, 300, { title: 'On board one' });
  await page.keyboard.press('Escape');
  await expect(page.locator('.node.card')).toHaveCount(1);

  // create a second board → it opens empty
  await page.click('#boardMenuBtn');
  await page.click('#newBoardBtn');
  await expect(page.locator('.node.card')).toHaveCount(0);

  // put a different card on board two
  await makeCardAt(page, 400, 320, { title: 'On board two' });
  await page.keyboard.press('Escape');
  await expect(page.locator('.node.card')).toHaveCount(1);

  // the menu lists both boards; switch back to the first ("Untitled board")
  await page.click('#boardMenuBtn');
  await expect(page.locator('.board-row')).toHaveCount(2);
  await page.locator('.board-row', { hasText: 'Untitled board' }).click();
  await expect(page.locator('.node.card')).toHaveCount(1);
  await expect(page.locator('.card-title')).toHaveText('On board one');
});

test('board picker: rename persists and shows in the toolbar', { tag: '@boards' }, async ({ page }) => {
  await page.click('#boardMenuBtn');
  await page.locator('.board-row').first().locator('.board-rename').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('Planning');
  await page.keyboard.press('Enter');
  await expect(page.locator('#board-name')).toHaveText('Planning');

  await page.reload();
  await expect(page.locator('#board-name')).toHaveText('Planning');
});

// Every save in another tab rewrites the library, and the storage handler used
// to rebuild the board menu mid-rename: the field vanished, a half-typed name
// was saved, and the rest of the typing fell through to the canvas.
test('another tab saving does not cut off a board rename', { tag: '@boards' }, async ({ page }) => {
  await page.click('#boardMenuBtn');
  await page.locator('.board-row').first().locator('.board-rename').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('Ren');

  const second = await page.context().newPage();
  await second.goto('/');
  await second.click('#boardMenuBtn');
  await second.click('#newBoardBtn');                       // rewrites the library
  await expect(second.locator('#saveState')).toHaveText('saved');
  await second.close();

  await page.bringToFront();
  await page.keyboard.type('amed');
  await page.keyboard.press('Enter');
  await expect(page.locator('#board-name')).toHaveText('Renamed');
  await expect(page.locator('.node')).toHaveCount(0);       // nothing leaked to the canvas
  // the deferred rebuild catches up once the rename ends
  await expect(page.locator('.board-row')).toHaveCount(2);
  await expect(page.locator('.board-row', { hasText: 'Renamed' })).toHaveCount(1);
});

// Deleting a board is strictly bigger than clearing one, so it demands the
// same typed confirmation — and nothing short of it (Escape, a wrong word)
// touches the board.
test('board picker: deleting a board demands typed confirmation', { tag: '@boards' }, async ({ page }) => {
  await makeCardAt(page, 350, 300, { title: 'Keep me' });
  await page.keyboard.press('Escape');
  await page.click('#boardMenuBtn');
  await page.click('#newBoardBtn');                       // "Board 2" opens, empty and current
  await expect(page.locator('.node.card')).toHaveCount(0);

  const modal = page.locator('#delete-board-modal');
  await page.click('#boardMenuBtn');
  await page.locator('.board-row.current .board-remove').click();
  await expect(modal).toBeVisible();
  await expect(page.locator('#delete-board-name')).toHaveText('Board 2');

  // a wrong word arms nothing — Enter and the button both refuse
  await page.keyboard.type('DELET');
  await expect(page.locator('#delete-board-btn')).toBeDisabled();
  await page.keyboard.press('Enter');
  await expect(modal).toBeVisible();
  // Escape backs out without touching the library
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
  await expect(page.locator('.board-row')).toHaveCount(2);

  // the typed word deletes: the board vanishes and its neighbor opens
  await page.locator('.board-row.current .board-remove').click();
  await page.keyboard.type('DELETE');
  await page.keyboard.press('Enter');
  await expect(modal).toBeHidden();
  await expect(page.locator('.card-title')).toHaveText('Keep me');
  await page.click('#boardMenuBtn');
  await expect(page.locator('.board-row')).toHaveCount(1);
});

test('deleting a board takes its per-device view record with it', { tag: '@boards' }, async ({ page }) => {
  await makeCardAt(page, 350, 300, { title: 'Keep me' });
  await page.keyboard.press('Escape');
  await page.click('#boardMenuBtn');
  await page.click('#newBoardBtn');                       // "Board 2" opens and is current
  const doomed = await page.evaluate(() => localStorage.getItem('whiteboard:current'));

  // pan it, so the board has a per-device view record of its own on disk
  await page.evaluate(() => {
    document.getElementById('viewport').dispatchEvent(new WheelEvent('wheel',
      { deltaX: 120, deltaY: 40, clientX: 400, clientY: 400, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => page.evaluate((id) => localStorage.getItem('whiteboard:viewport:' + id), doomed))
    .not.toBeNull();

  await page.click('#boardMenuBtn');
  await page.locator('.board-row.current .board-remove').click();
  await page.keyboard.type('DELETE');
  await page.keyboard.press('Enter');
  await expect(page.locator('#delete-board-modal')).toBeHidden();
  await expect(page.locator('.card-title')).toHaveText('Keep me');

  // content, merge base and view record are all gone — nothing will ever read
  // them again (board ids are random and never reused)
  expect(await page.evaluate((id) => [
    localStorage.getItem('whiteboard:board:' + id),
    localStorage.getItem('whiteboard:base:' + id),
    localStorage.getItem('whiteboard:viewport:' + id),
  ], doomed)).toEqual([null, null, null]);
});

test('Reset view returns viewport to origin and 100%', { tag: ['@canvas', '@nav'] }, async ({ page }) => {
  // pan away first
  await drag(page, { x: 600, y: 400 }, { x: 300, y: 250 });
  await page.click('#resetView');
  // viewport is a per-device preference, stored under its own local key (never
  // in board content, never synced to Drive).
  await expect.poll(() => page.evaluate(() => {
    const cur = localStorage.getItem('whiteboard:current');
    return localStorage.getItem('whiteboard:viewport:' + cur) || '';
  })).toContain('"zoom":1');
  const vp = await page.evaluate(() => {
    const cur = localStorage.getItem('whiteboard:current');
    return JSON.parse(localStorage.getItem('whiteboard:viewport:' + cur));
  });
  expect(vp).toMatchObject({ x: 0, y: 0, zoom: 1 });
  // and it must NOT be embedded in the synced board content
  const content = await page.evaluate(() => {
    const cur = localStorage.getItem('whiteboard:current');
    return localStorage.getItem('whiteboard:board:' + cur);
  });
  expect(content).not.toContain('"viewport"');
});

test('themed modal: Cancel and Escape dismiss without creating; Enter submits', { tag: '@chrome' }, async ({ page }) => {
  // Cancel button
  await page.click('#addFrame');
  await expect(page.locator('#frame-modal')).toBeVisible();
  await page.click('#frame-cancel');
  await expect(page.locator('#frame-modal')).toBeHidden();
  await expect(page.locator('.node.iframe-node')).toHaveCount(0);

  // Escape key
  await page.click('#addFrame');
  await expect(page.locator('#frame-modal')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#frame-modal')).toBeHidden();
  await expect(page.locator('.node.iframe-node')).toHaveCount(0);

  // Enter submits; a bare host gets https://
  await page.click('#addFrame');
  await page.fill('#frame-url', 'example.org');
  await page.keyboard.press('Enter');
  await expect(page.locator('#frame-modal')).toBeHidden();
  await expect(page.locator('.node.iframe-node iframe')).toHaveAttribute('src', 'https://example.org');
});

test('Ctrl+wheel zooms and clamps to 10–400%', { tag: '@canvas' }, async ({ page }) => {
  const scale = () => page.evaluate(() => {
    const m = document.getElementById('world').style.transform.match(/scale\(([^)]+)\)/);
    return m ? parseFloat(m[1]) : 1;
  });
  const wheel = (deltaY, n = 1) => page.evaluate(({ deltaY, n }) => {
    const vp = document.getElementById('viewport');
    for (let i = 0; i < n; i++) {
      vp.dispatchEvent(new WheelEvent('wheel', {
        deltaY, clientX: 400, clientY: 300, ctrlKey: true, bubbles: true, cancelable: true,
      }));
    }
  }, { deltaY, n });

  expect(await scale()).toBeCloseTo(1, 5);
  await wheel(-300);                      // zoom in
  expect(await scale()).toBeGreaterThan(1);
  await wheel(800, 40);                   // spam out → clamp at MIN
  expect(await scale()).toBeGreaterThanOrEqual(0.1 - 1e-9);
  expect(await scale()).toBeLessThan(1);
  await wheel(-800, 80);                  // spam in → clamp at MAX
  expect(await scale()).toBeLessThanOrEqual(4 + 1e-9);
  expect(await scale()).toBeGreaterThan(1);
});

test('zoom widget zooms the canvas and resets, with a live % readout', { tag: '@canvas' }, async ({ page }) => {
  await expect(page.locator('#zoomReset')).toHaveText('100%');

  await page.click('#zoomIn');
  expect(await worldScale(page)).toBeGreaterThan(1);
  await expect(page.locator('#zoomReset')).not.toHaveText('100%');

  await page.click('#zoomReset');
  expect(await worldScale(page)).toBeCloseTo(1, 5);
  await expect(page.locator('#zoomReset')).toHaveText('100%');

  await page.click('#zoomOut');
  expect(await worldScale(page)).toBeLessThan(1);
});

test('using a canvas zoom control exits iframe interact mode', { tag: '@frames' }, async ({ page }) => {
  await addFrame(page, EMBED_URL);
  const frame = page.locator('.node.iframe-node');
  const wrap = await frame.locator('.iframe-wrap').boundingBox();
  await page.mouse.dblclick(center(wrap).x, center(wrap).y);
  await expect(frame).toHaveClass(/interactive/);

  await page.click('#zoomIn');                 // a canvas gesture
  await expect(frame).not.toHaveClass(/interactive/);
});

test('panning the canvas exits iframe interact mode', { tag: '@frames' }, async ({ page }) => {
  await addFrame(page, EMBED_URL);
  const frame = page.locator('.node.iframe-node');
  const wrap = await frame.locator('.iframe-wrap').boundingBox();
  await page.mouse.dblclick(center(wrap).x, center(wrap).y);
  await expect(frame).toHaveClass(/interactive/);

  // drag empty canvas (top-left corner is clear of the centered frame)
  await drag(page, { x: 60, y: 200 }, { x: 220, y: 320 });
  await expect(frame).not.toHaveClass(/interactive/);
});

test('zoom keeps the world point under the cursor fixed', { tag: '@canvas' }, async ({ page }) => {
  const node = await makeCardAt(page, 500, 350, { title: 'Anchor' });
  const before = await node.boundingBox();
  const cx = before.x, cy = before.y;     // cursor at the card's top-left corner
  await page.evaluate(({ x, y }) => {
    document.getElementById('viewport').dispatchEvent(new WheelEvent('wheel', {
      deltaY: -400, clientX: x, clientY: y, ctrlKey: true, bubbles: true, cancelable: true,
    }));
  }, { x: cx, y: cy });
  const after = await node.boundingBox();
  // the corner that was under the cursor should stay there
  expect(Math.abs(after.x - cx)).toBeLessThan(3);
  expect(Math.abs(after.y - cy)).toBeLessThan(3);
});

const frameScale = (page) => page.locator('.node.iframe-node iframe')
  .evaluate((f) => parseFloat((f.style.transform.match(/scale\(([^)]+)\)/) || [])[1]));

test('iframe renders at a fixed 1440px logical width, scaled to fit', { tag: '@frames' }, async ({ page }) => {
  await addFrame(page, EMBED_URL);
  const frame = page.locator('.node.iframe-node iframe');
  expect(await frame.evaluate((f) => f.style.width)).toBe('1440px');
  const s = await frameScale(page);
  expect(s).toBeGreaterThan(0);
  expect(s).toBeLessThan(1);              // default 480-wide box < 1440
});

test('resizing a frame keeps 1440 logical width but increases the scale', { tag: '@frames' }, async ({ page }) => {
  await addFrame(page, EMBED_URL);
  const node = page.locator('.node.iframe-node');
  const s1 = await frameScale(page);

  const handle = await node.locator('.resize-handle').boundingBox();
  await drag(page, center(handle), { x: center(handle).x + 200, y: center(handle).y + 120 });

  expect(await page.locator('.node.iframe-node iframe').evaluate((f) => f.style.width)).toBe('1440px');
  expect(await frameScale(page)).toBeGreaterThan(s1);
});

test('per-iframe content zoom: + enlarges, % resets, and it persists', { tag: '@frames' }, async ({ page }) => {
  await addFrame(page, EMBED_URL);
  const node = page.locator('.node.iframe-node');
  const s0 = await frameScale(page);
  await expect(node.locator('.czoom-val')).toHaveText('100%');

  // zoom content in → smaller logical width → larger CSS scale
  await node.locator('.czoom-in').click();
  await node.locator('.czoom-in').click();
  expect(await frameScale(page)).toBeGreaterThan(s0);
  await expect(node.locator('.czoom-val')).not.toHaveText('100%');

  // persists across reload
  await expectSaved(page, '"logicalWidth"');
  await page.reload();
  expect(await frameScale(page)).toBeGreaterThan(s0);

  // double-clicking the % resets to 100%
  await page.locator('.node.iframe-node .czoom-val').dblclick();
  await expect(page.locator('.node.iframe-node .czoom-val')).toHaveText('100%');
  expect(await frameScale(page)).toBeCloseTo(s0, 5);
});

test('per-iframe content zoom: the % field is editable, with arrow keys nudging by 1%', { tag: '@frames' }, async ({ page }) => {
  await addFrame(page, EMBED_URL);
  const val = page.locator('.node.iframe-node .czoom-val');
  const input = page.locator('.node.iframe-node .czoom-input');
  await expect(val).toHaveText('100%');

  // click, wait past the click/dblclick disambiguation window, then type
  await val.click();
  await page.waitForTimeout(300);
  await expect(input).toBeVisible();
  await expect(val).toBeHidden();
  await expect(input).toHaveValue('100%');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('150');
  await page.keyboard.press('Enter');
  await expect(input).toBeHidden();
  await expect(val).toHaveText('150%');

  // arrow keys nudge by 1% live, while still editing
  await val.click();
  await page.waitForTimeout(300);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await expect(input).toHaveValue('152%');
  await page.keyboard.press('ArrowLeft');
  await expect(input).toHaveValue('151%');

  // Escape cancels back to the last committed value
  await page.keyboard.type('9');
  await page.keyboard.press('Escape');
  await expect(val).toHaveText('151%');
});

test('zoom-to-frame button centers the iframe and zooms in', { tag: ['@frames', '@nav'] }, async ({ page }) => {
  await addFrame(page, EMBED_URL);
  const node = page.locator('.node.iframe-node');
  await node.locator('.iframe-zoom').click();

  const scale = await page.evaluate(() => {
    const m = document.getElementById('world').style.transform.match(/scale\(([^)]+)\)/);
    return m ? parseFloat(m[1]) : 1;
  });
  expect(scale).toBeGreaterThan(1);

  const vp = page.viewportSize();
  const toolbarBottom = await page.evaluate(
    () => document.getElementById('toolbar').getBoundingClientRect().bottom);
  const box = await node.boundingBox();
  // horizontally centered, and clear of the toolbar (not framed behind it)
  expect(Math.abs(box.x + box.width / 2 - vp.width / 2)).toBeLessThan(20);
  expect(box.y).toBeGreaterThanOrEqual(toolbarBottom - 1);
  // vertical center sits below the window midpoint (centered in the area below the bar)
  expect(box.y + box.height / 2).toBeGreaterThan(vp.height / 2);
});

// CODE-REVIEW 8.5: a frame's resize never redrew its arrows, so they kept
// pointing at the old border until something else happened to redraw them.
test('arrows on a frame follow it while it is resized', { tag: ['@frames', '@connections'] }, async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('whiteboard', JSON.stringify({
      schema: 1, version: 1, viewport: { x: 0, y: 0, zoom: 1 },
      cards: {
        f: { x: 100, y: 150, w: 300, h: 200, kind: 'frame', title: 'F' },
        b: { x: 800, y: 220, title: 'B', body: '' },
      },
      connections: { c1: { from: 'f', to: 'b' } },
      iframes: {},
    }));
  });
  await page.reload();
  const frame = page.locator('.node[data-id="f"]');
  const arrow = page.locator('#connections g.conn path.line');
  await expect(arrow).toHaveCount(1);
  const eb = await frame.locator('.edge-e').boundingBox();
  const from = { x: eb.x + eb.width / 2, y: eb.y + eb.height / 2 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 150, from.y, { steps: 8 });
  const fb = await frame.boundingBox();
  const ab = await arrow.boundingBox();
  await page.mouse.up();
  expect(Math.abs(ab.x - (fb.x + fb.width))).toBeLessThanOrEqual(12);   // starts at the new edge
});

// CODE-REVIEW 10.5: Fit had no MIN_ZOOM floor, so a spread-out board fit to
// ~2% and the next zoom-out (clamped to 10%) jumped five times closer.
test('Fit never zooms below the minimum, so zoom-out never zooms in', { tag: '@nav' }, async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('whiteboard', JSON.stringify({
      schema: 1, version: 1, viewport: { x: 0, y: 0, zoom: 1 },
      cards: {
        a: { x: 0, y: 0, title: 'A', body: '' },
        b: { x: 60000, y: 30000, title: 'B', body: '' },
      },
      connections: {}, iframes: {},
    }));
  });
  await page.reload();
  const zoom = async () => parseInt(await page.locator('#zoomReset').textContent(), 10);
  await page.click('#zoomFit');
  await expect(page.locator('#zoomReset')).toHaveText('10%');
  await page.click('#zoomOut');
  expect(await zoom()).toBe(10);
});

// CODE-REVIEW 11.4: getNode read board.cards[id] off a plain object, so a link
// to `constructor` found Object and counted as present: never marked broken,
// and clicking it did nothing at all.
test('a link to a built-in name like constructor is marked broken', { tag: '@cards' }, async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('whiteboard', JSON.stringify({
      schema: 1, version: 1, viewport: { x: 0, y: 0, zoom: 1 },
      cards: { a: { x: 200, y: 200, title: 'A',
        body: 'see <a class="node-link" data-node="constructor" href="#node=constructor">it</a>' } },
      connections: {}, iframes: {},
    }));
  });
  await page.reload();
  const link = page.locator('.node[data-id="a"] .card-body a.node-link');
  await expect(link).toHaveClass(/link-broken/);
  await link.click();
  await expect(page.locator('#link-notice .notice-text')).toHaveText('The item this links to was deleted.');
});

// CODE-REVIEW 11.5: deepLinkNodeId matched `#node=` in ANY URL, so an outside
// web link with that fragment was marked deleted and never opened.
test('a web link to another site with #node= stays a web link', { tag: '@cards' }, async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('whiteboard', JSON.stringify({
      schema: 1, version: 1, viewport: { x: 0, y: 0, zoom: 1 },
      cards: { a: { x: 200, y: 200, title: 'A',
        body: 'see <a href="https://example.com/docs#node=intro">docs</a>' } },
      connections: {}, iframes: {},
    }));
  });
  await page.reload();
  await page.evaluate(() => { window.open = (u) => { window.__opened = u; return null; }; });   // stay offline
  const link = page.locator('.node[data-id="a"] .card-body a');
  await expect(link).toHaveCount(1);
  await expect(link).not.toHaveClass(/link-broken/);
  await link.click();
  expect(await page.evaluate(() => window.__opened)).toBe('https://example.com/docs#node=intro');
  await expect(page.locator('#link-notice')).toBeHidden();
});

// `/` and `/index.html` are one page. The same-page check compared paths
// letter for letter, so a Copy-ID link written at one opened the app in a new
// tab at the other instead of jumping to its item.
test('a deep link works whether the page is / or /index.html', { tag: '@nav' }, async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(() => {
    const o = location.origin;
    localStorage.setItem('whiteboard', JSON.stringify({
      schema: 1, version: 1, viewport: { x: 0, y: 0, zoom: 1 },
      cards: {
        a: { x: 200, y: 200, title: 'A', body:
          `<a href="${o}/index.html#node=b">long</a> and <a href="${o}/#node=b">short</a>` },
        b: { x: 1400, y: 900, title: 'B', body: '' },
      },
      connections: {}, iframes: {},
    }));
  });
  for (const [path, which] of [['/', 'long'], ['/index.html', 'short']]) {
    await page.goto(path + '#node=a');   // A in view: the last pass framed B
    await page.reload();                 // a hash-only goto doesn't load the seed
    await page.evaluate(() => { window.open = (u) => { window.__opened = u; return null; }; });
    const link = page.locator('.node[data-id="a"] .card-body a', { hasText: which });
    await expect(link).not.toHaveClass(/link-broken/);
    await link.click();
    await expect(page.locator('.node[data-id="b"]')).toHaveClass(/selected/);
    expect(await page.evaluate(() => window.__opened)).toBeUndefined();
  }
  // Copy-ID at /index.html writes the one spelling every page reads
  const b = page.locator('.node[data-id="b"]');
  await b.hover();
  await b.locator('.copy-link').click();
  const origin = await page.evaluate(() => location.origin);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(origin + '/#node=b');
});

// CODE-REVIEW 11.6: sanitizeHtml kept `node-link` and `data-node` whatever the
// href, so shared content could dress an outside URL as a board chip (without
// target/rel), or point the chip and its href at different items.
test('only a #node= link is a board chip, and its target comes from the href', { tag: '@cards' }, async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('whiteboard', JSON.stringify({
      schema: 1, version: 1, viewport: { x: 0, y: 0, zoom: 1 },
      cards: {
        a: { x: 200, y: 200, title: 'A', body:
          '<a class="node-link" data-node="b" href="https://evil.example/">Project plan</a> ' +
          '<a class="node-link" data-node="b" href="#node=c">mixed</a>' },
        b: { x: 600, y: 200, title: 'B', body: '' },
        c: { x: 600, y: 500, title: 'C', body: '' },
      },
      connections: {}, iframes: {},
    }));
  });
  await page.reload();
  const body = page.locator('.node[data-id="a"] .card-body');
  const fake = body.locator('a', { hasText: 'Project plan' });
  await expect(fake).not.toHaveClass(/node-link/);
  await expect(fake).toHaveAttribute('target', '_blank');
  await expect(fake).toHaveAttribute('rel', /noopener/);
  await expect(fake).not.toHaveAttribute('data-node', /.*/);
  await expect(body.locator('a', { hasText: 'mixed' })).toHaveAttribute('data-node', 'c');
});

// CODE-REVIEW 11.7: BOOT was an unguarded run of calls, so one throw skipped
// everything after it — hash links, Drive sync, the offline shell — silently.
// The fault goes in a step that draws no cards (the board list): a card that
// throws is now caught per card (drawNodeSafely), so it would never reach a
// boot step and this test would pass without the step guard it exists for.
test('a startup step that throws does not stop the rest of startup', { tag: '@boards' }, async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('whiteboard', JSON.stringify({
      schema: 1, version: 1, viewport: { x: 0, y: 0, zoom: 1 },
      cards: {
        a: { x: 200, y: 200, title: 'A', body: '' },
        b: { x: 600, y: 600, title: 'B', body: '' },
      },
      connections: {}, iframes: {},
    }));
  });
  await page.addInitScript(() => {
    const orig = Node.prototype.appendChild;
    let thrown = false;
    Node.prototype.appendChild = function (child) {
      if (!thrown && child && child.classList && child.classList.contains('board-row')) {
        thrown = true;
        throw new Error('simulated startup failure');
      }
      return orig.call(this, child);
    };
  });
  await page.reload();
  await expect(page.locator('#storage-notice')).toBeVisible();
  await expect(page.locator('#storage-notice .notice-text')).toContainText(/couldn’t load/);

  // the steps after the board list still ran: the hash listener is installed
  await page.evaluate(() => { location.hash = '#node=b'; });
  await expect(page.locator('.node[data-id="b"]')).toHaveClass(/selected/);

  // and editing works end to end: a new card saves and undoes away
  const stored = () => page.evaluate(() => {
    const raw = localStorage.getItem('whiteboard:board:' + localStorage.getItem('whiteboard:current'));
    return Object.keys(JSON.parse(raw).cards).length;
  });
  await page.click('#addCard');
  await page.keyboard.press('Escape');
  await expect(page.locator('#saveState')).toHaveText('saved');
  expect(await stored()).toBe(3);
  await page.click('#undoBtn');
  await expect(page.locator('#saveState')).toHaveText('saved');
  expect(await stored()).toBe(2);
});

// Follow-up to 11.7: one card that throws while drawing stopped the render
// loop, hiding every card after it — and, off screen, the hydration that Fit,
// search and Tab run first. Each node now draws on its own.
const throwOnceDrawing = (page, badId) => page.addInitScript((bad) => {
  const orig = Node.prototype.appendChild;
  let thrown = false;
  Node.prototype.appendChild = function (child) {
    if (!thrown && child && child.dataset && child.dataset.id === bad) {
      thrown = true;
      throw new Error('simulated bad record');
    }
    return orig.call(this, child);
  };
}, badId);
const seedCards = (page, cards) => page.evaluate((c) => {
  localStorage.setItem('whiteboard', JSON.stringify({
    schema: 1, version: 1, viewport: { x: 0, y: 0, zoom: 1 }, cards: c, connections: {}, iframes: {},
  }));
}, cards);

test('a card that fails to draw does not hide the cards after it', { tag: '@boards' }, async ({ page }) => {
  await seedCards(page, {
    a: { x: 200, y: 200, title: 'A', body: '' },
    bad: { x: 400, y: 200, title: 'Bad', body: '' },
    b: { x: 600, y: 400, title: 'B', body: '' },
  });
  await throwOnceDrawing(page, 'bad');
  await page.reload();
  await expect(page.locator('.node[data-id="b"]')).toHaveCount(1);
  await expect(page.locator('#storage-notice .notice-text')).toContainText(/couldn’t load/);
  await page.evaluate(() => { location.hash = '#node=b'; });
  await expect(page.locator('.node[data-id="b"]')).toHaveClass(/selected/);
});

test('an off-screen card that fails to draw does not stop the rest drawing', { tag: '@boards' }, async ({ page }) => {
  await seedCards(page, {
    a: { x: 200, y: 200, title: 'A', body: '' },
    far1: { x: 20000, y: 20000, title: 'F1', body: '' },
    bad: { x: 20300, y: 20000, title: 'Bad', body: '' },
    far2: { x: 20600, y: 20000, title: 'F2', body: '' },
  });
  await throwOnceDrawing(page, 'bad');
  await page.reload();
  await page.click('#zoomFit');                       // draws every remaining card
  await expect(page.locator('.node[data-id="far1"]')).toHaveCount(1);
  await expect(page.locator('.node[data-id="far2"]')).toHaveCount(1);
  await expect(page.locator('#storage-notice .notice-text')).toContainText(/couldn’t load/);
});

// A failure AFTER the card joined the page (its body is filled last) left an
// empty, editable card behind — and typing in it saved over the real body.
test('a card that fails partway through drawing leaves nothing on the board', { tag: '@boards' }, async ({ page }) => {
  await seedCards(page, {
    a: { x: 200, y: 200, title: 'A', body: '' },
    bad: { x: 400, y: 200, title: 'Bad', body: 'keep BOOM this' },
  });
  await page.addInitScript(() => {
    const parse = DOMParser.prototype.parseFromString;
    DOMParser.prototype.parseFromString = function (s, t) {
      if (String(s).includes('BOOM')) throw new Error('simulated bad body');
      return parse.call(this, s, t);
    };
  });
  await page.reload();
  await expect(page.locator('.node[data-id="a"]')).toHaveCount(1);
  await expect(page.locator('#storage-notice .notice-text')).toContainText(/couldn’t load/);
  await expect(page.locator('.node[data-id="bad"]')).toHaveCount(0);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem(
    'whiteboard:board:' + localStorage.getItem('whiteboard:current'))).cards.bad.body)).toBe('keep BOOM this');
});
