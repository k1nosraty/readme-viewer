'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const harness = require('./helpers/dom');

async function app(t, native, recent) {
  const storage = new Map(recent ? [['rv.recent', JSON.stringify(recent)]] : []);
  const loaded = await harness.loadApp({ beforeParse(window) {
    window.TextDecoder = TextDecoder;
    Object.defineProperty(window, 'localStorage', { value: {
      getItem: key => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value)
    } });
    if (native) window.RV = { Native: Object.assign({ available: () => true, initialize: async () => {} }, native) };
  } });
  t.after(() => loaded.window.close());
  return Object.assign(loaded, { storage });
}

test('dropped folder records its first document and supports Back and Forward', async t => {
  const { window, document } = await app(t);
  const makeEntry = (name, text) => ({
    name, fullPath: '/repo/' + name, isFile: true,
    file: resolve => resolve({ name, arrayBuffer: async () => new TextEncoder().encode(text).buffer })
  });
  const first = makeEntry('README.md', '[Next](guide.md)');
  const second = makeEntry('guide.md', '# Guide');
  const root = {
    name: 'repo', fullPath: '/repo', isDirectory: true,
    createReader() {
      let sent = false;
      return { readEntries(resolve) {
        const list = sent ? [] : [first, second];
        sent = true;
        resolve(list);
      } };
    },
    getFile(path, options, resolve) { resolve(path === 'guide.md' ? second : first); }
  };
  const drop = new window.Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(drop, 'dataTransfer', { value: {
    types: ['Files'], files: [], items: [{ kind: 'file', webkitGetAsEntry: () => root }]
  } });
  window.dispatchEvent(drop);
  await harness.settle();
  const dropped = window.RVApp.listTabs().filter(tab => tab.hasDocument);
  assert.equal(dropped.map(tab => tab.name).join(','), 'README.md,guide.md');
  window.RVApp.switchTab(dropped[0].id);
  await harness.settle();
  assert.equal(window.RVApp.state.name, 'README.md');
  harness.click(window, document.querySelector('#preview a'));
  await harness.settle();
  assert.equal(window.RVApp.state.name, 'guide.md');
  assert.equal(document.getElementById('btnBack').disabled, false);
  harness.click(window, document.getElementById('btnBack'));
  await harness.settle();
  assert.equal(window.RVApp.state.name, 'README.md');
  assert.equal(document.getElementById('btnForward').disabled, false);
  harness.click(window, document.getElementById('btnForward'));
  await harness.settle();
  assert.equal(window.RVApp.state.name, 'guide.md');
});

test('dropped folder opens every nested README in its own tab', async t => {
  const { window, document } = await app(t);
  const makeEntry = (name, path, text) => ({
    name, fullPath: path, isFile: true,
    file: resolve => resolve({ name, arrayBuffer: async () => new TextEncoder().encode(text).buffer })
  });
  const makeDir = (name, path, children) => ({
    name, fullPath: path, isDirectory: true,
    createReader() {
      let sent = false;
      return { readEntries(resolve) { const list = sent ? [] : children; sent = true; resolve(list); } };
    }
  });
  const rootReadme = makeEntry('README.md', '/repo/README.md', '# Root');
  const source = makeEntry('main.cpp', '/repo/main.cpp', 'int main() {}');
  const config = makeEntry('config.json', '/repo/config.json', '{"ok":true}');
  const photo = makeEntry('photo.png', '/repo/photo.png', 'not text');
  const docsReadme = makeEntry('README.md', '/repo/docs/README.md', '# Docs');
  const deepDoc = makeEntry('deep.md', '/repo/docs/api/v1/deep.md', '# Deep');
  const hiddenReadme = makeEntry('README.md', '/repo/.git/README.md', '# Hidden');
  const ignoredReadme = makeEntry('README.md', '/repo/node_modules/pkg/README.md', '# Ignored');
  const docs = makeDir('docs', '/repo/docs', [
    docsReadme, makeDir('api', '/repo/docs/api', [makeDir('v1', '/repo/docs/api/v1', [deepDoc])])
  ]);
  const root = makeDir('repo', '/repo', [
    rootReadme, source, config, photo,
    makeDir('.git', '/repo/.git', [hiddenReadme]),
    makeDir('node_modules', '/repo/node_modules', [makeDir('pkg', '/repo/node_modules/pkg', [ignoredReadme])]),
    docs
  ]);
  const drop = new window.Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(drop, 'dataTransfer', { value: {
    types: ['Files'], files: [], items: [{ kind: 'file', webkitGetAsEntry: () => root }]
  } });
  window.dispatchEvent(drop);
  await harness.settle(100);
  const tabs = window.RVApp.listTabs().filter(tab => tab.hasDocument);
  assert.equal(tabs.length, 5);
  assert.equal(tabs.map(tab => tab.name).join(','), 'README.md,config.json,main.cpp,README.md,deep.md');
  assert.equal(Array.from(document.querySelectorAll('#documentTabs .document-tab')).map(tab => tab.getAttribute('data-tab-id')).join(','),
    tabs.map(tab => String(tab.id)).join(','));
  assert.equal(window.RVApp.state.name, 'deep.md');
  assert.equal(window.RVApp.state.folder.path, 'docs/api/v1/deep.md');
});

test('native directory links with dots are resolved by the native bridge', async t => {
  const opened = [];
  const { window, document } = await app(t, {
    resolveLocalUrl: href => '/docs/' + href.replace(/\/$/, ''),
    openLink: async path => {
      opened.push(path);
      return { path: path + '/README.md', baseUrl: path + '/', getFile: async () => ({
        name: 'README.md', arrayBuffer: async () => new TextEncoder().encode('# Linked').buffer
      }) };
    }
  });
  for (const href of ['api.v2/', 'api.v2']) {
    window.RVApp.setDoc('[Docs](' + href + ')', 'start.md', { baseUrl: '/docs/' }, {});
    harness.click(window, document.querySelector('#preview a'));
    await harness.settle();
    assert.equal(window.RVApp.state.name, 'README.md');
  }
  assert.deepEqual(opened, ['/docs/api.v2', '/docs/api.v2']);
});

test('find keeps Unicode offsets and treats regular-expression characters literally', async t => {
  const { window, document, errors } = await app(t);
  window.RVApp.setDoc('İx 𐐀 [a.b] aXb', 'unicode.md', null, {});
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'F', ctrlKey: true, shiftKey: true, bubbles: true }));
  const input = document.getElementById('findInput');
  for (const [query, count] of [['x', 2], ['𐐨', 1], ['[a.b]', 1]]) {
    input.value = query;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(document.querySelectorAll('#preview mark.rv-find').length, count, query);
  }
  assert.equal(document.querySelector('#preview mark.rv-find').textContent, '[a.b]');
  assert.deepEqual(errors, []);
});

test('cancelling a recent-file open preserves the recent list and unsaved document', async t => {
  let opened = 0;
  const recent = ['/docs/old.md'];
  const { window, document, storage } = await app(t, {
    openRecent: async () => { opened++; return null; }
  }, recent);
  window.RVApp.setDoc('original', 'current.md', null, {});
  const editor = document.getElementById('editor');
  editor.value = 'unsaved';
  editor.dispatchEvent(new window.Event('input', { bubbles: true }));
  harness.click(window, document.querySelector('#recentList button'));
  await harness.settle(20);
  assert.equal(document.getElementById('confirmModal').hidden, false);
  harness.click(window, document.getElementById('btnConfirmCancel'));
  await harness.settle();
  assert.deepEqual(JSON.parse(storage.get('rv.recent')), recent);
  assert.equal(editor.value, 'unsaved');
  assert.equal(window.RVApp.state.dirty, true);
  assert.equal(opened, 0);
});

test('browser document links always have a secure new-tab fallback', async t => {
  const { window, document } = await app(t);
  for (const folder of [null, { root: {}, path: 'README.md' }]) {
    window.RVApp.setDoc('[Guide](../guide.md#install)', 'README.md', null, {});
    window.RVApp.state.folder = folder;
    window.RVApp.render();
    const link = document.querySelector('#preview a');
    assert.equal(link.getAttribute('target'), '_blank');
    assert.match(link.getAttribute('rel'), /noopener/);
    assert.match(link.getAttribute('rel'), /noreferrer/);
    assert.equal(link.getAttribute('href'), '../guide.md#install');
  }
});

test('OS Open with selects Preview even when the saved layout is Write', async t => {
  let hooks;
  const { window } = await app(t, {
    initialize: async options => { hooks = options; },
    openPath: async () => ({ path: '/docs/open.md', getFile: async () => ({
      name: 'open.md', arrayBuffer: async () => new TextEncoder().encode('# Open').buffer
    }) })
  });
  window.RVApp.setMode('write');
  assert.equal(await hooks.openPath('/docs/open.md'), true);
  assert.equal(window.RVApp.state.mode, 'preview');
  assert.equal(window.RVApp.state.name, 'open.md');
});

test('Unicode footnotes and every return link scroll to their actual targets', async t => {
  const { window, document, errors } = await app(t);
  window.RVApp.setDoc('One[^یادداشت] two[^یادداشت].\n\n[^یادداشت]: Note', 'notes.md', null, {});
  for (const link of document.querySelectorAll('#preview .footnote-ref a, #preview .footnote-back')) {
    const target = document.getElementById(decodeURIComponent(link.getAttribute('href').slice(1)));
    assert.ok(target);
    let scrolled = false;
    target.scrollIntoView = () => { scrolled = true; };
    harness.click(window, link);
    assert.equal(scrolled, true);
  }
  assert.deepEqual(errors, []);
});
