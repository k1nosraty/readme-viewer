/*
 * src/markdown.js — Markdown parsing, rendering and sanitising.
 *
 * Wraps marked + DOMPurify behind a small API the app (and the tests) can use:
 *
 *   var md = RV.Markdown.create(window.marked, window.DOMPurify, { strings: RV.I18n.t });
 *   md.reset();                       // per render pass: slug + checkbox counters
 *   var tokens = md.lexer(source);
 *   var html   = md.renderBlock(tokens[0], tokens.links);   // already sanitised
 *
 * Rendering never touches the DOM and never touches files: it maps Markdown to an HTML string.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else { root.RV = root.RV || {}; root.RV.Markdown = factory(); }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function identity(key) { return key; }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /** Plain text of inline tokens — used for heading slugs and the table of contents. */
  function plainText(tokens) {
    var out = '';
    if (!tokens) return out;
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      switch (t.type) {
        case 'text':
        case 'escape':
        case 'codespan':
          out += t.text || '';
          break;
        case 'html':
          out += (t.text || '').replace(/<[^>]*>/g, ' ');
          break;
        case 'br':
          out += ' ';
          break;
        default:
          if (t.tokens) out += plainText(t.tokens);
          else if (t.text) out += String(t.text).replace(/<[^>]*>/g, ' ');
      }
    }
    return out;
  }

  /** DOMPurify configuration: GitHub-like output, but nothing that can run or spoof the UI. */
  var SANITIZE = {
    USE_PROFILES: { html: true },
    ADD_TAGS: ['input', 'details', 'summary', 'kbd', 'samp', 'figure', 'figcaption',
      'mark', 'ins', 'del', 'picture', 'source'],
    ADD_ATTR: ['target', 'rel', 'align', 'dir', 'lang', 'start', 'checked', 'disabled',
      'type', 'loading', 'decoding', 'data-rv-task', 'data-lang', 'data-copy-code'],
    FORBID_TAGS: ['style', 'form', 'base', 'link', 'meta', 'button', 'iframe', 'object',
      'embed', 'audio', 'video'],
    FORBID_ATTR: ['style'],
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false
  };

  /**
   * @param {Object} deps.marked  marked namespace
   * @param {Object} deps.purify  DOMPurify instance (optional; without it nothing is sanitised,
   *                              which is only useful for string-level tests)
   * @param {Object} [deps.icons]  function (name, size) returning SVG markup
   * @param {Object} [opts.strings] translation function for the few labels we emit
   */
  function create(deps, opts) {
    deps = deps || {};
    opts = opts || {};
    var markedLib = deps.marked;
    var purify = deps.purify || null;
    var icon = typeof deps.icons === 'function' ? deps.icons : function () { return ''; };
    var t = typeof opts.strings === 'function' ? opts.strings : identity;
    if (!markedLib) throw new Error('markdown: marked is required');

    var slugCount = Object.create(null);
    var taskSeq = 0;
    var blockCache = new Map(), previousCache = new Map(), cacheBytes = 0;

    function slugify(text) {
      var base = String(text == null ? '' : text)
        .toLowerCase()
        .trim()
        .replace(/[\u2018\u2019\u201c\u201d\u200b-\u200f\u2026\u00ab\u00bb\u060c\u061b\u061f]/g, '')
        .replace(/[\u2000-\u206F\u2E00-\u2E7F\\'"!#$%&()*+,./:;<=>?@[\]^`{|}~]/g, '')
        .replace(/\s/g, '-');
      if (!base) base = 'section';
      var slug = base;
      while (Object.prototype.hasOwnProperty.call(slugCount, slug)) {
        slug = base + '-' + (++slugCount[base]);
      }
      slugCount[slug] = 0;
      return slug;
    }

    var renderer = {
      /* GitHub alerts: "> [!NOTE]" … rendered as a titled callout, body untouched. */
      blockquote: function (token) {
        var body = this.parser.parse(token.tokens);
        var m = /^<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:<br>)?\s*/i.exec(body);
        if (!m) return '<blockquote>\n' + body + '</blockquote>\n';
        var kind = m[1].toLowerCase();
        var tail = body.slice(m[0].length);
        var rest = /^<\/p>\s*/.test(tail) ? tail.replace(/^<\/p>\s*/, '') : (tail ? '<p>' + tail : '');
        return '<div class="markdown-alert markdown-alert-' + kind + '">' +
          '<p class="markdown-alert-title">' + esc(t('alert.' + kind)) + '</p>' + rest + '</div>\n';
      },

      heading: function (token) {
        var text = plainText(token.tokens);
        var id = 'user-content-' + slugify(text);
        var label = esc(t('heading.anchor', { title: text }));
        return '<h' + token.depth + ' id="' + esc(id) + '">' +
          '<a class="heading-anchor" href="#' + esc(id) + '" aria-label="' + label + '">' +
          icon('hash', 16) +
          '</a>' + this.parser.parseInline(token.tokens) + '</h' + token.depth + '>\n';
      },

      code: function (token) {
        var lang = String(token.lang || '').trim().split(/\s+/)[0].toLowerCase();
        var body = String(token.text == null ? '' : token.text).replace(/\n+$/, '');
        var cls = 'hljs' + (lang ? ' language-' + esc(lang) : '');
        var label = esc(t('action.copy'));
        return '<div class="code-block"' + (lang ? ' data-lang="' + esc(lang) + '"' : '') + '>' +
          '<div class="code-bar">' +
          '<span class="code-lang">' + esc(lang || 'text') + '</span>' +
          '<span class="code-copy" role="button" tabindex="0" data-copy-code aria-label="' + label + '">' +
          icon('copy', 14) +
          '<span class="code-copy-text">' + label + '</span></span>' +
          '</div>' +
          '<pre dir="ltr" tabindex="0" aria-label="' + esc(lang || t('pane.source')) + '"><code class="' + cls + '">' + esc(body) + '</code></pre>' +
          '</div>\n';
      },

      list: function (token) {
        var body = '';
        var hasTask = false;
        var items = token.items || [];
        for (var i = 0; i < items.length; i++) {
          body += this.listitem(items[i]);
          if (items[i].task) hasTask = true;
        }
        var tag = token.ordered ? 'ol' : 'ul';
        var start = token.ordered && token.start !== 1 ? ' start="' + esc(token.start) + '"' : '';
        var cls = hasTask ? ' class="contains-task-list"' : '';
        return '<' + tag + start + cls + '>\n' + body + '</' + tag + '>\n';
      },

      listitem: function (item) {
        var cls = item.task ? ' class="task-list-item"' : '';
        if (item.task) {
          var first = item.tokens[0];
          var tokens = first && first.type === 'paragraph' ? first.tokens : item.tokens;
          var checkbox = tokens[0];
          if (checkbox && checkbox.type === 'checkbox') {
            var text = first === checkbox ? item.tokens[1] : first;
            checkbox.label = plainText(first === checkbox ? text && text.tokens : tokens).replace(/\s+/g, ' ').trim();
          }
        }
        return '<li' + cls + '>' + this.parser.parse(item.tokens) + '</li>\n';
      },

      /*
       * One task checkbox in document order gets one index. The index is matched against the
       * source map built by RV.Tasks, so a click can find the exact "[ ]" it came from.
       */
      checkbox: function (token) {
        var index = taskSeq++;
        // `task-list-item-checkbox` is the class github-markdown-css aligns on; `rv-task` is ours.
        return '<input class="task-list-item-checkbox rv-task" type="checkbox" ' +
          'data-rv-task="' + index + '" aria-label="' + esc(token.label || t('edit.task')).replace(/&amp;(?=(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);)/gi, '&') + '"' +
          (token.checked ? ' checked' : '') + ' disabled> ';
      },

      image: function (token) {
        var out = '<img src="' + esc(token.href || '') + '" alt="' + esc(token.text || '') + '"';
        if (token.title) out += ' title="' + esc(token.title) + '"';
        return out + ' loading="lazy" decoding="async">';
      },

      table: function (token) {
        var head = '';
        var cell = '';
        for (var i = 0; i < token.header.length; i++) {
          cell += this.tablecell(token.header[i]);
        }
        head += this.tablerow({ text: cell });
        var body = '';
        for (var r = 0; r < token.rows.length; r++) {
          var row = token.rows[r];
          cell = '';
          for (var c = 0; c < row.length; c++) cell += this.tablecell(row[c]);
          body += this.tablerow({ text: cell });
        }
        return '<div class="table-wrap" tabindex="0" aria-label="' + esc(t('preview.table')) + '"><table>\n<thead>\n' + head + '</thead>\n' +
          (body ? '<tbody>' + body + '</tbody>' : '') + '</table></div>\n';
      }
    };

    var md = new markedLib.Marked({ gfm: true, breaks: false, pedantic: false });
    md.use({ renderer: renderer });

    /*
     * Footnotes ("text[^1]" … "[^1]: note"). Each definition is its own block token whose raw is
     * the exact source, so source mapping stays byte accurate. Definitions render where written.
     */
    var footnotes = Object.create(null);
    var footnoteStart = /^\[\^[^\]\s]+\]:/;
    function fnKey(label) { return String(label).toLowerCase(); }
    function fnId(label) {
      return 'user-content-fn-' + fnKey(label).replace(/[^a-z0-9_-]/g, function (ch) { return '~' + ch.charCodeAt(0).toString(16) + '~'; });
    }
    function refId(label, index) {
      return fnId(label).replace('-fn-', '-fnref-') + (index > 1 ? ':' + index : '');
    }
    md.use({
      extensions: [{
        name: 'footnote',
        level: 'block',
        start: function (src) {
          if (src.startsWith('[^') && footnoteStart.test(src)) return 0;
          // Marked calls this for every paragraph. Only test lines that can start a definition.
          for (var i = src.indexOf('\n[^'); i >= 0; i = src.indexOf('\n[^', i + 1)) {
            if (footnoteStart.test(src.slice(i + 1))) return i + 1;
          }
        },
        tokenizer: function (src) {
          var m = /^\[\^([^\]\s]+)\]:[ \t]?([^\n]*(?:\n(?: {2,}|\t)[^\n]*)*)(?:\n|$)/.exec(src);
          if (!m) return undefined;
          var token = { type: 'footnote', raw: m[0], label: m[1], text: m[2].replace(/\n(?: {2,}|\t)/g, '\n'), tokens: [] };
          this.lexer.inline(token.text, token.tokens);
          return token;
        },
        renderer: function (token) {
          var note = footnotes[fnKey(token.label)];
          if (!note || note.definition !== token) return '';
          var back = '';
          for (var i = 1; i <= note.count; i++) {
            back += ' <a href="#' + esc(refId(token.label, i)) + '" class="footnote-back" aria-label="' +
              esc(t('footnote.back')) + (note.count > 1 ? ' ' + i : '') + '">↩' + (i > 1 ? i : '') + '</a>';
          }
          return '<div class="footnote" id="' + esc(fnId(token.label)) + '"><span class="footnote-label">' + esc(token.label) +
            '</span> ' + this.parser.parseInline(token.tokens) + back + '</div>\n';
        }
      }, {
        name: 'footnoteRef',
        level: 'inline',
        start: function (src) { var i = src.indexOf('[^'); return i < 0 ? undefined : i; },
        tokenizer: function (src) {
          var m = /^\[\^([^\]\s]+)\](?!:)/.exec(src);
          return m ? { type: 'footnoteRef', raw: m[0], label: m[1] } : undefined;
        },
        renderer: function (token) {
          if (!footnotes[fnKey(token.label)] || !footnotes[fnKey(token.label)].definition) return esc(token.raw);
          return '<sup class="footnote-ref"><a href="#' + esc(fnId(token.label)) + '" id="' + esc(refId(token.label, token.refIndex)) +
            '">' + esc(token.label) + '</a></sup>';
        }
      }]
    });

    function sanitize(html) {
      if (!purify) return html;
      return purify.sanitize(html, SANITIZE);
    }

    return {
      /** Reset per-document counters. Call once at the start of each render pass. */
      reset: function () {
        slugCount = Object.create(null);
        taskSeq = 0;
        footnotes = Object.create(null);
        previousCache = blockCache; blockCache = new Map(); cacheBytes = 0;
      },
      /** How many task checkboxes the renderer has produced since the last reset(). */
      taskCount: function () { return taskSeq; },
      lexer: function (source) {
        var tokens = md.lexer(String(source == null ? '' : source));
        footnotes = Object.create(null);
        md.walkTokens(tokens, function (token) {
          if (token.type !== 'footnote' && token.type !== 'footnoteRef') return;
          var key = fnKey(token.label);
          var note = footnotes[key] || (footnotes[key] = { count: 0, definition: null });
          if (token.type === 'footnote') {
            if (!note.definition) note.definition = token;
            else token.tokens = []; // Hidden duplicate definitions must not create phantom references.
          }
          else token.refIndex = ++note.count;
        });
        return tokens;
      },
      /** Render and sanitise a single top-level token. */
      renderBlock: function (token, links) {
        var list = [token];
        list.links = links || {};
        // Parse every token to advance heading/task counters; reuse only identical sanitized output.
        var raw = md.parser(list);
        var html = blockCache.has(raw) ? blockCache.get(raw) : previousCache.get(raw);
        if (html === undefined) html = sanitize(raw);
        var size = (raw.length + html.length) * 2;
        if (!blockCache.has(raw) && cacheBytes + size <= 4 * 1024 * 1024) {
          blockCache.set(raw, html); cacheBytes += size;
        }
        return html;
      },
      renderAll: function (source) {
        this.reset();
        var tokens = this.lexer(source);
        var out = '';
        for (var i = 0; i < tokens.length; i++) out += this.renderBlock(tokens[i], tokens.links);
        return out;
      },
      sanitize: sanitize,
      plainText: plainText,
      slugify: slugify
    };
  }

  return { create: create, SANITIZE: SANITIZE, plainText: plainText };
}));
