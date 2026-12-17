'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Print = require('../src/print.js');
const harness = require('./helpers/dom');

test('Print.normalizeOptions validates paper, orientation, margins, theme and scale', () => {
  assert.deepEqual(Print.normalizeOptions(), Print.DEFAULTS);
  const custom = Print.normalizeOptions({
    paper: 'letter',
    orientation: 'landscape',
    margins: 'wide',
    theme: 'current',
    scale: 250,
    includeHeader: false,
    showLinks: true
  });
  assert.equal(custom.paper, 'letter');
  assert.equal(custom.orientation, 'landscape');
  assert.equal(custom.margins, 'wide');
  assert.equal(custom.theme, 'current');
  assert.equal(custom.scale, 130);
  assert.equal(custom.includeHeader, false);
  assert.equal(custom.showLinks, true);

  const fallback = Print.normalizeOptions({ paper: 'unknown', margins: 'huge', scale: 10 });
  assert.equal(fallback.paper, 'a4');
  assert.equal(fallback.margins, 'normal');
  assert.equal(fallback.scale, 70);
});

test('Print.dimensionsMm swaps width and height for landscape and computes inner area', () => {
  const portrait = Print.dimensionsMm({ paper: 'a4', orientation: 'portrait', margins: 'normal' });
  assert.equal(portrait.widthMm, 210);
  assert.equal(portrait.heightMm, 297);
  assert.equal(portrait.innerWidthMm, 180);
  assert.equal(portrait.innerHeightMm, 267);

  const landscape = Print.dimensionsMm({ paper: 'a4', orientation: 'landscape', margins: 'compact' });
  assert.equal(landscape.widthMm, 297);
  assert.equal(landscape.heightMm, 210);
  assert.equal(landscape.marginMm, 10);
});

test('Print.suggestedPdfName strips extensions and sanitizes unsafe filename characters', () => {
  assert.equal(Print.suggestedPdfName('README.md'), 'README.pdf');
  assert.equal(Print.suggestedPdfName('release:notes/v2.markdown'), 'release notes v2.pdf');
  assert.equal(Print.suggestedPdfName(''), 'README.pdf');
  assert.equal(Print.suggestedPdfBaseName('guide.md'), 'guide');
});

test('Print.buildPreviewDocument builds standalone print HTML with @page, header, links and escapes title', () => {
  const html = Print.buildPreviewDocument({
    title: '<script>x</script>.md',
    html: '<p>Hello <a href="https://example.com">link</a></p>',
    theme: 'dark',
    dir: 'rtl',
    lang: 'fa',
    date: new Date('2026-05-01T00:00:00Z')
  }, {
    paper: 'letter',
    orientation: 'landscape',
    margins: 'wide',
    theme: 'light',
    scale: 110,
    includeHeader: true,
    showLinks: true
  });
  assert.match(html, /@page\s*\{\s*size:\s*letter landscape;\s*margin:\s*22mm;\s*\}/);
  assert.match(html, /data-theme="light"/);
  assert.match(html, /dir="rtl"/);
  assert.match(html, /print-doc-header/);
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;\.md/);
  assert.match(html, /a\[href\^="https:\/\/"\]::after/);
  assert.doesNotMatch(html, /min-height:\s*\d+(?:\.\d+)?mm/);
  assert.doesNotMatch(html, /<script>/);
});

test('Print.estimatePages calculates sheet count from content height and aspect ratio', () => {
  assert.equal(Print.estimatePages(0, 600, { paper: 'a4' }), 1);
  assert.equal(Print.estimatePages(800, 600, { paper: 'a4', orientation: 'portrait' }), 1);
  assert.equal(Print.estimatePages(1800, 600, { paper: 'a4', orientation: 'portrait' }), 3);
});

test('Print Preview modal opens via Ctrl+P and File -> Export as PDF, updates live and cleans up on print', async t => {
  if (!harness.hasDom) { t.skip('jsdom unavailable'); return; }
  const app = await harness.loadApp({ beforeParse(window) { window.TextDecoder = TextDecoder; } });
  t.after(() => app.window.close());
  const { window, document } = app;
  const api = window.RVApp;

  // Disabled when empty
  assert.equal(document.getElementById('btnPrint').disabled, true);
  assert.equal(document.getElementById('printPreviewModal').hidden, true);

  // Open a document
  api.setDoc('# Release Guide\n\n- [x] Ready\n\nSee [site](https://example.com).', 'guide.md');
  await harness.settle(60);
  assert.equal(document.getElementById('btnPrint').disabled, false);

  // Open Print Preview via Ctrl+P
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true, cancelable: true }));
  await harness.settle(60);
  const modal = document.getElementById('printPreviewModal');
  const frame = document.getElementById('printPreviewFrame');
  assert.equal(modal.hidden, false);
  assert.match(frame.srcdoc, /Release Guide/);
  assert.match(frame.srcdoc, /checked=""/);
  assert.match(frame.srcdoc, /@page\s*\{\s*size:\s*A4 portrait;\s*margin:\s*15mm;\s*\}/);

  // Change orientation and show links -> updates preview live
  const orientation = document.getElementById('printOrientation');
  orientation.value = 'landscape';
  orientation.dispatchEvent(new window.Event('change', { bubbles: true }));
  const showLinks = document.getElementById('printShowLinks');
  showLinks.checked = true;
  showLinks.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.match(frame.srcdoc, /@page\s*\{\s*size:\s*A4 landscape;\s*margin:\s*15mm;\s*\}/);
  assert.match(frame.srcdoc, /a\[href\^="https:\/\/"\]::after/);

  // Execute Print -> prepares print surface, calls window.print(), cleans up on afterprint
  let printCalls = 0;
  let titleDuringPrint = '';
  window.print = () => {
    printCalls++;
    titleDuringPrint = document.title;
    assert.equal(document.documentElement.getAttribute('data-rv-printing'), '1');
    assert.equal(document.getElementById('printSurface').hidden, false);
    assert.ok(document.getElementById('printPageStyle'));
  };
  document.getElementById('btnPrintNow').click();
  await harness.settle(40);
  assert.equal(printCalls, 1);
  window.dispatchEvent(new window.Event('afterprint'));
  assert.equal(document.documentElement.getAttribute('data-rv-printing'), null);
  assert.equal(document.getElementById('printSurface').hidden, true);
  assert.equal(document.getElementById('printPageStyle'), null);

  // Escape closes Print Preview and clears preview iframe
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(modal.hidden, true);
  assert.equal(frame.srcdoc, '');

  // Dark app + Light ink-saving print temporarily applies light theme & syntax CSS, then restores dark on afterprint
  document.getElementById('btnTheme').click();
  assert.equal(document.documentElement.getAttribute('data-theme'), 'dark');
  document.getElementById('btnPrint').click();
  await harness.settle(60);
  let themeDuringPrint = '';
  let hljsLightDisabledDuringPrint = true;
  window.print = () => {
    printCalls++;
    titleDuringPrint = document.title;
    themeDuringPrint = document.documentElement.getAttribute('data-theme');
    hljsLightDisabledDuringPrint = document.getElementById('hljsLight').disabled;
  };
  document.getElementById('btnPrintNow').click();
  await harness.settle(40);
  assert.equal(themeDuringPrint, 'light');
  assert.equal(hljsLightDisabledDuringPrint, false);
  window.dispatchEvent(new window.Event('afterprint'));
  assert.equal(document.documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(document.getElementById('hljsLight').disabled, true);
  document.getElementById('btnPrintCancel').click();
  document.getElementById('btnTheme').click();

  // Open via File -> Export as PDF…
  document.getElementById('brandMark').click();
  document.querySelector('[data-shell-action="exportPdf"]').click();
  await harness.settle(60);
  assert.equal(modal.hidden, false);
  assert.equal(document.getElementById('btnPrintPdf').classList.contains('btn-primary'), true);
  assert.equal(document.getElementById('printPreviewTitle').textContent, 'Export as PDF');

  // Execute Export as PDF -> sets clean PDF base title for dialog, then restores on afterprint
  const titleBefore = document.title;
  document.getElementById('btnPrintPdf').click();
  await harness.settle(40);
  assert.equal(printCalls, 3);
  assert.equal(titleDuringPrint, 'guide');
  window.dispatchEvent(new window.Event('afterprint'));
  assert.equal(document.title, titleBefore);

  // Native exportPdf hook is used when available
  let nativePdfArgs = null;
  window.RV.Native = Object.assign({}, window.RV.Native, {
    exportPdf: async (htmlDoc, pdfName, opts) => {
      nativePdfArgs = { htmlDoc, pdfName, opts };
      return true;
    }
  });
  document.getElementById('btnPrintPdf').click();
  await harness.settle(40);
  assert.equal(printCalls, 3, 'native exportPdf should bypass window.print');
  assert.equal(nativePdfArgs.pdfName, 'guide.pdf');
  assert.match(nativePdfArgs.htmlDoc, /Release Guide/);

  assert.deepEqual(app.errors, []);
});
