'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const marked = require('../vendor/marked.umd.js');
const Markdown = require('../src/markdown.js');
const Print = require('../src/print.js');
const harness = require('./helpers/dom');

test('GitHub alert starting with inline markup keeps balanced paragraph tags', () => {
  const md = Markdown.create({ marked }, { strings: k => (k === 'alert.note' ? 'Note' : k) });
  md.reset();
  const tokens = md.lexer('> [!NOTE]\n> **Bold** lead and `code`.\n');
  const html = tokens.map(tok => md.renderBlock(tok, tokens.links)).join('');
  assert.match(html, /<div class="markdown-alert markdown-alert-note"><p class="markdown-alert-title">Note<\/p><p><strong>Bold<\/strong> lead and <code>code<\/code>\.<\/p>\s*<\/div>/);
});

test('Print.buildPrintSurface removes reading-width constraints on children', () => {
  const surface = Print.buildPrintSurface({ title: 'README.md', html: '<p>Hello</p>', theme: 'light' }, {});
  assert.match(surface.css, /#printSurface > \* \{ max-inline-size: none !important; margin-inline: 0; \}/);
});

test('Ctrl+Z in Find input does not undo editor, ArrowLeft in Base URL keeps submenu open, and closing background tab keeps active tab', async t => {
  if (!harness.hasDom) { t.skip('jsdom unavailable'); return; }
  const app = await harness.loadApp({ beforeParse(window) { window.TextDecoder = TextDecoder; } });
  t.after(() => app.window.close());
  const { window, document } = app;
  const api = window.RVApp;

  // 1. Ctrl+Z in Find input should not undo editor text
  api.setDoc('first', 'a.md');
  api.el.editor.value = 'second';
  api.el.editor.dispatchEvent(new window.Event('input', { bubbles: true }));
  const findInput = document.getElementById('findInput');
  findInput.focus();
  findInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
  assert.equal(api.el.editor.value, 'second');

  // 2. ArrowLeft in #baseUrl keeps File Settings submenu open
  document.getElementById('brandMark').click();
  document.querySelector('.app-menu-categories [aria-controls="menuFile"]').click();
  document.querySelector('[data-submenu="fileSettingsMenu"]').click();
  assert.equal(document.getElementById('fileSettingsMenu').hidden, false);
  const baseUrl = document.getElementById('baseUrl');
  baseUrl.focus();
  baseUrl.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
  assert.equal(document.getElementById('fileSettingsMenu').hidden, false);

  // 3. Closing a clean background tab keeps the active tab selected
  const tabA = api.listTabs()[0].id;
  const tabB = api.newTab();
  api.setDoc('B doc', 'b.md');
  const tabC = api.newTab();
  api.setDoc('C doc', 'c.md');
  api.switchTab(tabA, true);
  assert.equal(api.state.name, 'a.md');
  await api.closeTab(tabC);
  assert.equal(api.state.name, 'a.md');
  assert.equal(api.listTabs().map(x => x.id).includes(tabB), true);
  assert.deepEqual(app.errors, []);
});
