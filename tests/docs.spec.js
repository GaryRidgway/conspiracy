// ════════════════════════════════════════════════════════════════════════
//  DOCS
//  MAP.md and the ARCHITECTURE.md contents are generated from src/, and a
//  generated file nobody regenerates is worse than none — it sends readers
//  confidently to the wrong place. The freshness check rides this suite
//  because the suite already gates every commit, whereas a git or editor
//  hook only fires on machines where someone installed it.
//
//  These tests need no browser; they read the repo off disk.
// ════════════════════════════════════════════════════════════════════════
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

// The repo root is where playwright.config.js sits. Asking the runner beats
// __dirname (only defined because specs are transpiled to CJS) or
// process.cwd() (whatever directory npm happened to be invoked from). NB
// config.rootDir is the testDir, not the repo root — configFile is the anchor.
const root = () => path.dirname(test.info().config.configFile);
const read = (f) => readFileSync(path.join(root(), f), 'utf8');

// No module may grow past this. The app was once one 10,000-line file, and it
// got there one reasonable addition at a time; the ceiling makes the next
// split a decision with a diff attached instead of something discovered
// later. Raising it is a fine outcome — doing it silently is not.
const MAX_MODULE_LINES = 1_000;

const modules = (dir = 'src') =>
  readdirSync(path.join(root(), dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? modules(`${dir}/${e.name}`) : e.name.endsWith('.js') ? [`${dir}/${e.name}`] : []);

test('MAP.md and the ARCHITECTURE.md contents are up to date', { tag: '@docs' }, () => {
  let out;
  try {
    out = execFileSync('node', ['tools/build-map.js', '--check'], {
      cwd: root(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    // surface the generator's own message — it names the stale files and the fix
    throw new Error(`${err.stdout || ''}${err.stderr || ''}`.trim() || String(err), { cause: err });
  }
  expect(out).toContain('current');
});

test(`every module in src/ stays under ${MAX_MODULE_LINES.toLocaleString()} lines`, { tag: '@docs' }, () => {
  for (const f of modules()) {
    const lines = read(f).split('\n').length;
    expect(
      lines,
      `${f} is ${lines.toLocaleString()} lines. Either split a section out, or raise ` +
        `MAX_MODULE_LINES here on purpose — the point is that crossing this is a decision.`
    ).toBeLessThanOrEqual(MAX_MODULE_LINES);
  }
});

// Lint rides the suite for the same reason the map check does. Its job here
// is `no-undef`: across modules, a missing import is a ReferenceError only on
// the code path that touches it, which no test suite can promise to walk.
test('eslint passes', { tag: '@docs' }, () => {
  try {
    execFileSync(path.join(root(), 'node_modules/.bin/eslint'), ['.'], {
      cwd: root(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    throw new Error(`${err.stdout || ''}${err.stderr || ''}`.trim() || String(err), { cause: err });
  }
});

test('every ARCHITECTURE.md contents entry points at a real heading', { tag: '@docs' }, () => {
  const md = read('ARCHITECTURE.md');
  const toc = md.slice(md.indexOf('<!-- toc:start -->'), md.indexOf('<!-- toc:end -->'));
  const labels = [...toc.matchAll(/^\s*- \[(.+?)\]\(#/gm)].map((m) => m[1]);
  expect(labels.length).toBeGreaterThan(10);

  // compare on label text with code ticks stripped, the same way the TOC renders it
  const bodyHeadings = new Set(
    [...md.matchAll(/^#{2,3} +(.+?)\s*$/gm)].map((m) => m[1].replace(/`/g, ''))
  );
  for (const label of labels) expect(bodyHeadings).toContain(label);
});
