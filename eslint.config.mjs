// Lint is the split's safety net: once code lives in separate modules, a
// missing import is a ReferenceError only on the path that touches it, and
// the suite can't promise to walk every path. `no-undef` finds them all.
// Formatting rules are deliberately absent — see ARCHITECTURE.md → Conventions.
import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/', 'test-results/', 'playwright-report/'] },
  js.configs.recommended,
  {
    rules: {
      // `catch (e) {}` and `const { viewport, ...rest } = b` are the idioms
      // here for "ignore this"; renaming them all would be churn.
      'no-unused-vars': ['error', { caughtErrors: 'none', ignoreRestSiblings: true }],
    },
  },
  {
    files: ['src/**/*.js'],
    languageOptions: {
      sourceType: 'module',
      globals: {
        ...globals.browser,
        // Injected by Google's scripts, which load only after the user opts
        // into Drive — present at the call sites, never at import time.
        google: 'readonly',
        gapi: 'readonly',
      },
    },
  },
  {
    files: ['sw.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.serviceworker } },
  },
  {
    files: ['config.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser } },
  },
  {
    // Node files whose callbacks also run in the page (page.evaluate), so
    // they see both sets of globals.
    files: ['tests/**/*.js', 'tools/bench-commit.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  {
    files: ['tools/**/*.js', 'eslint.config.mjs', 'playwright.config.js'],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    files: ['tools/**/*.js', 'playwright.config.js'],
    languageOptions: { sourceType: 'commonjs' },
  },
];
