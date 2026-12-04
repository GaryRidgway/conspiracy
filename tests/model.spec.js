// ════════════════════════════════════════════════════════════════════════
//  MODEL
//  src/model/ is the app's pure logic, and "pure" is a promise other code
//  leans on: these modules import nothing from the app, touch no app state
//  and do nothing when imported. Loading them here, in Node with no page and
//  no DOM, is what keeps that true — a module that reached for `document` or
//  `state` at import would fail this file before any assertion runs.
//
//  The merge's behaviour is covered in depth through the page
//  (window.__wb_mergeBoards); these are the cases that only need the data.
// ════════════════════════════════════════════════════════════════════════
import { test, expect } from '@playwright/test';
import {
  blankBoard, normalizeBoard, contentForStore, schemaTooNew, SCHEMA_VERSION,
} from '../src/model/board.js';
import { mergeBoards, valueEqual } from '../src/model/merge.js';

test('a normalized board keeps fields this build has never heard of', { tag: '@model' }, () => {
  const b = normalizeBoard({ cards: { c_1: { x: 1, y: 2 } }, future: { keep: true } });
  expect(b.cards.c_1).toEqual({ x: 1, y: 2 });
  expect(b.future).toEqual({ keep: true });
  expect(b.schema).toBe(SCHEMA_VERSION);
});

test('what goes to storage never carries the viewport', { tag: '@model' }, () => {
  const stored = contentForStore({ ...blankBoard(), viewport: { x: 5, y: 5, zoom: 2 } });
  expect(stored).not.toHaveProperty('viewport');
  expect(JSON.parse(JSON.stringify(stored))).toEqual(stored);   // JSON round-trip safe
});

test('only a higher schema counts as too new', { tag: '@model' }, () => {
  expect(schemaTooNew({ schema: SCHEMA_VERSION })).toBe(false);
  expect(schemaTooNew({ schema: SCHEMA_VERSION + 1 })).toBe(true);
  expect(schemaTooNew(null)).toBe(false);
});

test('values compare by value, one level of nesting deep and beyond', { tag: '@model' }, () => {
  expect(valueEqual({ a: 1, n: { t: 'x' } }, { a: 1, n: { t: 'x' } })).toBe(true);
  expect(valueEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false);
});

test('non-overlapping edits from both sides both survive the merge', { tag: '@model' }, () => {
  const base = { ...blankBoard(), cards: { c_1: { x: 0, y: 0, title: 'a' } } };
  const local = { ...blankBoard(), cards: { c_1: { x: 10, y: 0, title: 'a' } } };
  const remote = { ...blankBoard(), cards: { c_1: { x: 0, y: 0, title: 'b' } } };
  const { merged, conflicts } = mergeBoards(base, local, remote);
  expect(conflicts).toBe(0);
  expect(merged.cards.c_1).toEqual({ x: 10, y: 0, title: 'b' });
});
