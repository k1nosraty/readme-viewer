/*
 * src/print.js — print preview and PDF export document builder.
 *
 * Builds self-contained print-ready HTML and @page rules for the live print preview
 * sheet, native/browser printing, and PDF export with zero external dependencies.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./export.js'));
  else { root.RV = root.RV || {}; root.RV.Print = factory(root.RV.Export); }
}(typeof self !== 'undefined' ? self : this, function (Exporter) {
  'use strict';

  var PAPERS = {
    a4: { css: 'A4', widthMm: 210, heightMm: 297 },
    letter: { css: 'letter', widthMm: 215.9, heightMm: 279.4 },
    legal: { css: 'legal', widthMm: 215.9, heightMm: 355.6 }
  };

  var MARGINS = {
    compact: 10,
    normal: 15,
    wide: 22
  };

  var DEFAULTS = {
    paper: 'a4',
    orientation: 'portrait',
    margins: 'normal',
    theme: 'light',
    scale: 100,
    includeHeader: true,
    showLinks: false
  };

  function escHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function normalizeOptions(raw) {
    var src = raw && typeof raw === 'object' ? raw : {};
    var paper = Object.prototype.hasOwnProperty.call(PAPERS, src.paper) ? src.paper : DEFAULTS.paper;
    var orientation = src.orientation === 'landscape' ? 'landscape' : 'portrait';
    var margins = Object.prototype.hasOwnProperty.call(MARGINS, src.margins) ? src.margins : DEFAULTS.margins;
    var theme = src.theme === 'current' ? 'current' : 'light';
    var scaleNum = Number(src.scale);
    var scale = Number.isFinite(scaleNum) ? Math.max(70, Math.min(130, Math.round(scaleNum))) : DEFAULTS.scale;
    return {
      paper: paper,
      orientation: orientation,
      margins: margins,
      theme: theme,
      scale: scale,
      includeHeader: src.includeHeader !== false,
      showLinks: src.showLinks === true
    };
  }

  function dimensionsMm(raw) {
    var opts = normalizeOptions(raw);
    var spec = PAPERS[opts.paper];
    var widthMm = opts.orientation === 'landscape' ? spec.heightMm : spec.widthMm;
    var heightMm = opts.orientation === 'landscape' ? spec.widthMm : spec.heightMm;
    var marginMm = MARGINS[opts.margins];
    return {
      paper: opts.paper,
      cssPaper: spec.css,
      orientation: opts.orientation,
      widthMm: widthMm,
      heightMm: heightMm,
      marginMm: marginMm,
      innerWidthMm: Math.max(40, widthMm - marginMm * 2),
      innerHeightMm: Math.max(40, heightMm - marginMm * 2)
    };
  }

  function resolveTheme(opts, appTheme) {
    var normalized = normalizeOptions(opts);
    if (normalized.theme === 'current' && appTheme === 'dark') return 'dark';
    return 'light';
  }

  function suggestedPdfBaseName(title) {
    var base = String(title || 'README')
      .replace(/\.[^.\\/]+$/, '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return base || 'README';
  }

  function suggestedPdfName(title) {
    return suggestedPdfBaseName(title) + '.pdf';
  }

  function formatDate(date, locale) {
    var value = date instanceof Date ? date : new Date();
    try {
      return new Intl.DateTimeFormat(locale || undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      }).format(value);
    } catch (e) {
      return value.toISOString().slice(0, 10);
    }
  }

  function buildHeaderHtml(title, dateLabel, dir) {
    return '<header class="print-doc-header" dir="' + escHtml(dir || 'auto') + '">' +
      '<span class="print-doc-title">' + escHtml(title || 'README') + '</span>' +
      (dateLabel ? '<span class="print-doc-date">' + escHtml(dateLabel) + '</span>' : '') +
      '</header>';
  }

  function buildPrintCss(raw, appTheme, mode) {
    var opts = normalizeOptions(raw);
    var dim = dimensionsMm(opts);
    var theme = resolveTheme(opts, appTheme);
    var dark = theme === 'dark';
    var fontPx = (16 * opts.scale / 100).toFixed(2);
    var previewPadPct = (dim.marginMm / dim.widthMm * 100).toFixed(2);
    var rules = [
      '@page { size: ' + dim.cssPaper + ' ' + dim.orientation + '; margin: ' + dim.marginMm + 'mm; }',
      'html, body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }',
      'body { font-size: ' + fontPx + 'px; }',
      mode === 'preview'
        ? 'body { display: block; margin: 0; padding: ' + previewPadPct + '%; }'
        : 'body { display: block; margin: 0; padding: 0; }',
      'main.markdown-body { max-width: none; width: 100%; }',
      '.print-doc-header { display: flex; align-items: baseline; justify-content: space-between; gap: 16px;' +
        ' padding-bottom: 10px; margin-bottom: 18px; border-bottom: 1px solid ' + (dark ? '#3d444d' : '#d1d9e0') + ';' +
        ' font-size: .82em; color: ' + (dark ? '#9198a1' : '#59636e') + '; }',
      '.print-doc-title { font-weight: 600; color: ' + (dark ? '#e6edf3' : '#1f2328') + '; overflow-wrap: anywhere; }',
      '.print-doc-date { white-space: nowrap; flex-shrink: 0; }',
      'h1, h2, h3, h4, h5, h6 { break-after: avoid; page-break-after: avoid; }',
      'p, li { orphans: 3; widows: 3; }',
      'pre, blockquote, .markdown-alert, .diagram-rendered, .code-block, figure, tr, img { break-inside: avoid; page-break-inside: avoid; }',
      'pre, pre code, .code-line { white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; }',
      'pre { overflow: visible; }',
      '.table-wrap { width: 100%; overflow: visible; }',
      'table { display: table; width: 100%; max-width: 100%; table-layout: auto; }',
      'th, td { overflow-wrap: anywhere; }',
      '.diagram-figure svg, .diagram-figure img { max-width: 100%; height: auto; }'
    ];
    if (opts.showLinks) {
      rules.push(
        'a[href^="http://"]::after, a[href^="https://"]::after {' +
        ' content: " (" attr(href) ")"; font-size: .82em; color: ' + (dark ? '#9198a1' : '#59636e') + ';' +
        ' word-break: break-all; }'
      );
    }
    return rules.join('\n');
  }

  /**
   * Build a full standalone HTML document for the live Print Preview iframe.
   */
  function buildPreviewDocument(doc, options, mode) {
    var opts = normalizeOptions(options);
    var theme = resolveTheme(opts, doc && doc.theme);
    var dir = doc && (doc.dir === 'rtl' || doc.dir === 'ltr') ? doc.dir : 'auto';
    var title = (doc && doc.title) || 'README';
    var header = opts.includeHeader ? buildHeaderHtml(title, formatDate(doc && doc.date, doc && doc.locale), dir) : '';
    var printCss = buildPrintCss(opts, doc && doc.theme, mode === 'print' ? 'print' : 'preview');
    return Exporter.build({
      title: title,
      html: header + String((doc && doc.html) || ''),
      structured: !!(doc && doc.structured),
      fontCss: String((doc && doc.fontCss) || '') + '\n' + printCss,
      theme: theme,
      lang: (doc && doc.lang) || 'en',
      dir: dir
    });
  }

  /**
   * Build scoped CSS + inner HTML for direct window.print() via #printSurface.
   */
  function buildPrintSurface(doc, options) {
    var opts = normalizeOptions(options);
    var dim = dimensionsMm(opts);
    var theme = resolveTheme(opts, doc && doc.theme);
    var dark = theme === 'dark';
    var dir = doc && (doc.dir === 'rtl' || doc.dir === 'ltr') ? doc.dir : 'auto';
    var title = (doc && doc.title) || 'README';
    var header = opts.includeHeader ? buildHeaderHtml(title, formatDate(doc && doc.date, doc && doc.locale), dir) : '';
    var fontPx = (16 * opts.scale / 100).toFixed(2);
    var pageCss = [
      '@page { size: ' + dim.cssPaper + ' ' + dim.orientation + '; margin: ' + dim.marginMm + 'mm; }',
      '@media print {',
      '  html[data-rv-printing="1"], html[data-rv-printing="1"] body {',
      '    background: ' + (dark ? '#0d1117' : '#ffffff') + ' !important;',
      '    color: ' + (dark ? '#e6edf3' : '#1f2328') + ' !important;',
      '    -webkit-print-color-adjust: exact; print-color-adjust: exact;',
      '  }',
      '  html[data-rv-printing="1"] #printSurface {',
      '    display: block !important;',
      '    font-size: ' + fontPx + 'px !important;',
      '    background: ' + (dark ? '#0d1117' : '#ffffff') + ' !important;',
      '    color: ' + (dark ? '#e6edf3' : '#1f2328') + ' !important;',
      '  }',
      '  html[data-rv-printing="1"] #printSurface > * { max-inline-size: none !important; margin-inline: 0; }',
      '  html[data-rv-printing="1"] #printSurface .print-doc-header {',
      '    display: flex; align-items: baseline; justify-content: space-between; gap: 16px;',
      '    padding-bottom: 10px; margin-bottom: 18px; border-bottom: 1px solid ' + (dark ? '#3d444d' : '#d1d9e0') + ';',
      '    font-size: .82em; color: ' + (dark ? '#9198a1' : '#59636e') + ';',
      '  }',
      '  html[data-rv-printing="1"] #printSurface .print-doc-title { font-weight: 600; color: ' + (dark ? '#e6edf3' : '#1f2328') + '; overflow-wrap: anywhere; }',
      '  html[data-rv-printing="1"] #printSurface .print-doc-date { white-space: nowrap; flex-shrink: 0; }',
      opts.showLinks
        ? '  html[data-rv-printing="1"] #printSurface a[href^="http://"]::after, html[data-rv-printing="1"] #printSurface a[href^="https://"]::after { content: " (" attr(href) ")"; font-size: .82em; color: ' + (dark ? '#9198a1' : '#59636e') + '; word-break: break-all; }'
        : '',
      '}'
    ].join('\n');
    return {
      theme: theme,
      dir: dir,
      css: pageCss,
      html: header + String((doc && doc.html) || '')
    };
  }

  function estimatePages(contentHeightPx, sheetWidthPx, options) {
    if (!Number.isFinite(contentHeightPx) || !Number.isFinite(sheetWidthPx) || contentHeightPx <= 0 || sheetWidthPx <= 0) {
      return 1;
    }
    var dim = dimensionsMm(options);
    var pageHeightPx = sheetWidthPx * (dim.heightMm / dim.widthMm);
    if (!pageHeightPx) return 1;
    return Math.max(1, Math.ceil((contentHeightPx - 2) / pageHeightPx));
  }

  return {
    PAPERS: PAPERS,
    MARGINS: MARGINS,
    DEFAULTS: DEFAULTS,
    normalizeOptions: normalizeOptions,
    dimensionsMm: dimensionsMm,
    resolveTheme: resolveTheme,
    suggestedPdfBaseName: suggestedPdfBaseName,
    suggestedPdfName: suggestedPdfName,
    buildPrintCss: buildPrintCss,
    buildPreviewDocument: buildPreviewDocument,
    buildPrintSurface: buildPrintSurface,
    estimatePages: estimatePages
  };
}));
