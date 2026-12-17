/*
 * app.js — README Viewer application shell.
 *
 * Responsibilities: DOM wiring, application state, settings persistence, file I/O and the render
 * pipeline. Everything that can be reasoned about without a DOM lives in src/ and is unit tested:
 *
 *   src/tasks.js      task checkbox ↔ source offset mapping and toggling
 *   src/markdown.js   Markdown → sanitised HTML
 *   src/encoding.js   bytes → text (BOM / UTF-16 / line endings)
 *   src/direction.js  per-block RTL/LTR detection
 *   src/highlight.js  syntax highlighting + lazy languages
 *   src/export.js     standalone HTML export
 *   src/i18n.js       interface strings
 *   src/icons.js      SVG icon set
 */
(function () {
  'use strict';

  var Util = RV.Util;
  var I18n = RV.I18n;
  var Icons = RV.Icons;
  var Direction = RV.Direction;
  var Encoding = RV.Encoding;
  var Tasks = RV.Tasks;
  var Markdown = RV.Markdown;
  var Structured = RV.Structured;
  var Code = RV.Code;
  var VisualPreview = RV.VisualPreview;
  var Highlight = RV.Highlight;
  var Exporter = RV.Export;
  var Print = RV.Print;
  function nativeAvailable() { return !!(RV.Native && RV.Native.available()); }
  function reportOpen(err, name) {
    if (err && err.name === 'AbortError') return;
    toast(t('error.open', { name: name || '', reason: (err && err.message) || String(err) }), 'error');
  }
  function applyHandleBase(handle) {
    if (!handle || !Object.prototype.hasOwnProperty.call(handle, 'baseUrl')) return;
    state.baseUrl = typeof handle.baseUrl === 'string' ? handle.baseUrl : '';
    state.autoBase = true;
    el.baseUrl.value = state.baseUrl;
  }

  var t = function (key, vars) { return I18n.t(key, vars); };
  var esc = Util.esc;
  var clamp = Util.clamp;
  var $ = function (id) { return document.getElementById(id); };

  var el = {};
  var md = null;
  var hl = null;

  var STORE = 'rv.settings';
  var RENDER_DELAY = 90;
  var FONT_MIN = 12;
  var FONT_MAX = 26;
  var TAB_RAIL_MIN = 132;
  var TAB_RAIL_MAX = 384;

  var state = {
    ready: false,
    handle: null,
    name: '',
    format: 'markdown',
    formatOverride: '',
    draftName: false,
    saved: '',
    dirty: false,
    needsSave: false,
    hasDocument: false,
    bom: false,
    eol: '\n',
    encoding: '',
    diskBytes: null,
    baseUrl: '',
    autoBase: false,
    folder: null,
    anchors: [],
    toc: [],
    lines: 1,
    tocFilter: '',
    wrap: false,
    sync: true,
    dirMode: 'auto',
    font: 16,
    mode: 'split',
    readingFocus: false,
    theme: 'auto',
    editPreview: false,
    sidebar: true,
    verticalTabs: false,
    verticalTabWidth: null,
    split: 50,
    locale: 'en',
    taskSource: '',
    documentId: 0,
    tasks: [],
    tasksOk: true,
    taskReason: '',
    lock: { pane: '', until: 0 }
  };

  // Document fields belong to a tab; display preferences remain application-wide.
  var tabs = [], activeTab = null, nextTabId = 1;
  var manualBaseUrl = '';
  var narrowWorkspace = window.matchMedia && window.matchMedia('(max-width: 900px)');
  var documentFields = ['handle', 'name', 'saved', 'dirty', 'needsSave', 'hasDocument', 'bom', 'eol',
    'encoding', 'diskBytes', 'baseUrl', 'autoBase', 'folder', 'tocFilter', 'format', 'formatOverride', 'draftName'];

  function tabText(key, fallback) { var value = t(key); return value === key ? fallback : value; }
  function isNarrowWorkspace() { return narrowWorkspace ? narrowWorkspace.matches : window.innerWidth <= 900; }
  function captureTab() {
    if (!activeTab) return;
    documentFields.forEach(function (key) { activeTab[key] = state[key]; });
    activeTab.source = el.editor.value;
    activeTab.editor = el.editor;
    activeTab.selection = [el.editor.selectionStart, el.editor.selectionEnd, el.editor.selectionDirection];
    var previewTop = markdownRender && markdownRender.restoreTop;
    activeTab.scroll = [el.editor.scrollTop, el.editor.scrollLeft,
      previewTop == null ? el.previewScroll.scrollTop : previewTop];
    activeTab.nav = nav;
    activeTab.find = { query: el.findInput.value, hidden: el.findBar.hidden, index: find.index };
  }
  var tabSignature = '';
  var tabTitleSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null;
  var tabPreviewTimer, tabPreviewCloseTimer, tabPreviewAnchor, tabRename;
  function tabLocation(tab) {
    var handle = tab === activeTab ? state.handle : tab.handle;
    var folder = tab === activeTab ? state.folder : tab.folder;
    return handle && handle.path || (folder ? folder.root.fullPath + '/' + folder.path : '');
  }
  function tabSource(tab) { return tab === activeTab ? el.editor.value : tab.source; }
  function hasDraftTitle(tab) {
    var doc = tab === activeTab ? state : tab;
    return doc.draftName && !doc.handle;
  }
  function draftTabTitle(tab) {
    // A tab label only needs a short prefix, even for drafts with very long lines.
    var source = tabSource(tab).slice(0, 512).split(/[\r\n]/, 1)[0].trimStart();
    var title = '', count = 0;
    for (var part of tabTitleSegmenter ? tabTitleSegmenter.segment(source) : source) {
      title += tabTitleSegmenter ? part.segment : part;
      if (++count === 20) break;
    }
    return title.trimEnd() || tabText('tabs.untitled', 'Untitled');
  }
  function tabLabel(tab, location) {
    if (tab.customTitle) return tab.customTitle;
    if (hasDraftTitle(tab)) return draftTabTitle(tab);
    var name = (tab === activeTab ? state.name : tab.name) || tabText('tabs.untitled', 'Untitled');
    var duplicate = tabs.some(function (other) {
      return other !== tab && !other.customTitle && (other === activeTab ? state.name : other.name) === name && !hasDraftTitle(other);
    });
    if (!duplicate) return name;
    var path = location.replace(/\\/g, '/').split('/').filter(Boolean);
    return name + ' — ' + (path.length > 1 ? path[path.length - 2] : '#' + (tabs.indexOf(tab) + 1));
  }
  function normalizeTabTitle(title) {
    return typeof title === 'string' ? title.replace(/[\r\n\u2028\u2029]+/g, ' ').trim() : '';
  }
  function tabRenameButton(tab) {
    return $('documentTabs').querySelector('[data-tab-focus="rename-' + tab.id + '"]');
  }
  function positionTabRename() {
    if (!tabRename) return;
    var button = tabRenameButton(tabRename.tab);
    if (!button || !button.getClientRects().length) { finishTabRename(false); return; }
    button.setAttribute('aria-expanded', 'true');
    positionTabPanel($('tabRename'), button.parentElement);
  }
  function beginTabRename(tab, trigger) {
    if (pendingSave || pendingDiscard) return;
    finishTabRename(false);
    hideTabPreview();
    var input = $('tabTitleInput');
    input.value = tabLabel(tab, tabLocation(tab));
    tabRename = { tab: tab, trigger: trigger, initialValue: input.value };
    $('tabRename').hidden = false;
    positionTabRename();
    input.focus({ preventScroll: true });
    input.select();
  }
  function finishTabRename(apply, focus) {
    if (!tabRename) return;
    var { tab, trigger, initialValue } = tabRename;
    var value = $('tabTitleInput').value;
    tabRename = null;
    $('tabRename').hidden = true;
    var button = tabRenameButton(tab);
    if (!button) return;
    button.setAttribute('aria-expanded', 'false');
    if (apply && value !== initialValue) {
      tab.customTitle = normalizeTabTitle(value);
      renderTabs(tab.id);
      refreshComparison();
      if (RV.Reading) RV.Reading.workspaceChanged();
    }
    if (focus) (trigger.isConnected ? trigger : button).focus({ preventScroll: true });
  }
  function wireTabRename(bar) {
    var panel = $('tabRename');
    panel.addEventListener('submit', function (event) {
      event.preventDefault();
      finishTabRename(true, true);
    });
    panel.addEventListener('keydown', function (event) {
      event.stopPropagation();
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        finishTabRename(false, true);
      }
    });
    panel.addEventListener('focusout', function (event) {
      if (!panel.contains(event.relatedTarget)) finishTabRename(false);
    });
    document.addEventListener('pointerdown', function (event) {
      if (!panel.contains(event.target)) finishTabRename(false);
    }, true);
    bar.addEventListener('scroll', positionTabRename, { passive: true });
    window.addEventListener('resize', positionTabRename);
  }
  function hideTabPreview() {
    clearTimeout(tabPreviewTimer);
    clearTimeout(tabPreviewCloseTimer);
    if (!tabPreviewAnchor) return;
    $('tabPreview').hidden = true;
    tabPreviewAnchor.removeAttribute('aria-describedby');
    tabPreviewAnchor = null;
  }
  function queueTabPreview(tab, anchor) {
    if (tabRename) return;
    clearTimeout(tabPreviewCloseTimer);
    if (anchor === tabPreviewAnchor) return;
    hideTabPreview();
    tabPreviewAnchor = anchor;
    tabPreviewTimer = setTimeout(function () { showTabPreview(tab, anchor); }, 400);
  }
  function leaveTabPreview(anchor) {
    if (!anchor || anchor !== tabPreviewAnchor || anchor.matches(':focus-visible')) return;
    if ($('tabPreview').hidden) { hideTabPreview(); return; }
    clearTimeout(tabPreviewCloseTimer);
    // Leave time to cross the gap between the tab and its preview.
    tabPreviewCloseTimer = setTimeout(hideTabPreview, 160);
  }
  function showTabPreview(tab, anchor) {
    if (!anchor.isConnected || !anchor.getClientRects().length) { hideTabPreview(); return; }
    var preview = $('tabPreview');
    var source = tabSource(tab).slice(0, 4096).trim();
    var excerpt = source.split(/\r?\n[ \t]*\r?\n/, 1)[0];
    if (source && (tab === activeTab ? state.format : tab.format) === 'markdown') {
      var tokens = window.marked.lexer(source);
      var block = tokens.find(function (token) { return token.type === 'paragraph'; }) ||
        tokens.find(function (token) { return token.type === 'heading'; });
      if (block) excerpt = Markdown.plainText(block.tokens).trim() || excerpt;
    }
    var location = tabLocation(tab);
    $('tabPreviewTitle').textContent = tabLabel(tab, location);
    $('tabPreviewLocation').textContent = location;
    $('tabPreviewLocation').hidden = !location;
    $('tabPreviewText').textContent = excerpt || t('tabs.previewEmpty');
    preview.hidden = false;
    positionTabPanel(preview, anchor.parentElement);
    anchor.setAttribute('aria-describedby', 'tabPreviewText');
  }
  function positionTabPanel(panel, item) {
    var rect = item.getBoundingClientRect(), bounds = panel.getBoundingClientRect();
    var rtl = document.documentElement.dir === 'rtl';
    var left = rtl ? rect.right - bounds.width : rect.left;
    var top = rect.bottom + 6;
    if (top + bounds.height > window.innerHeight - 8) top = rect.top - bounds.height - 6;
    if (state.verticalTabs) {
      var beside = rtl ? rect.left - bounds.width - 6 : rect.right + 6;
      if (beside >= 8 && beside + bounds.width <= window.innerWidth - 8) {
        left = beside;
        top = rect.top;
      }
    }
    panel.style.left = Math.max(8, Math.min(left, window.innerWidth - bounds.width - 8)) + 'px';
    panel.style.top = Math.max(8, Math.min(top, window.innerHeight - bounds.height - 8)) + 'px';
  }
  function scrollTabIntoView(bar, id) {
    if (RV.Shell) RV.Shell.fitTabs(bar);
    var tab = bar.querySelector(id ? '[data-tab-id="' + id + '"]' : '.document-tab.is-active');
    if (!tab) return;
    if (bar.parentElement.id !== 'titlebarTabs') {
      if (tab.scrollIntoView) tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return;
    }
    // Match the lower scrollbar gutter above the tabs so the row stays centered.
    bar.style.setProperty('--tab-scrollbar-height', (bar.offsetHeight - bar.clientHeight) + 'px');
    // Scroll the tab lane without moving the title bar or its buttons.
    var rail = bar.getBoundingClientRect(), bounds = tab.getBoundingClientRect();
    if (bounds.left < rail.left) bar.scrollLeft += bounds.left - rail.left;
    else if (bounds.right > rail.right) bar.scrollLeft += bounds.right - rail.right;
  }
  function applyTabLayout() {
    var bar = $('documentTabs'), add = $('btnNewTab');
    var tabList = $('tabList'), all = $('btnAllTabs');
    var titlebar = $('titlebarTabs'), side = $('verticalTabs'), workspace = $('workspaceBar');
    var inTitlebar = !state.verticalTabs && document.documentElement.hasAttribute('data-desktop-titlebar');
    var destination = state.verticalTabs ? side : inTitlebar ? titlebar : workspace;
    var focus = document.activeElement;
    if (bar.parentNode !== destination) {
      hideTabPreview();
      var before = destination === workspace ? $('workspaceActions') : all.parentNode === destination ? all : null;
      destination.insertBefore(tabList, before);
      destination.insertBefore(bar, before);
      destination.insertBefore(add, state.verticalTabs ? bar : before);
    }
    var allHost = destination === workspace ? $('btnTabLayout').parentNode : destination;
    if (all.parentNode !== allHost) allHost.insertBefore(all, allHost === destination ? null : titlebar);
    side.hidden = !state.verticalTabs;
    titlebar.hidden = !inTitlebar;
    bar.dataset.orientation = state.verticalTabs ? 'vertical' : 'horizontal';
    tabList.setAttribute('aria-orientation', bar.dataset.orientation);
    $('btnVerticalTabs').setAttribute('aria-pressed', String(state.verticalTabs));
    var toggle = $('btnTabLayout');
    var label = state.verticalTabs ? 'tabs.switchHorizontal' : 'tabs.switchVertical';
    toggle.setAttribute('aria-pressed', String(state.verticalTabs));
    toggle.setAttribute('data-i18n-title', label);
    toggle.title = t(label);
    toggle.innerHTML = Icons.svg(state.verticalTabs ? 'tabsHorizontal' : 'tabsVertical', 16);
    if (bar.contains(focus) || focus === add || focus === all) focus.focus({ preventScroll: true });
    scrollTabIntoView(bar);
    positionTabRename();
    placeWorkspaceActions();
  }
  function placeWorkspaceActions() {
    var actions = $('workspaceActions'), caption = $('captionButtons');
    var compact = document.documentElement.hasAttribute('data-desktop-titlebar') &&
      window.innerWidth > 640 && window.innerWidth <= 1000;
    var destination = compact ? caption.parentNode : $('workspaceBar');
    if (actions.parentNode === destination) return;
    var focus = document.activeElement;
    destination.insertBefore(actions, compact ? caption : null);
    if (actions.contains(focus)) focus.focus({ preventScroll: true });
  }
  function toggleTabLayout() {
    state.verticalTabs = !state.verticalTabs;
    applyTabLayout();
    saveSettings();
    schedulePreviewMeasurement();
  }
  function wireTabRailResizer() {
    var rail = $('verticalTabs'), handle = $('tabRailResizer'), drag = null;
    function maximum() {
      var width = el.layout.clientWidth || window.innerWidth;
      return clamp(Math.floor(width * .42), TAB_RAIL_MIN, TAB_RAIL_MAX);
    }
    function updateRange() {
      if (rail.hidden) return;
      var max = maximum();
      handle.setAttribute('aria-valuemax', String(max));
      handle.setAttribute('aria-valuenow', String(clamp(rail.offsetWidth || state.verticalTabWidth || 208, TAB_RAIL_MIN, max)));
    }
    function applyWidth() {
      if (state.verticalTabWidth !== null) el.layout.style.setProperty('--tab-rail-size', state.verticalTabWidth + 'px');
    }
    function resize(width) {
      state.verticalTabWidth = clamp(Math.round(width), TAB_RAIL_MIN, maximum());
      applyWidth();
      handle.setAttribute('aria-valuenow', String(state.verticalTabWidth));
    }
    function saveWidth() { saveSettings(); schedulePreviewMeasurement(); }
    paneSizeSteps[handle.id] = function (step) {
      if (step) resize((rail.offsetWidth || Number(handle.getAttribute('aria-valuenow'))) + step * 12);
      else {
        state.verticalTabWidth = null;
        el.layout.style.removeProperty('--tab-rail-size');
        updateRange();
      }
      saveWidth();
    };
    function direction() { return document.documentElement.dir === 'rtl' ? -1 : 1; }
    applyWidth();
    if (typeof ResizeObserver === 'function') new ResizeObserver(updateRange).observe(rail);
    else window.addEventListener('resize', updateRange);
    handle.addEventListener('pointerdown', function (event) {
      if (event.button !== 0 || drag) return;
      drag = { id: event.pointerId, start: event.clientX, width: rail.offsetWidth, direction: direction() };
      handle.setAttribute('data-dragging', '');
      if (handle.setPointerCapture) handle.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    handle.addEventListener('pointermove', function (event) {
      if (drag && event.pointerId === drag.id) resize(drag.width + (event.clientX - drag.start) * drag.direction);
    });
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(function (type) {
      handle.addEventListener(type, function (event) {
        if (!drag || event.pointerId !== drag.id) return;
        drag = null; handle.removeAttribute('data-dragging');
        saveWidth();
      });
    });
    handle.addEventListener('keydown', function (event) {
      var width = rail.offsetWidth || state.verticalTabWidth || 208;
      if (event.key === 'Home') width = TAB_RAIL_MIN;
      else if (event.key === 'End') width = maximum();
      else if (event.key === 'ArrowLeft') width -= 12 * direction();
      else if (event.key === 'ArrowRight') width += 12 * direction();
      else return;
      event.preventDefault(); resize(width); saveWidth();
    });
  }
  function createTabElement(tab, bar) {
    var item = document.createElement('div');
    item.className = 'document-tab';
    item.setAttribute('data-tab-id', tab.id);
    var button = document.createElement('button');
    button.type = 'button'; button.setAttribute('role', 'tab');
    button.id = 'document-tab-' + tab.id;
    button.setAttribute('dir', 'auto');
    button.setAttribute('aria-controls', 'panes');
    button.setAttribute('aria-keyshortcuts', 'F2');
    button.setAttribute('data-tab-focus', 'tab-' + tab.id);
    button.addEventListener('keydown', function (event) {
      if (event.key === 'F2' && !event.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        beginTabRename(tab, button);
        return;
      }
      var index = tabs.indexOf(tab), next = index;
      var rtl = document.documentElement.getAttribute('dir') === 'rtl';
      var forward = state.verticalTabs ? 'ArrowDown' : (rtl ? 'ArrowLeft' : 'ArrowRight');
      var backward = state.verticalTabs ? 'ArrowUp' : (rtl ? 'ArrowRight' : 'ArrowLeft');
      var step = event.key === forward ? 1 : (event.key === backward ? -1 : 0);
      if (step && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        moveTab(index, index + step);
        return;
      }
      if (step) next = (index + step + tabs.length) % tabs.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = tabs.length - 1;
      else return;
      event.preventDefault();
      if (switchTab(tabs[next].id)) {
        var target = bar.querySelector('[data-tab-focus="tab-' + tabs[next].id + '"]');
        if (target) target.focus({ preventScroll: true });
      }
    });
    button.addEventListener('click', function () { switchTab(tab.id); });
    button.addEventListener('dblclick', function () { beginTabRename(tab, button); });
    var rename = document.createElement('button');
    rename.type = 'button'; rename.className = 'document-tab-rename'; rename.innerHTML = Icons.svg('pencil', 12);
    rename.setAttribute('data-tab-focus', 'rename-' + tab.id);
    rename.setAttribute('aria-controls', 'tabRename');
    rename.setAttribute('aria-expanded', 'false');
    rename.addEventListener('click', function () { beginTabRename(tab, rename); });
    var close = document.createElement('button');
    close.type = 'button'; close.className = 'document-tab-close'; close.innerHTML = Icons.svg('close', 12);
    close.setAttribute('data-tab-focus', 'close-' + tab.id);
    close.addEventListener('click', function () { closeTab(tab.id); });
    item.addEventListener('pointerenter', function (event) {
      if (event.pointerType === 'mouse' && !event.buttons) queueTabPreview(tab, button);
    });
    item.addEventListener('pointerleave', function () { leaveTabPreview(button); });
    button.addEventListener('focus', function () {
      if (button.matches(':focus-visible')) queueTabPreview(tab, button);
    });
    button.addEventListener('blur', function () {
      if (tabPreviewAnchor === button && !item.matches(':hover') && !$('tabPreview').matches(':hover')) hideTabPreview();
    });
    item.appendChild(button); item.appendChild(rename); item.appendChild(close);
    return item;
  }
  function renderTabs(scrollId) {
    var bar = $('documentTabs');
    if (!bar) return;
    var rows = tabs.map(function (tab) {
      var location = tabLocation(tab);
      return [tab.id, tab === activeTab, tabLabel(tab, location), tab === activeTab ? state.dirty : tab.dirty, location];
    });
    var signature = JSON.stringify(rows) + I18n.getLocale();
    if (signature === tabSignature) return;
    tabSignature = signature;
    var focused = document.activeElement;
    var focusId = focused && focused.getAttribute('data-tab-focus');
    hideTabPreview();
    // Keep the same click target when the first click of a double-click selects a tab.
    if (bar.children.length !== tabs.length || tabs.some(function (tab, index) {
      return bar.children[index].getAttribute('data-tab-id') !== String(tab.id);
    })) bar.textContent = '';
    tabs.forEach(function (tab, index) {
      var [, selected, label, dirty, location] = rows[index];
      var item = bar.children[index] || bar.appendChild(createTabElement(tab, bar));
      var [button, rename, close] = item.children;
      item.classList.toggle('is-active', selected);
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
      var text = (dirty ? '• ' : '') + label;
      if (button.textContent !== text) button.textContent = text;
      button.dataset.tabLocation = location;
      button.setAttribute('aria-label', button.textContent + (location ? ': ' + location : ''));
      rename.title = t('tabs.rename');
      rename.setAttribute('aria-label', rename.title + ': ' + label);
      close.setAttribute('aria-label', tabText('tabs.close', 'Close tab') + ': ' + label);
    });
    // The visual rail includes separate Rename and Close buttons. Only the tab buttons belong to the tablist.
    $('tabList').setAttribute('aria-owns', tabs.map(function (tab) { return 'document-tab-' + tab.id; }).join(' '));
    if (activeTab) el.panes.setAttribute('aria-labelledby', 'document-tab-' + activeTab.id);
    scrollTabIntoView(bar, scrollId);
    if (focusId && !bar.contains(focused)) {
      var replacement = bar.querySelector('[data-tab-focus="' + focusId + '"]');
      if (replacement) replacement.focus({ preventScroll: true });
    }
    positionTabRename();
  }
  function moveTab(from, to) {
    if (pendingSave || pendingDiscard || from === to || from < 0 || to < 0 || to >= tabs.length) return;
    var tab = tabs.splice(from, 1)[0];
    tabs.splice(to, 0, tab);
    renderTabs(tab.id);
    if (RV.Reading) RV.Reading.workspaceChanged();
  }
  function moveActiveTab(step) {
    var index = tabs.indexOf(activeTab);
    moveTab(index, index + step);
    var tab = $('documentTabs').querySelector('[aria-selected="true"]');
    if (tab) tab.focus({ preventScroll: true });
  }
  function wireTabReordering(bar) {
    if (!bar.setPointerCapture) return;
    var drag = null;

    function clearDrag() {
      if (!drag) return;
      var previous = drag;
      drag = null;
      cancelAnimationFrame(previous.frame);
      previous.source.classList.remove('is-dragged');
      if (previous.drop) previous.drop.tab.removeAttribute('data-tab-drop');
      bar.removeAttribute('data-reordering');
    }
    function dropAt(x, y, autoScroll) {
      var bounds = bar.getBoundingClientRect();
      if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return null;
      var vertical = drag.vertical;
      var position = vertical ? y : x;
      var start = vertical ? bounds.top : bounds.left;
      var end = vertical ? bounds.bottom : bounds.right;
      if (autoScroll) {
        var delta = position < start + 20 ? -7 : (position > end - 20 ? 7 : 0);
        if (delta) bar[vertical ? 'scrollTop' : 'scrollLeft'] += delta;
      }
      var direction = !vertical && document.documentElement.dir === 'rtl' ? -1 : 1;
      var last = null, lastIndex = 0;
      for (var i = 0; i < bar.children.length; i++) {
        var tab = bar.children[i];
        if (tab === drag.source) continue;
        var rect = tab.getBoundingClientRect();
        var center = vertical ? rect.top + rect.height / 2 : rect.left + rect.width / 2;
        if ((position - center) * direction < 0) return { tab: tab, edge: 'before', index: i };
        last = tab; lastIndex = i + 1;
      }
      return last && { tab: last, edge: 'after', index: lastIndex };
    }
    function drawDrag() {
      if (!bar.contains(drag.source) || drag.vertical !== state.verticalTabs) { clearDrag(); return; }
      var drop = dropAt(drag.x, drag.y, true);
      if (drag.drop && (!drop || drag.drop.tab !== drop.tab)) drag.drop.tab.removeAttribute('data-tab-drop');
      if (drop && (!drag.drop || drag.drop.tab !== drop.tab || drag.drop.edge !== drop.edge)) {
        drop.tab.setAttribute('data-tab-drop', drop.edge);
      }
      drag.drop = drop;
      drag.frame = requestAnimationFrame(drawDrag);
    }

    // Pointer capture keeps tab reordering separate from native file drops.
    bar.addEventListener('pointerdown', function (event) {
      if (drag || !event.isPrimary || event.button !== 0 || event.pointerType === 'touch' ||
          tabs.length < 2 || pendingSave || pendingDiscard || event.target.closest('.document-tab-close, .document-tab-rename')) return;
      var source = event.target.closest('.document-tab');
      if (!source) return;
      drag = { source: source, pointer: event.pointerId, vertical: state.verticalTabs,
        x: event.clientX, y: event.clientY, frame: 0, drop: null };
    });
    window.addEventListener('pointermove', function (event) {
      if (!drag || drag.pointer !== event.pointerId) return;
      if (!drag.frame && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return;
      drag.x = event.clientX; drag.y = event.clientY;
      if (drag.frame) return;
      bar.setPointerCapture(event.pointerId);
      bar.setAttribute('data-reordering', '');
      drag.source.classList.add('is-dragged');
      drawDrag();
    });
    window.addEventListener('pointerup', function (event) {
      if (!drag || drag.pointer !== event.pointerId) return;
      var from = Array.prototype.indexOf.call(bar.children, drag.source);
      var drop = drag.frame && from >= 0 && drag.vertical === state.verticalTabs && dropAt(event.clientX, event.clientY, false);
      clearDrag();
      if (drop) moveTab(from, drop.index - (from < drop.index ? 1 : 0));
    });
    window.addEventListener('pointercancel', function (event) { if (drag && drag.pointer === event.pointerId) clearDrag(); });
    bar.addEventListener('lostpointercapture', clearDrag);
    window.addEventListener('blur', clearDrag);
    window.addEventListener('keydown', function (event) { if (event.key === 'Escape') clearDrag(); });
  }
  function switchTab(id, internal) {
    var tab = tabs.filter(function (item) { return item.id === id; })[0];
    if (!tab || (!internal && (pendingSave || pendingDiscard))) return false;
    if (tab === activeTab) return true;
    closePreviewFormat();
    var previous = activeTab;
    if (previous) previous.editType = null;
    tab.editType = null;
    captureTab(); activeTab = tab;
    if (comparison.visible && comparison.id === tab.id && previous) comparison.id = previous.id;
    documentFields.forEach(function (key) { state[key] = tab[key]; });
    state.documentId++;
    mountEditor(tab.editor, tab.source);
    el.baseUrl.value = state.baseUrl;
    el.tocFilter.value = state.tocFilter || '';
    nav = tab.nav;
    el.findInput.value = tab.find.query; el.findBar.hidden = tab.find.hidden;
    find.index = tab.find.index;
    el.emptyState.hidden = state.hasDocument;
    if (state.hasDocument) el.previewScroll.removeAttribute('data-empty');
    else el.previewScroll.setAttribute('data-empty', '1');
    render({ immediate: true });
    el.editor.setSelectionRange(tab.selection[0], tab.selection[1], tab.selection[2]);
    el.editor.scrollTop = tab.scroll[0]; el.editor.scrollLeft = tab.scroll[1];
    if (markdownRender) markdownRender.restoreTop = tab.scroll[2];
    else el.previewScroll.scrollTop = tab.scroll[2];
    updateNavButtons(); updateChrome(); trackModified();
    return true;
  }
  function newTab(text, name, handle, meta) {
    if (pendingSave || pendingDiscard) return false;
    captureTab();
    var tab = { id: nextTabId++ };
    tabs.push(tab); activeTab = tab;
    nav = { list: [], index: -1, moving: false };
    el.findInput.value = ''; el.findBar.hidden = true;
    state.folder = null; state.tocFilter = ''; el.tocFilter.value = '';
    state.baseUrl = manualBaseUrl; state.autoBase = false; el.baseUrl.value = manualBaseUrl;
    if (typeof text === 'string') setDoc(text, name || 'README.md', handle, meta);
    else setEmpty();
    el.editor.setSelectionRange(0, 0); el.editor.scrollTop = 0; el.previewScroll.scrollTop = 0;
    captureTab(); renderTabs(); return tab.id;
  }
  function listTabs() {
    captureTab();
    return tabs.map(function (tab) { return { id: tab.id, name: tab.name, customTitle: tab.customTitle, source: tab.source,
      dirty: tab.dirty, hasDocument: tab.hasDocument, needsSave: tab.needsSave, active: tab === activeTab, handle: tab.handle, saved: tab.saved,
      bom: tab.bom, eol: tab.eol, encoding: tab.encoding, baseUrl: tab.baseUrl, autoBase: tab.autoBase,
      format: tab.format, formatOverride: tab.formatOverride, draftName: tab.draftName, showSource: tab.showSource }; });
  }
  function restoreTab(snapshot, original) {
    if (!snapshot || (!original && typeof snapshot.source !== 'string')) return false;
    var empty = !original && snapshot.empty === true;
    var metadata = { bom: !!snapshot.bom, eol: snapshot.eol === '\r\n' ? '\r\n' : '\n', encoding: 'utf-8',
      format: snapshot.format, formatOverride: snapshot.formatOverride, draftName: snapshot.draftName };
    var name = typeof snapshot.name === 'string' ? snapshot.name : 'README.md';
    var id;
    var handle = original ? original.handle : null;
    var source = original ? original.decoded.text : snapshot.source;
    if (original) Object.assign(metadata, original.decoded);
    if (tabs.length === 1 && !state.hasDocument && !activeTab.customTitle && !el.editor.value && !pendingSave && !pendingDiscard) {
      if (!empty) setDoc(source, name, handle, metadata);
      id = activeTab.id;
    } else id = empty ? newTab() : newTab(source, name, handle, metadata);
    if (!id) return false;
    activeTab.customTitle = normalizeTabTitle(snapshot.customTitle);
    activeTab.showSource = !!snapshot.showSource;
    if (!original && !empty) {
      state.needsSave = true;
      setDirty(true);
    } else {
      if (original) trackModified();
      updateChrome();
    }
    if (activeTab.showSource) render({ immediate: true });
    return id;
  }
  function readSessionFile(handle) {
    return handle.getFile().then(function (file) { return file.arrayBuffer(); }).then(function (buffer) {
      var bytes = new Uint8Array(buffer);
      var decoded = Encoding.decode(bytes);
      decoded.bytes = bytes;
      return decoded.binary ? null : { handle: handle, decoded: decoded };
    });
  }
  function closeTab(id) {
    if (pendingSave || pendingDiscard) return Promise.resolve(false);
    var tab = tabs.filter(function (item) { return item.id === id; })[0];
    if (!tab) return Promise.resolve(false);
    var previous = activeTab.id;
    switchTab(id);
    return confirmDiscard().then(function (ok) {
      if (!ok) { switchTab(previous, true); return false; }
      var index = tabs.indexOf(tab);
      tabs.splice(index, 1); activeTab = null;
      if (tab.editor && tab.editor !== el.editor && tab.editor.parentNode) tab.editor.parentNode.removeChild(tab.editor);
      if (tabs.length) {
        var nextId = previous !== id && tabs.some(function (item) { return item.id === previous; })
          ? previous : tabs[Math.min(index, tabs.length - 1)].id;
        switchTab(nextId, true);
      }
      else newTab();
      renderTabs(); return true;
    });
  }
  function confirmAllDirty() {
    if (pendingSave) return pendingSave.then(function () { return confirmAllDirty(); });
    captureTab();
    var original = activeTab.id, ids = tabs.map(function (tab) { return tab.id; });
    function next(index) {
      if (index === ids.length) { switchTab(original, true); return Promise.resolve(true); }
      switchTab(ids[index], true);
      return confirmDiscard().then(function (ok) {
        if (!ok) { switchTab(original, true); return false; }
        return next(index + 1);
      });
    }
    return next(0);
  }
  function openFileTab(file, handle) {
    if (!file) return Promise.resolve(false);
    return file.arrayBuffer().then(function (buffer) {
      var bytes = new Uint8Array(buffer);
      var decoded = Encoding.decode(bytes);
      decoded.bytes = bytes;
      if (decoded.binary) { toast(t('error.binary', { name: file.name || '' }), 'error'); return false; }
      if (pendingSave || pendingDiscard) return false;
      var existing = handle && handle.path && tabs.filter(function (tab) {
        var opened = tab === activeTab ? state.handle : tab.handle;
        return opened && opened.path === handle.path;
      })[0];
      if (existing) return switchTab(existing.id);
      if (activeTab && tabs.length === 1 && !activeTab.customTitle && !state.hasDocument && !el.editor.value) {
        setDoc(decoded.text, file.name || 'README.md', handle, decoded);
      } else if (!newTab(decoded.text, file.name || 'README.md', handle, decoded)) return false;
      pushHistory(); rememberRecent(); trackModified(); return true;
    }).catch(function (err) { reportOpen(err, file.name); return false; });
  }
  function openHandleTab(handle) {
    if (!handle) return Promise.resolve(false);
    var existing = handle.path && tabs.filter(function (tab) {
      return (tab === activeTab ? state.handle : tab.handle) &&
        (tab === activeTab ? state.handle : tab.handle).path === handle.path;
    })[0];
    if (existing) return Promise.resolve(switchTab(existing.id));
    return handle.getFile().then(function (file) { return openFileTab(file, handle); });
  }

  var comparison = { visible: false, id: null, md: null, signature: null, version: 0, urls: [], split: 50, visual: null };
  function comparisonTab() {
    return tabs.find(function (tab) { return tab.id === comparison.id && tab !== activeTab; });
  }
  function showComparison(id) {
    var other = tabs.find(function (tab) { return tab !== activeTab && (!id || tab.id === id); });
    if (!other) return false;
    if (!comparison.visible) selectComparisonPage('main');
    comparison.visible = true; comparison.id = other.id; comparison.signature = null;
    refreshComparison(); return true;
  }
  function hideComparison() {
    var focusedInComparison = $('comparisonPane').contains(document.activeElement);
    comparison.visible = false; comparison.id = null;
    refreshComparison();
    if (focusedInComparison) $('btnCompare').focus({ preventScroll: true });
  }
  function selectComparisonPage(page) {
    $('workspaceViews').dataset.comparePage = page;
    eachNode('[data-compare-page]', function (button) {
      if (button.tagName === 'BUTTON') button.setAttribute('aria-pressed', String(button.dataset.comparePage === page));
    }, $('workspaceViews'));
    measureParts();
    markActiveToc();
  }
  function compareLayout() {
    if (window.innerWidth <= 599 && window.innerHeight <= 700) return 'pages';
    if (isNarrowWorkspace() && !(window.innerWidth >= 600 && window.innerHeight <= 500)) return 'stack';
    return 'columns';
  }
  function comparisonFolderPath(folder, href) {
    if (!folder || /^[a-z][a-z\d+.-]*:|^\/\/|^#/i.test(href)) return null;
    var value;
    try { value = decodeURIComponent(href.split(/[?#]/)[0]); } catch (e) { return null; }
    var parts = value.charAt(0) === '/' ? [] : folder.path.split('/').slice(0, -1);
    var input = value.split('/');
    for (var i = 0; i < input.length; i++) {
      if (!input[i] || input[i] === '.') continue;
      if (input[i] === '..') { if (!parts.length) return null; parts.pop(); }
      else parts.push(input[i]);
    }
    return parts.join('/');
  }
  function refreshComparison() {
    var pane = $('comparisonPane'), divider = $('compareDivider'), views = $('workspaceViews');
    if (!pane || !views) return;
    var other = tabs.filter(function (tab) { return tab !== activeTab; });
    var toggle = $('btnCompare');
    if (toggle) { toggle.disabled = !other.length; toggle.setAttribute('aria-pressed', comparison.visible ? 'true' : 'false'); }
    if (comparison.visible && !comparisonTab()) comparison.id = other.length ? other[0].id : null;
    if (!comparison.id) comparison.visible = false;
    pane.hidden = !comparison.visible;
    var layout = compareLayout();
    if (comparison.visible && layout === 'pages' && views.dataset.compareLayout !== layout) {
      selectComparisonPage(pane.contains(document.activeElement) ? 'second' : 'main');
    }
    views.dataset.compareLayout = layout;
    divider.hidden = !comparison.visible || layout === 'pages';
    divider.setAttribute('aria-orientation', layout === 'stack' ? 'horizontal' : 'vertical');
    divider.setAttribute('aria-valuenow', String(Math.round(comparison.split)));
    applySplitOrientation();
    views.setAttribute('data-compare', comparison.visible ? 'true' : 'false');
    views.style.setProperty('--compare-split', String(comparison.split / 100));
    var select = $('comparisonSelect');
    if (select && comparison.visible) {
      var options = other.map(function (tab) {
        var location = tabLocation(tab);
        return [tab.id, tabLabel(tab, location), tab.dirty, location];
      });
      var optionSignature = JSON.stringify(options);
      if (select.getAttribute('data-options') !== optionSignature) {
        select.textContent = '';
        options.forEach(function ([id, label, dirty, location]) {
          var option = document.createElement('option'); option.value = String(id);
          option.textContent = (dirty ? '• ' : '') + label;
          option.title = location;
          select.appendChild(option);
        });
        select.setAttribute('data-options', optionSignature);
      }
      select.value = String(comparison.id);
    }
    var preview = $('comparisonPreview');
    if (!comparison.visible || !preview) {
      if (!comparison.visible) {
        if (comparison.visual) { comparison.visual.dispose(); comparison.visual = null; }
        comparison.version++; comparison.signature = null;
        comparison.urls.forEach(function (url) { URL.revokeObjectURL(url); }); comparison.urls = [];
        if (preview) preview.textContent = '';
      }
      return;
    }
    var tab = comparisonTab();
    var signature = [tab.id, tab.source, tab.name, tab.format, tab.formatOverride, tab.baseUrl, tab.handle, tab.showSource, state.dirMode, I18n.getLocale()];
    if (comparison.signature && signature.every(function (value, index) {
      return value === comparison.signature[index];
    })) return;
    comparison.signature = signature;
    if (comparison.visual) { comparison.visual.dispose(); comparison.visual = null; }
    var version = ++comparison.version;
    comparison.urls.forEach(function (url) { URL.revokeObjectURL(url); }); comparison.urls = [];
    preview.classList.toggle('structured-preview', tab.format !== 'markdown');
    if (tab.format !== 'markdown') {
      preview.textContent = '';
      preview.setAttribute('dir', 'ltr');
      var type = VisualPreview.kind(tab, tab.source);
      var visual = type && !tab.showSource;
      var view = visual ? createVisualView(type, tab, tab.source) : createFileView(tab, tab.source);
      if (type) addFileViewSwitch(view, visual, function (mode) {
        tab.showSource = mode === 'code';
        refreshComparison();
        preview.querySelector('[data-file-view="' + mode + '"]').focus({ preventScroll: true });
      });
      preview.appendChild(view.element);
      if (visual) { comparison.visual = view; view.mount(); }
      return;
    }
    if (!comparison.md) comparison.md = Markdown.create({ marked: window.marked, purify: window.DOMPurify,
      icons: Icons.svg }, { strings: I18n.t });
    var renderer = comparison.md;
    renderer.reset();
    try {
      var tokens = renderer.lexer(tab.source);
      preview.innerHTML = tokens.map(function (token) { return renderer.renderBlock(token, tokens.links); }).join('');
    } catch (err) { preview.textContent = t('error.parse', { reason: err.message || String(err) }); }
    preview.setAttribute('dir', state.dirMode === 'auto' ? Direction.dominantDir(tab.source) : state.dirMode);
    var prefix = 'comparison-' + tab.id + '-';
    var originalIds = Object.create(null);
    eachNode('[id]', function (node) { originalIds[node.id] = true; node.id = prefix + node.id; }, preview);
    eachNode('input[type=checkbox]', function (box) { box.disabled = true; box.removeAttribute('data-rv-task'); }, preview);
    eachNode('a[href]', function (link) {
      var href = link.getAttribute('href') || '';
      if (href.charAt(0) === '#') {
        var fragment = href.slice(1);
        try { fragment = decodeURIComponent(fragment); } catch (err) { void 0; }
        if (!originalIds[fragment]) {
          if (originalIds['user-content-' + fragment]) fragment = 'user-content-' + fragment;
          else if (originalIds['user-content-' + fragment.toLowerCase()]) fragment = 'user-content-' + fragment.toLowerCase();
        }
        link.setAttribute('href', '#' + prefix + fragment); return;
      }
      link.setAttribute('data-comparison-href', href);
      if (!nativeAvailable() && !tab.folder) link.setAttribute('href', resolveUrl(href, tab.baseUrl));
      link.setAttribute('target', '_blank'); link.setAttribute('rel', 'noopener noreferrer nofollow');
    }, preview);
    eachNode('img[src]', function (img) {
      var src = img.getAttribute('src') || '';
      if (nativeAvailable()) {
        var asset = /^(?:https?:|data:image\/)/i.test(src) ? src : RV.Native.assetUrl(src, tab.handle);
        if (asset) img.setAttribute('src', asset); else img.removeAttribute('src');
      } else if (tab.folder) {
        var path = comparisonFolderPath(tab.folder, src);
        if (path === null) { if (!/^(https?:|data:)/i.test(src)) img.removeAttribute('src'); return; }
        img.removeAttribute('src');
        new Promise(function (resolve, reject) { tab.folder.root.getFile(path, {}, resolve, reject); })
          .then(openEntry).then(function (file) {
            if (version !== comparison.version || comparison.id !== tab.id || !comparison.visible) return;
            var url = URL.createObjectURL(file); comparison.urls.push(url); img.setAttribute('src', url);
          }).catch(function () { void 0; });
      } else img.setAttribute('src', resolveUrl(src, tab.baseUrl));
    }, preview);
    hl.all(preview);
    if (RV.Diagrams) RV.Diagrams.render(preview);
  }
  function wireComparison() {
    var toggle = $('btnCompare'), select = $('comparisonSelect'), activate = $('btnActivateComparison');
    var close = $('btnCloseComparison'), preview = $('comparisonPreview'), divider = $('compareDivider');
    if (preview) {
      preview.addEventListener('click', function (event) { var copy = event.target.closest('[data-copy-code]'); if (copy) { event.preventDefault(); copyCode(copy); } });
      preview.addEventListener('keydown', function (event) { var copy = event.target.closest('[data-copy-code]'); if (copy && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); copyCode(copy); } });
    }
    if (toggle) toggle.addEventListener('click', function () { if (comparison.visible) hideComparison(); else showComparison(); });
    if (select) select.addEventListener('change', function () { showComparison(Number(select.value)); });
    if (activate) activate.addEventListener('click', function () {
      if (comparison.id && switchTab(comparison.id) && compareLayout() === 'pages') {
        selectComparisonPage('main');
        $('workspaceViews').querySelector('button[data-compare-page="main"]').focus();
      }
    });
    if (close) close.addEventListener('click', hideComparison);
    eachNode('button[data-compare-page]', function (button) {
      button.addEventListener('click', function () { selectComparisonPage(button.dataset.comparePage); });
    });
    if (preview) preview.addEventListener('click', function (event) {
      var link = event.target.closest && event.target.closest('a[href]');
      if (!link) return;
      var href = link.getAttribute('href') || '';
      if (href.charAt(0) === '#') {
        event.preventDefault();
        var target = document.getElementById(href.slice(1));
        if (target && preview.contains(target) && target.scrollIntoView) target.scrollIntoView({ block: 'start' });
        return;
      }
      var raw = link.getAttribute('data-comparison-href') || href;
      var tab = comparisonTab();
      if (nativeAvailable()) {
        event.preventDefault();
        if (/^(https?:|mailto:)/i.test(raw)) { Promise.resolve(RV.Native.openExternal(raw)).catch(reportOpen); return; }
        if (!tab || !switchTab(tab.id)) return;
        var path = RV.Native.resolveLocalUrl(raw, state.handle, true);
        var hash = raw.indexOf('#') >= 0 ? raw.slice(raw.indexOf('#') + 1) : '';
        if (path) openNativePath(path, true).then(function (ok) { if (ok && hash) jumpToFragment(hash); });
      } else if (tab && tab.folder && !/^[a-z][a-z\d+.-]*:|^\/\//i.test(raw)) {
        event.preventDefault(); if (switchTab(tab.id)) openFolderLink(raw);
      }
    });
    function resize(value) {
      comparison.split = clamp(value, 30, 70);
      refreshComparison();
    }
    wirePaneDivider(divider, $('workspaceViews'), 30, 70, function () { return comparison.split; }, resize, measureParts);
  }

  var linkMenu = { node: null, link: null, origin: null, href: '', press: null, suppress: 0 };
  function hideLinkMenu(restoreFocus) {
    if (!linkMenu.node) return;
    linkMenu.node.hidden = true;
    if (restoreFocus && linkMenu.link && linkMenu.link.isConnected) linkMenu.link.focus();
  }
  function browserLink(href, origin) {
    var value = resolveUrl(href, origin.baseUrl);
    if (!nativeAvailable()) {
      try { value = new URL(href, origin.baseUrl || document.baseURI).href; } catch (err) { return ''; }
      if (/^file:/i.test(value) && /^file:/i.test(document.baseURI)) return value;
    }
    return /^(https?:|mailto:)/i.test(value) ? value : '';
  }
  function fileBrowserUrl(path) {
    var normalized = path.split(String.fromCharCode(92)).join('/');
    if (normalized.charAt(0) !== '/') normalized = '/' + normalized;
    return 'file://' + normalized.split('/').map(function (part, index) {
      return index === 1 && /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part);
    }).join('/');
  }
  function openNativeBrowserPreview(path) {
    if (typeof RV.Native.previewInBrowser !== 'function' ||
        (RV.Native.canPreviewInBrowser && !RV.Native.canPreviewInBrowser())) return Promise.resolve(false);
    var open = RV.Native.openLink || RV.Native.openPath;
    return Promise.resolve(open(path)).then(function (handle) {
      if (!handle) return false;
      return handle.getFile().then(function (file) {
        return file.arrayBuffer().then(async function (buffer) {
          var decoded = Encoding.decode(new Uint8Array(buffer));
          if (decoded.binary) { toast(t('error.binary', { name: file.name || '' }), 'error'); return false; }
          var name = file.name || handle.name || 'README';
          var format = documentFormat(name, decoded.text);
          var preview = document.createElement('div');
          if (format !== 'markdown') {
            var view = createFileView({ name: name, format: format }, decoded.text);
            if (view.complete) view.complete();
            preview.appendChild(view.element);
          } else {
            var renderer = Markdown.create({ marked: window.marked, purify: window.DOMPurify, icons: Icons.svg }, { strings: I18n.t });
            renderer.reset(); var tokens = renderer.lexer(decoded.text);
            preview.innerHTML = tokens.map(function (token) { return renderer.renderBlock(token, tokens.links); }).join('');
            eachNode('a[href],img[src]', function (node) {
              var image = node.tagName === 'IMG', attr = image ? 'src' : 'href';
              var href = node.getAttribute(attr) || '';
              if (/^(https?:|mailto:|#)/i.test(href) || (image && /^data:image\//i.test(href))) return;
              var resolved = RV.Native.resolveLocalUrl(href, handle, !image);
              if (resolved) node.setAttribute(attr, fileBrowserUrl(resolved)); else node.removeAttribute(attr);
            }, preview);
            eachNode('input[type=checkbox]', function (box) { box.disabled = true; box.removeAttribute('data-rv-task'); }, preview);
            if (RV.Diagrams) { await RV.Diagrams.render(preview); RV.Diagrams.cleanExport(preview); }
          }
          if (RV.Fonts) await RV.Fonts.ready();
          return Promise.resolve(RV.Native.previewInBrowser(Exporter.build({ title: name, html: preview.innerHTML, structured: format !== 'markdown', fontCss: RV.Fonts ? RV.Fonts.exportCss() : '',
            theme: state.theme === 'auto' ? (isDark() ? 'dark' : 'light') : state.theme,
            lang: Direction.detectLanguage(decoded.text), dir: Direction.dominantDir(decoded.text) }))).then(function () { return true; });
        });
      });
    });
  }
  function openLinkAction(action, origin, href) {
    if (!origin || tabs.indexOf(origin) < 0) return Promise.resolve(false);
    if (action === 'browser' || /^(https?:|mailto:)/i.test(href)) {
      var url = browserLink(href, origin);
      if (!url) {
        if (nativeAvailable() && action === 'browser') {
          var localPath = RV.Native.resolveLocalUrl(href, origin.handle, true);
          return localPath ? openNativeBrowserPreview(localPath) : Promise.resolve(false);
        }
        return Promise.resolve(false);
      }
      if (nativeAvailable()) return Promise.resolve(RV.Native.openExternal(url)).then(function () { return true; });
      var opened = window.open(url, '_blank', 'noopener,noreferrer');
      if (opened) opened.opener = null;
      return Promise.resolve(true);
    }
    if (href.charAt(0) === '#') {
      if (!switchTab(origin.id)) return Promise.resolve(false);
      return Promise.resolve(jumpToFragment(href.slice(1)));
    }
    if (nativeAvailable()) {
      var path = RV.Native.resolveLocalUrl(href, origin.handle, true);
      if (!path) return Promise.resolve(false);
      if (action === 'new') return Promise.resolve(RV.Native.openLink ? RV.Native.openLink(path) : RV.Native.openPath(path)).then(openHandleTab).then(function (ok) {
        if (ok && href.indexOf('#') >= 0) jumpToFragment(href.slice(href.indexOf('#') + 1));
        return ok;
      });
      if (!switchTab(origin.id)) return Promise.resolve(false);
      return openNativePath(path, true).then(function (ok) {
        if (ok && activeTab === origin && href.indexOf('#') >= 0) jumpToFragment(href.slice(href.indexOf('#') + 1));
        return ok;
      });
    }
    if (origin.folder) {
      var pathInFolder = comparisonFolderPath(origin.folder, href);
      if (pathInFolder === null) return Promise.resolve(false);
      if (action === 'same') {
        if (!switchTab(origin.id)) return Promise.resolve(false);
        return Promise.resolve(openFolderLink(href));
      }
      var root = origin.folder.root;
      var target = new Promise(function (resolve, reject) {
        var isFile = /\.(md|markdown|mdown|mkd|mdwn|txt)$/i.test(pathInFolder);
        (isFile ? root.getFile : root.getDirectory).call(root, pathInFolder, {}, resolve, reject);
      }).then(function (entry) { return entry.isDirectory ? findReadme(entry, 3) : entry; });
      return target.then(function (entry) { return entry ? openFolderEntry(root, entry, true) : false; }).then(function (ok) {
        if (ok && href.indexOf('#') >= 0) jumpToFragment(href.slice(href.indexOf('#') + 1));
        return ok;
      });
    }
    var external = browserLink(href, origin);
    if (!external) return Promise.resolve(false);
    var opened = window.open(external, '_blank', 'noopener,noreferrer');
    if (opened) opened.opener = null;
    return Promise.resolve(true);
  }
  function showLinkMenu(link, x, y, secondary) {
    captureTab();
    var origin = secondary ? comparisonTab() : activeTab;
    if (!origin) return false;
    var href = link.getAttribute('data-native-href') || link.getAttribute('data-comparison-href') || link.getAttribute('href') || '';
    if (secondary && href.indexOf('#comparison-' + origin.id + '-') === 0) href = '#' + href.slice(('#comparison-' + origin.id + '-').length);
    if (!href || /^(javascript:|data:|vbscript:)/i.test(href)) return false;
    if (!linkMenu.node) {
      var menu = document.createElement('div'); menu.id = 'linkContextMenu'; menu.className = 'link-context-menu';
      menu.setAttribute('role', 'menu'); menu.style.position = 'fixed'; menu.hidden = true;
      document.body.appendChild(menu); linkMenu.node = menu;
      menu.addEventListener('keydown', function (event) {
        var buttons = Array.prototype.slice.call(menu.querySelectorAll('button:not(:disabled)'));
        var index = buttons.indexOf(document.activeElement), target;
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); hideLinkMenu(true); return; }
        if (event.key === 'Tab') { hideLinkMenu(false); return; }
        if (event.key === 'ArrowDown') target = buttons[(index + 1) % buttons.length];
        else if (event.key === 'ArrowUp') target = buttons[(index - 1 + buttons.length) % buttons.length];
        else if (event.key === 'Home') target = buttons[0];
        else if (event.key === 'End') target = buttons[buttons.length - 1];
        if (target) { event.preventDefault(); target.focus(); }
      });
    }
    var menu = linkMenu.node;
    linkMenu.link = link; linkMenu.origin = origin; linkMenu.href = href;
    menu.setAttribute('aria-label', tabText('linkMenu.label', 'Open link'));
    menu.textContent = '';
    [['same', 'Open in this tab'], ['new', 'Open in new tab'], ['browser', 'Open in browser']].forEach(function (item) {
      var button = document.createElement('button'); button.type = 'button'; button.setAttribute('role', 'menuitem');
      button.setAttribute('data-link-action', item[0]); button.textContent = tabText('linkMenu.' + item[0], item[1]);
      button.disabled = item[0] === 'browser' && !browserLink(href, origin) &&
        !(nativeAvailable() && typeof RV.Native.previewInBrowser === 'function' &&
          (!RV.Native.canPreviewInBrowser || RV.Native.canPreviewInBrowser()));
      if (button.disabled) button.title = tabText('linkMenu.browserUnavailable', 'This local link has no browser URL');
      button.addEventListener('click', function () {
        hideLinkMenu(false);
        Promise.resolve(openLinkAction(item[0], origin, href)).catch(reportOpen);
      });
      menu.appendChild(button);
    });
    menu.hidden = false;
    var rect = menu.getBoundingClientRect();
    menu.style.left = clamp(x, 8, Math.max(8, window.innerWidth - rect.width - 8)) + 'px';
    menu.style.top = clamp(y, 8, Math.max(8, window.innerHeight - rect.height - 8)) + 'px';
    menu.querySelector('button:not(:disabled)').focus(); return true;
  }
  function wireLinkMenus() {
    function cancelPress() {
      if (linkMenu.press) clearTimeout(linkMenu.press.timer);
      linkMenu.press = null;
    }
    [el.preview, $('comparisonPreview')].filter(Boolean).forEach(function (preview) {
      var secondary = preview !== el.preview;
      preview.addEventListener('contextmenu', function (event) {
        var link = event.target.closest && event.target.closest('a[href]');
        if (!link) return;
        var rect = link.getBoundingClientRect();
        if (showLinkMenu(link, event.clientX || rect.left, event.clientY || rect.bottom, secondary)) event.preventDefault();
      });
      preview.addEventListener('keydown', function (event) {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
        var link = event.target.closest && event.target.closest('a[href]');
        if (!link) return;
        var rect = link.getBoundingClientRect();
        if (showLinkMenu(link, rect.left, rect.bottom, secondary)) event.preventDefault();
      });
      preview.addEventListener('pointerdown', function (event) {
        cancelPress(); if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
        var link = event.target.closest && event.target.closest('a[href]');
        if (!link) return;
        var press = { x: event.clientX, y: event.clientY };
        press.timer = setTimeout(function () {
          linkMenu.press = null;
          if (link.isConnected && showLinkMenu(link, press.x, press.y, secondary)) linkMenu.suppress = Date.now() + 1000;
        }, 550);
        linkMenu.press = press;
      });
      preview.addEventListener('pointermove', function (event) {
        var press = linkMenu.press;
        if (press && (Math.abs(event.clientX - press.x) > 10 || Math.abs(event.clientY - press.y) > 10)) cancelPress();
      });
      ['pointerup', 'pointercancel'].forEach(function (type) { preview.addEventListener(type, cancelPress); });
      preview.addEventListener('click', function (event) {
        if (Date.now() < linkMenu.suppress) { event.preventDefault(); event.stopImmediatePropagation(); linkMenu.suppress = 0; }
      }, true);
    });
    document.addEventListener('pointerdown', function (event) {
      if (linkMenu.node && !linkMenu.node.hidden && !linkMenu.node.contains(event.target)) hideLinkMenu(false);
    });
    window.addEventListener('scroll', cancelPress, true);
    window.addEventListener('resize', function () { cancelPress(); hideLinkMenu(false); });
  }

  /* ---------------------------------------------------------------- helpers */

  function eachNode(selector, fn, root) {
    var nodes = (root || document).querySelectorAll(selector);
    for (var i = 0; i < nodes.length; i++) fn(nodes[i]);
  }

  function now() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  var darkMq = (typeof window.matchMedia === 'function')
    ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function prefersDark() { return !!(darkMq && darkMq.matches); }

  function isDark() {
    return state.theme === 'dark' || (state.theme === 'auto' && prefersDark());
  }

  /* ----------------------------------------------------------------- toasts */

  var TOAST_ICON = { success: 'checkCircle', error: 'alert', warning: 'alert', info: 'info' };

  function toast(message, kind) {
    kind = kind || 'info';
    var node = document.createElement('div');
    node.className = 'toast';
    node.setAttribute('data-kind', kind);
    node.innerHTML = Icons.svg(TOAST_ICON[kind] || 'info', 15) +
      '<span class="toast-msg"></span>';
    node.querySelector('.toast-msg').textContent = message;
    el.toasts.appendChild(node);
    var timer = setTimeout(function () { dismiss(node); }, kind === 'error' ? 6000 : 3200);
    node.addEventListener('click', function () { clearTimeout(timer); dismiss(node); });
    function dismiss(n) {
      n.style.opacity = '0';
      n.style.transform = 'translateY(4px)';
      n.style.transition = 'opacity 140ms ease, transform 140ms ease';
      setTimeout(function () { if (n.parentNode) n.parentNode.removeChild(n); }, 160);
    }
    while (el.toasts.childElementCount > 4) el.toasts.removeChild(el.toasts.firstChild);
  }

  /* ---------------------------------------------------------------- settings */

  function loadSettings() {
    state.sidebar = !isNarrowWorkspace();
    var raw = null;
    try { raw = localStorage.getItem(STORE); } catch (e) { raw = null; }
    if (!raw) return;
    var s;
    try { s = JSON.parse(raw); } catch (e) { return; }
    if (!s || typeof s !== 'object') return;

    state.font = clamp(parseInt(s.font, 10) || 16, FONT_MIN, FONT_MAX);
    state.wrap = !!s.wrap;
    state.sync = s.sync !== false;
    state.dirMode = ['auto', 'ltr', 'rtl'].indexOf(s.dirMode) >= 0 ? s.dirMode : 'auto';
    state.mode = ['split', 'write', 'preview'].indexOf(s.mode) >= 0 ? s.mode : 'split';
    state.theme = ['auto', 'light', 'dark'].indexOf(s.theme) >= 0 ? s.theme : 'auto';
    state.baseUrl = typeof s.baseUrl === 'string' ? s.baseUrl : '';
    manualBaseUrl = state.baseUrl;
    state.editPreview = !!s.editPreview;
    if (typeof s.sidebar === 'boolean') state.sidebar = s.sidebar;
    state.verticalTabs = s.verticalTabs === true;
    if (Number.isFinite(s.verticalTabWidth)) state.verticalTabWidth = clamp(s.verticalTabWidth, TAB_RAIL_MIN, TAB_RAIL_MAX);
    state.split = clamp(parseFloat(s.split) || 50, 15, 85);
    state.locale = I18n.setLocale(s.locale) ? s.locale : 'en';
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORE, JSON.stringify({
        font: state.font, wrap: state.wrap, sync: state.sync, dirMode: state.dirMode,
        mode: focusSnapshot ? focusSnapshot.mode : state.mode, theme: state.theme, baseUrl: manualBaseUrl,
        editPreview: state.editPreview, sidebar: state.sidebar, verticalTabs: state.verticalTabs,
        verticalTabWidth: state.verticalTabWidth, split: state.split,
        locale: I18n.getLocale()
      }));
      return true;
    } catch (e) { return false; }
  }

  /* -------------------------------------------------------------- i18n wiring */

  function applyTranslations(root) {
    root = root || document;
    eachNode('[data-i18n]', function (node) {
      node.textContent = t(node.getAttribute('data-i18n'));
    }, root);
    eachNode('[data-i18n-title]', function (node) {
      node.setAttribute('title', t(node.getAttribute('data-i18n-title')));
    }, root);
    eachNode('[data-i18n-aria]', function (node) {
      node.setAttribute('aria-label', t(node.getAttribute('data-i18n-aria')));
    }, root);
    eachNode('[data-i18n-placeholder]', function (node) {
      node.setAttribute('placeholder', t(node.getAttribute('data-i18n-placeholder')));
    }, root);
    var list = $('helpList');
    if (list && (!root || root === document || root === list)) {
      var items = t('help.items');
      list.innerHTML = '';
      for (var i = 0; i < items.length; i++) {
        var li = document.createElement('li');
        li.innerHTML = items[i];
        list.appendChild(li);
      }
    }
  }

  function applyLocale() {
    var locale = I18n.getLocale();
    var root = document.documentElement;
    root.setAttribute('lang', locale);
    root.setAttribute('dir', I18n.localeDir(locale));
    applyTranslations(document);
    updateThemeButton();
    var select = $('localeSelect');
    if (select) {
      select.innerHTML = '';
      var locales = I18n.locales();
      for (var i = 0; i < locales.length; i++) {
        var opt = document.createElement('option');
        opt.value = locales[i];
        opt.textContent = t('lang.' + locales[i]);
        if (locales[i] === locale) opt.selected = true;
        select.appendChild(opt);
      }
    }
    updateChrome();
    render({ immediate: true });
  }

  /* ------------------------------------------------------------------ chrome */

  function updateChrome() {
    if (state.readingFocus && !state.hasDocument) { setReadingFocus(false); return; }
    el.btnFocus.disabled = !state.hasDocument;
    el.btnFocus.setAttribute('aria-pressed', String(state.readingFocus));
    renderTabs();
    refreshComparison();
    var name = state.hasDocument ? state.name : t('app.name');
    el.fileName.textContent = name;
    el.fileName.title = state.hasDocument ? (activeTab && tabLocation(activeTab) || state.name) : '';

    var sub = !state.hasDocument ? ''
      : (state.dirty ? t('status.unsaved') : t('status.saved'));
    el.fileState.textContent = sub;
    el.fileState.setAttribute('data-state', state.dirty ? 'dirty' : (state.hasDocument ? 'clean' : 'empty'));

    el.btnSave.disabled = !state.hasDocument;
    el.btnSaveAs.disabled = !state.hasDocument;
    el.btnReload.disabled = !state.handle;
    el.btnPrint.disabled = !state.hasDocument;
    el.btnExport.disabled = !state.hasDocument;

    el.statusFile.textContent = state.hasDocument ? state.name : t('status.ready');
    el.statusFile.setAttribute('data-dirty', state.dirty ? '1' : '0');
    el.statusFile.title = state.dirty ? t('status.unsaved') : '';

    document.title = (state.dirty ? '• ' : '') +
      (state.hasDocument ? state.name + ' — ' : '') + t('app.name');

    el.fontValue.textContent = String(state.font);
    el.fontValue.title = t('font.size') + ': ' + state.font;

    el.btnWrap.setAttribute('aria-pressed', state.wrap ? 'true' : 'false');
    el.btnSync.setAttribute('aria-pressed', state.sync ? 'true' : 'false');

    eachNode('[data-mode-btn]', function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-mode-btn') === state.mode ? 'true' : 'false');
    });
    eachNode('[data-dir]', function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-dir') === state.dirMode ? 'true' : 'false');
    });

    el.statusEncoding.textContent = state.hasDocument
      ? (state.encoding ? state.encoding + ' · ' : '') + (state.eol === '\r\n' ? 'CRLF' : 'LF') +
        (state.bom ? ' · BOM' : '')
      : '';
    if (RV.Reading) RV.Reading.workspaceChanged();
    if (RV.Shell) RV.Shell.refresh();
  }

  function setDirty(on) {
    state.dirty = !!on;
    updateChrome();
  }

  /* ------------------------------------------------------------- document I/O */

  // Retain each editing host across switches for selection and composition identity.
  function mountEditor(editor, value) {
    var previous = el.editor;
    if (!editor) {
      editor = previous.cloneNode(false);
      editor.value = value || '';
    }
    if (previous !== editor) {
      previous.removeAttribute('id'); previous.hidden = true; previous.style.display = 'none';
      if (!editor.parentNode) previous.parentNode.appendChild(editor);
    }
    editor.id = 'editor'; editor.hidden = false; editor.style.removeProperty('display');
    editor.setAttribute('data-wrap', state.wrap ? '1' : '0');
    el.editor = editor;
    if (!editor._rvWired) wireEditor();
    if (activeTab) activeTab.editor = editor;
    if (previous !== editor && !tabs.some(function (tab) { return tab.editor === previous; }) && previous.parentNode) previous.parentNode.removeChild(previous);
  }

  function formatChoice(format) {
    return typeof format === 'string' && /^(markdown|json|ini|text|code:[a-z0-9-]+)$/.test(format) ? format : '';
  }
  function documentFormat(name, source) {
    var language = Code.language(name, source);
    if (!language && !/\.(?:md|markdown|mdown|mdwn|mkd)$/i.test(name) && !/^readme(?:\.txt)?$/i.test(name) &&
        VisualPreview.isSvg(source)) return 'code:xml';
    if (language && !/\.(?:conf|cfg|cnf|properties)$/i.test(name)) return 'code:' + language;
    var detected = Structured.detect(name, source);
    return language && detected === 'text' ? 'code:' + language : detected;
  }
  function isSupportedDocument(name) {
    return !!Code.language(name, '') || Structured.detect(name, '') !== 'text';
  }
  function detectedFormat(doc) {
    return !doc.formatOverride && (doc.format === 'json' && !/\.json$/i.test(doc.name) ||
      doc.format === 'ini' && !/\.ini$/i.test(doc.name));
  }
  function createFileView(doc, source, options) {
    options = options || {};
    if (doc.format === 'ini' || doc.format === 'json') {
      options.detected = detectedFormat(doc);
      return Structured.create(document, doc.format, source, doc.name, t, options);
    }
    return Code.create(document, doc.format, source, doc.name, t, hl, options);
  }

  function addFileViewSwitch(view, visual, onChange) {
    var heading = view.element.querySelector('.structured-heading');
    var group = document.createElement('div');
    group.className = 'file-view-switch';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', t('visual.mode'));
    ['preview', 'code'].forEach(function (mode) {
      var button = document.createElement('button');
      var pressed = (mode === 'preview') === visual;
      button.type = 'button';
      button.className = 'btn';
      button.dataset.fileView = mode;
      button.textContent = t('visual.' + mode);
      button.setAttribute('aria-pressed', String(pressed));
      if (!pressed) button.addEventListener('click', function () { onChange(mode); });
      group.appendChild(button);
    });
    heading.appendChild(group);
  }

  function createVisualView(type, doc, src) {
    var view = VisualPreview.create(document, type, src, doc.name, t, nativeAvailable() ? RV.Native : null, doc.handle);
    var heading = document.createElement('div');
    heading.className = 'structured-heading';
    var name = document.createElement('bdi');
    name.className = 'structured-name';
    name.textContent = doc.name;
    heading.appendChild(name);
    var badge = document.createElement('span');
    badge.className = 'structured-format';
    badge.textContent = type.toUpperCase();
    heading.appendChild(badge);
    view.element.prepend(heading);
    return view;
  }

  function setDoc(text, name, handle, meta) {
    closePreviewFormat();
    state.documentId++;
    if (activeTab) { activeTab.tocCollapsed = []; activeTab.structuredFolds = null; activeTab.showSource = false; }
    var oldEditor = el.editor;
    mountEditor(null, text);
    resetUndo();
    if (!tabs.some(function (tab) { return tab.editor === oldEditor; }) && oldEditor.parentNode) oldEditor.parentNode.removeChild(oldEditor);
    state.name = name || '';
    state.draftName = !!(meta && meta.draftName);
    state.formatOverride = formatChoice(meta && meta.formatOverride);
    var previousFormat = formatChoice(meta && meta.format);
    state.format = state.formatOverride || (previousFormat === 'json' || previousFormat === 'ini' ? previousFormat : documentFormat(state.name, text));
    state.saved = text;
    state.needsSave = false;
    state.handle = handle || null;
    state.folder = null;
    if (state.autoBase) { state.baseUrl = ''; el.baseUrl.value = ''; state.autoBase = false; }
    applyHandleBase(handle);
    state.hasDocument = true;
    state.bom = !!(meta && meta.bom);
    state.eol = (meta && meta.eol) || '\n';
    state.encoding = (meta && meta.encoding) || 'utf-8';
    state.diskBytes = meta && meta.bytes || null;
    state.lines = text ? text.split('\n').length : 1;
    setDirty(false);
    el.editor.scrollTop = 0;
    el.previewScroll.scrollTop = 0;
    el.emptyState.hidden = true;
    el.previewScroll.removeAttribute('data-empty');
    updateChrome();
    render({ immediate: true });
  }

  function setEmpty() {
    closePreviewFormat();
    state.documentId++;
    if (activeTab) { activeTab.tocCollapsed = []; activeTab.showSource = false; }
    var oldEditor = el.editor;
    mountEditor(null, '');
    resetUndo();
    if (!tabs.some(function (tab) { return tab.editor === oldEditor; }) && oldEditor.parentNode) oldEditor.parentNode.removeChild(oldEditor);
    state.name = '';
    state.draftName = true;
    state.format = 'markdown';
    state.formatOverride = '';
    state.saved = '';
    state.needsSave = false;
    state.handle = null;
    state.hasDocument = false;
    state.bom = false;
    state.eol = '\n';
    state.encoding = '';
    state.diskBytes = null;
    state.tasks = [];
    state.tasksOk = true;
    state.taskReason = '';
    setDirty(false);
    el.emptyState.hidden = false;
    el.previewScroll.setAttribute('data-empty', '1');
    updateChrome();
    render({ immediate: true });
  }

  var restoringEdit = false;
  function editorSnapshot(editor) {
    editor = editor || el.editor;
    return { source: editor.value, start: editor.selectionStart, end: editor.selectionEnd,
      direction: editor.selectionDirection, top: editor.scrollTop };
  }
  function resetUndo() {
    if (!activeTab) return;
    activeTab.undo = []; activeTab.redo = []; activeTab.lastEdit = editorSnapshot();
    activeTab.editType = null;
  }
  function trimUndo(pile, tab) {
    tab = tab || activeTab;
    var other = pile === tab.undo ? tab.redo : tab.undo;
    var all = pile.concat(other);
    var size = all.reduce(function (sum, item) { return sum + item.source.length * 2; }, 0);
    while (pile.length + other.length > 100 || size > 4 * 1024 * 1024) {
      var oldest = other.length ? other.shift() : pile.shift();
      size -= oldest.source.length * 2;
    }
  }
  function recordEdit(inputType) {
    if (!activeTab || restoringEdit) return;
    var previous = activeTab.lastEdit;
    if (previous && previous.source !== el.editor.value) {
      var timestamp = Date.now();
      var coalesce = inputType === 'insertText' && activeTab.editType === inputType &&
        timestamp - activeTab.editTime < 500 && previous.start === previous.end && previous.start === activeTab.editCaret;
      if (!coalesce) activeTab.undo.push(previous);
      activeTab.redo = [];
      trimUndo(activeTab.undo);
      activeTab.editType = inputType; activeTab.editTime = timestamp; activeTab.editCaret = el.editor.selectionEnd;
    }
    activeTab.lastEdit = editorSnapshot();
  }
  function undoEdit(redo) {
    if (!activeTab) return false;
    var from = redo ? activeTab.redo : activeTab.undo;
    if (!from || !from.length) return false;
    var to = redo ? activeTab.undo : activeTab.redo;
    var snapshot = from.pop();
    to.push(editorSnapshot());
    trimUndo(to);
    activeTab.editType = null;
    el.editor.value = snapshot.source;
    el.editor.setSelectionRange(snapshot.start, snapshot.end, snapshot.direction);
    el.editor.scrollTop = snapshot.top;
    activeTab.lastEdit = snapshot;
    restoringEdit = true;
    try { markDirtyFromValue(); } finally { restoringEdit = false; }
    render({ immediate: true }); return true;
  }

  function undoFromMenu(redo) {
    undoEdit(redo);
    var input = state.mode === 'preview' ? (structuredPreview && structuredPreview.input || el.previewScroll) : el.editor;
    input.focus({ preventScroll: true });
  }

  function markDirtyFromValue(inputType) {
    recordEdit(inputType);
    if (!state.hasDocument) {
      state.hasDocument = el.editor.value.length > 0;
      if (state.hasDocument) {
        state.name = 'README.md';
        state.saved = '';
        el.emptyState.hidden = true;
        el.previewScroll.removeAttribute('data-empty');
      }
    }
    setDirty(state.needsSave || (state.hasDocument ? el.editor.value !== state.saved : el.editor.value.length > 0));
  }

  function readHandle(handle, quiet) {
    var documentId = state.documentId;
    var source = el.editor.value;
    return handle.getFile().then(function (file) {
      if (state.documentId !== documentId || el.editor.value !== source) return false;
      return loadFile(file, handle, quiet);
    });
  }

  function loadFile(file, handle, quiet) {
    if (!file) return Promise.resolve(false);
    var documentId = state.documentId;
    var source = el.editor.value;
    return file.arrayBuffer().then(function (buf) {
      if (state.documentId !== documentId || el.editor.value !== source) return false;
      var bytes = new Uint8Array(buf);
      var decoded = Encoding.decode(bytes);
      decoded.bytes = bytes;
      if (decoded.binary) {
        toast(t('error.binary', { name: file.name || '' }), 'error');
        return false;
      }
      if (handle && state.handle === handle) {
        decoded.formatOverride = state.formatOverride;
      }
      setDoc(decoded.text, file.name || 'README.md', handle || null, decoded);
      trackModified();
      if (quiet) return true;
      pushHistory();
      rememberRecent();
      toast(t('info.opened', { name: state.name }), 'success');
      return true;
    }).catch(function (err) {
      toast(t('error.open', {
        name: file.name || '',
        reason: (err && err.message) || String(err)
      }), 'error');
      return false;
    });
  }

  function pickOpen() {
    if (nativeAvailable()) return RV.Native.pickOpen().then(openHandleTab).catch(reportOpen);
    if (typeof window.showOpenFilePicker === 'function') {
      return window.showOpenFilePicker({ multiple: false })
        .then(function (handles) { return openHandleTab(handles && handles[0]); }).catch(reportOpen);
    }
    el.fileInput.click();
  }

  function openNativePath(path, fromLink, inNewTab) {
    if (inNewTab) return RV.Native.openPath(path).then(openHandleTab).catch(function (err) { reportOpen(err, path); return false; });
    return replaceFromPath(path, fromLink && RV.Native.openLink ? RV.Native.openLink : RV.Native.openPath);
  }

  function replaceFromPath(path, opener) {
    return confirmDiscard().then(function (proceed) {
      if (!proceed) return false;
      var documentId = state.documentId;
      var source = el.editor.value;
      return opener(path).then(function (h) {
        if (!h || state.documentId !== documentId || el.editor.value !== source) return false;
        return readHandle(h);
      });
    }).catch(function (err) { reportOpen(err, path); return false; });
  }

  function reloadFromDisk() {
    if (!state.handle) { toast(t('error.reload'), 'warning'); return; }
    var handle = state.handle;
    confirmDiscard().then(function (proceed) {
      if (!proceed || state.handle !== handle) return;
      readHandle(handle, true).then(function (ok) {
        if (ok) toast(t('info.reloaded', { name: state.name }), 'success');
      }).catch(function (err) {
        toast(t('error.read', { name: state.name }) + ': ' + ((err && err.message) || err), 'error');
      });
    });
  }

  /* -------------------------------------------------------------------- save */

  function download(text, name, mime) {
    if (nativeAvailable()) return RV.Native.download(text, name, mime);
    if (RV.Android && RV.Android.available()) return RV.Android.download(text, name, mime);
    var blob = new Blob([text], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.target = '_blank';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    return Promise.resolve(true);
  }

  /**
   * Save the document. Resolves true when the file on disk (or the download) now matches the
   * editor, false when the user cancelled or the write failed.
   */
  var pendingSave = null;

  function save(forceNew) {
    if (pendingSave) return pendingSave;
    pendingSave = saveDocument(forceNew).finally(function () { pendingSave = null; });
    return pendingSave;
  }

  function saveDocument(forceNew) {
    if (!state.hasDocument) return Promise.resolve(false);
    var text = el.editor.value;
    var documentId = state.documentId;
    var name = state.name;
    var payload = Encoding.encode(text, { bom: state.bom, eol: state.eol });
    var mime = (state.format === 'json' ? 'application/json' : state.format === 'markdown' ? 'text/markdown' : 'text/plain') + ';charset=utf-8';
    var payloadBlob = new Blob([payload], { type: mime });
    var originalHandle = state.handle, diskBytes = state.diskBytes;

    var finish = function (handle, bytes) {
      if (state.documentId !== documentId) return true;
      state.saved = text;
      state.needsSave = false;
      state.draftName = false;
      state.handle = handle || null;
      state.diskBytes = bytes || null;
      state.name = handle ? handle.name : name;
      if (state.name !== name && !state.formatOverride) state.format = documentFormat(state.name, text);
      applyHandleBase(handle);
      if (state.name !== name || (handle && handle.baseUrl)) render({ immediate: true });
      state.encoding = 'utf-8';
      trackModified();
      setDirty(el.editor.value !== text);
      saveSettings();
      toast(t('info.saved', { name: state.name }), 'success');
      return true;
    };

    function fallback() {
      return download(payload, name || 'README.md', mime)
        .then(function () { return finish(null); })
        .catch(function (error) {
          toast(t('error.save', { name: name, reason: error.message }), 'error');
          return false;
        });
    }

    function conflict() { var error = new Error('The file changed on disk.'); error.name = 'FileConflictError'; return error; }
    function checkDisk(h, overwrite) {
      // Native desktop commits check a SHA-256 revision in Rust as well as after staging.
      if (overwrite || h !== originalHandle || !diskBytes || !h.getFile ||
          (nativeAvailable() && h.path && !/^content:/i.test(h.path))) return Promise.resolve();
      return h.getFile().then(function (file) { return file.arrayBuffer(); }).then(function (buffer) {
        var current = new Uint8Array(buffer);
        if (current.length !== diskBytes.length) throw conflict();
        for (var i = 0; i < current.length; i++) if (current[i] !== diskBytes[i]) throw conflict();
      }).catch(function (error) {
        if (error && error.name === 'NotFoundError') throw conflict();
        throw error;
      });
    }
    function savedBytes() {
      if (payloadBlob.arrayBuffer) return payloadBlob.arrayBuffer().then(function (buffer) { return new Uint8Array(buffer); });
      return new Promise(function (resolve, reject) {
        var reader = new FileReader();
        reader.onload = function () { resolve(new Uint8Array(reader.result)); };
        reader.onerror = function () { reject(reader.error); };
        reader.readAsArrayBuffer(payloadBlob);
      });
    }
    var writeTo = function (h, overwrite) {
      return checkDisk(h, overwrite).then(function () {
        return h.createWritable({ overwrite: !!overwrite, expectedBytes: h === originalHandle ? diskBytes : null });
      }).then(function (w) {
        return w.write(payloadBlob)
          .then(savedBytes).then(function (bytes) { return w.close().then(function () { return bytes; }); });
      }).then(function (bytes) { return finish(h, bytes); }).catch(function (err) {
        if (err && err.name === 'FileConflictError') {
          if (state.documentId !== documentId) return false;
          return askConfirm({ title: t('conflict.title'), body: t('conflict.body', { name: name }),
            saveLabel: t('action.saveAs'), discardLabel: t('conflict.overwrite') }).then(function (choice) {
            if (choice === 'discard') return writeTo(h, true);
            return choice === 'save' ? chooseSave() : false;
          });
        }
        // Permission lost (e.g. the file moved): fall back to a download instead of failing.
        if (!nativeAvailable() && err && (err.name === 'NotAllowedError' || err.name === 'NotFoundError')) {
          return fallback();
        }
        toast(t('error.save', {
          name: state.name,
          reason: (err && err.message) || String(err)
        }), 'error');
        return false;
      });
    };

    if (!forceNew && state.handle && !(nativeAvailable() && state.handle.writable === false)) {
      return writeTo(state.handle);
    }

    return chooseSave();
    function chooseSave() {
      if (nativeAvailable()) {
        return RV.Native.pickSave(name, mime).then(function (h) {
          return h ? writeTo(h) : false;
        }).catch(function (err) {
          if (err && err.name === 'AbortError') return false;
          toast(t('error.save', { name: name, reason: (err && err.message) || String(err) }), 'error');
          return false;
        });
      }

      if (typeof window.showSaveFilePicker === 'function') {
        return window.showSaveFilePicker({
          suggestedName: name
        }).then(function (h) {
          return h ? writeTo(h) : false;
        }).catch(function (err) {
          if (err && err.name === 'AbortError') return false;
          return fallback();
        });
      }

      return fallback();
    }
  }

  function prepareDocumentSnapshot(onReady) {
    render({ sync: true });
    var structured = !!structuredPreview;
    if (structuredPreview && structuredPreview.complete) structuredPreview.complete();
    var src = el.editor.value;
    var snapshot = el.preview.cloneNode(true);
    if (structuredPreview && (structuredPreview.input || structuredPreview.dispose)) {
      snapshot.replaceChildren(createFileView(state, src).element);
    }
    var exportName = state.name, exportTheme = isDark() ? 'dark' : 'light';
    var exportDir = state.dirMode === 'auto' ? Direction.dominantDir(src) : state.dirMode;
    var fontSnapshot = RV.Fonts ? RV.Fonts.snapshot() : {};
    var needsFonts = !!(RV.Fonts && (fontSnapshot.latin || fontSnapshot.persian));
    var needsDiagrams = !!(RV.Diagrams && snapshot.querySelector('.code-block[data-lang="mermaid"]'));
    function finish() {
      var exportFonts = RV.Fonts ? RV.Fonts.exportCss(fontSnapshot) : '';
      if (needsDiagrams) RV.Diagrams.cleanExport(snapshot);
      eachNode('.section-tools, .preview-edit-tools, .preview-edit-control, .file-view-switch', function (node) { node.remove(); }, snapshot);
      eachNode('mark.rv-find', function (node) { node.replaceWith(document.createTextNode(node.textContent)); }, snapshot);
      eachNode('[data-preview-fold]', function (node) { node.removeAttribute('data-preview-fold'); }, snapshot);
      eachNode('.section-folded', function (node) { node.classList.remove('section-folded'); }, snapshot);
      eachNode('input[type=checkbox]', function (box) {
        if (box.checked) box.setAttribute('checked', '');
        else box.removeAttribute('checked');
        box.disabled = true;
      }, snapshot);
      var result = {
        title: exportName || 'README',
        html: snapshot.innerHTML,
        structured: structured,
        fontCss: exportFonts,
        theme: exportTheme,
        lang: Direction.detectLanguage(src),
        dir: exportDir,
        locale: I18n.getLocale()
      };
      return onReady ? onReady(result) : result;
    }
    if (!needsFonts && !needsDiagrams) return finish();
    return Promise.resolve()
      .then(function () { return needsFonts ? RV.Fonts.ready() : null; })
      .then(function () { return needsDiagrams ? RV.Diagrams.render(snapshot) : null; })
      .then(finish);
  }

  function exportHtml() {
    if (!state.hasDocument) return;
    return prepareDocumentSnapshot(function (snap) {
      var doc = Exporter.build(snap);
      var base = (snap.title || 'README').replace(/(.)\.[^.]+$/, '$1').trim();
      var name = (base || 'README') + '.html';
      return download(doc, name, 'text/html;charset=utf-8').then(function () {
        toast(t('info.exported', { name: name }), 'success');
      }).catch(function (error) {
        if (error && error.name === 'AbortError') return;
        toast(t('error.save', { name: name, reason: error.message }), 'error');
      });
    });
  }

  /* --------------------------------------------------- print preview & PDF */

  var PRINT_STORAGE_KEY = 'rv.print';
  var printState = {
    focus: null,
    mode: 'print',
    snapshot: null,
    options: Print ? Print.normalizeOptions() : null,
    previousTitle: null,
    restoreTheme: false,
    requestId: 0,
    scaleTimer: 0
  };

  function loadPrintOptions() {
    if (!Print) return null;
    try {
      var raw = localStorage.getItem(PRINT_STORAGE_KEY);
      if (raw) return Print.normalizeOptions(JSON.parse(raw));
    } catch (e) { void 0; }
    return Print.normalizeOptions();
  }

  function savePrintOptions(options) {
    try { localStorage.setItem(PRINT_STORAGE_KEY, JSON.stringify(options)); } catch (e) { void 0; }
  }

  function applyPrintOptionsToForm(options) {
    if (!options) return;
    $('printPaper').value = options.paper;
    $('printOrientation').value = options.orientation;
    $('printMargins').value = options.margins;
    $('printTheme').value = options.theme;
    $('printScale').value = String(options.scale);
    $('printScaleValue').textContent = options.scale + '%';
    $('printHeader').checked = !!options.includeHeader;
    $('printShowLinks').checked = !!options.showLinks;
  }

  function readPrintOptionsFromForm() {
    if (!Print) return null;
    return Print.normalizeOptions({
      paper: $('printPaper').value,
      orientation: $('printOrientation').value,
      margins: $('printMargins').value,
      theme: $('printTheme').value,
      scale: Number($('printScale').value),
      includeHeader: $('printHeader').checked,
      showLinks: $('printShowLinks').checked
    });
  }

  function formatPageCount(count) {
    return t(count === 1 ? 'print.pages' : 'print.pagesPlural', { count: count });
  }

  function updatePrintPageMetrics() {
    if (!Print || el.printPreviewModal.hidden) return;
    var frame = $('printPreviewFrame');
    var sheet = $('printSheet');
    var guides = $('printPageGuides');
    var opts = printState.options || Print.normalizeOptions();
    var dim = Print.dimensionsMm(opts);
    var sheetWidth = sheet.clientWidth || (opts.orientation === 'landscape' ? 760 : 620);
    var singlePageHeight = Math.max(320, Math.round(sheetWidth * (dim.heightMm / dim.widthMm)));
    var contentHeight = singlePageHeight;
    try {
      var doc = frame.contentDocument;
      if (doc && doc.documentElement) {
        frame.style.height = '1px';
        var measured = Math.max(doc.documentElement.scrollHeight || 0, doc.body ? doc.body.scrollHeight : 0);
        if (measured > 0) contentHeight = Math.max(singlePageHeight, measured);
      }
    } catch (e) { void 0; }
    frame.style.height = contentHeight + 'px';
    var pages = Print.estimatePages(contentHeight, sheetWidth, opts);
    $('printPageCount').textContent = formatPageCount(pages);
    guides.replaceChildren();
    for (var i = 1; i < pages; i++) {
      var line = document.createElement('div');
      line.className = 'print-page-guide';
      line.style.top = Math.round(i * singlePageHeight) + 'px';
      guides.appendChild(line);
    }
  }

  function refreshPrintPreview() {
    if (!Print || !printState.snapshot) return;
    var opts = printState.options || Print.normalizeOptions();
    var resolvedTheme = Print.resolveTheme(opts, printState.snapshot.theme);
    var sheet = $('printSheet');
    sheet.setAttribute('data-print-theme', resolvedTheme);
    sheet.style.maxWidth = opts.orientation === 'landscape' ? '820px' : '640px';
    $('printScaleValue').textContent = opts.scale + '%';
    $('printFileName').textContent = Print.suggestedPdfName(printState.snapshot.title);
    var html = Print.buildPreviewDocument(printState.snapshot, opts);
    var frame = $('printPreviewFrame');
    frame.srcdoc = html;
    $('printPageCount').textContent = formatPageCount(1);
  }

  function cleanupPrintSurface() {
    if (printState.previousTitle !== null) {
      document.title = printState.previousTitle;
      printState.previousTitle = null;
    }
    if (printState.restoreTheme) {
      printState.restoreTheme = false;
      applyTheme();
    }
    document.documentElement.removeAttribute('data-rv-printing');
    var style = $('printPageStyle');
    if (style && style.parentNode) style.parentNode.removeChild(style);
    if (el.printSurface) {
      el.printSurface.hidden = true;
      el.printSurface.replaceChildren();
    }
  }

  async function openPrintPreview(mode) {
    if (!state.hasDocument || !Print) return;
    var requestId = ++printState.requestId;
    printState.mode = mode === 'pdf' ? 'pdf' : 'print';
    printState.focus = document.activeElement;
    if (RV.Shell) {
      printState.focus = RV.Shell.popupFocusTarget(printState.focus);
      RV.Shell.close();
    }
    printState.options = loadPrintOptions();
    applyPrintOptionsToForm(printState.options);
    var isPdf = printState.mode === 'pdf';
    $('printPreviewTitle').textContent = t(isPdf ? 'print.titlePdf' : 'print.title');
    $('btnPrintPdf').classList.toggle('btn-primary', isPdf);
    $('btnPrintNow').classList.toggle('btn-primary', !isPdf);
    var snap = await prepareDocumentSnapshot();
    if (requestId !== printState.requestId || !state.hasDocument) return;
    printState.snapshot = snap;
    el.printPreviewModal.hidden = false;
    refreshPrintPreview();
    (isPdf ? $('btnPrintPdf') : $('btnPrintNow')).focus();
  }

  function closePrintPreview() {
    printState.requestId++;
    clearTimeout(printState.scaleTimer);
    if (!el.printPreviewModal || el.printPreviewModal.hidden) return;
    el.printPreviewModal.hidden = true;
    printState.snapshot = null;
    $('printPreviewFrame').srcdoc = '';
    $('printPageGuides').replaceChildren();
    cleanupPrintSurface();
    var target = printState.focus && printState.focus.getClientRects && printState.focus.getClientRects().length
      ? printState.focus : $('brandMark');
    printState.focus = null;
    if (target && typeof target.focus === 'function') {
      try { target.focus(); } catch (e) { void 0; }
    }
  }

  async function executePrint(asPdf) {
    if (!Print || !state.hasDocument) return;
    var snap = printState.snapshot || await prepareDocumentSnapshot();
    var opts = readPrintOptionsFromForm() || printState.options || Print.normalizeOptions();
    printState.options = opts;
    savePrintOptions(opts);
    if (asPdf && RV.Native && typeof RV.Native.exportPdf === 'function') {
      try {
        var htmlDoc = Print.buildPreviewDocument(snap, opts, 'print');
        var pdfName = Print.suggestedPdfName(snap.title);
        var saved = await RV.Native.exportPdf(htmlDoc, pdfName, opts);
        if (saved) toast(t('info.exported', { name: pdfName }), 'success');
        return;
      } catch (error) {
        if (error && error.name === 'AbortError') return;
        toast(t('error.save', { name: Print.suggestedPdfName(snap.title), reason: error.message || String(error) }), 'error');
        return;
      }
    }
    cleanupPrintSurface();
    var surface = Print.buildPrintSurface(snap, opts);
    el.printSurface.setAttribute('dir', surface.dir);
    el.printSurface.setAttribute('data-theme', surface.theme);
    el.printSurface.innerHTML = surface.html;
    el.printSurface.hidden = false;
    var style = document.createElement('style');
    style.id = 'printPageStyle';
    style.textContent = surface.css;
    document.head.appendChild(style);
    if (document.documentElement.getAttribute('data-theme') !== surface.theme) {
      printState.restoreTheme = true;
      document.documentElement.setAttribute('data-theme', surface.theme);
      el.hljsLight.disabled = surface.theme === 'dark';
      el.hljsDark.disabled = surface.theme !== 'dark';
    }
    document.documentElement.setAttribute('data-rv-printing', '1');
    if (asPdf) {
      printState.previousTitle = document.title;
      document.title = Print.suggestedPdfBaseName(snap.title);
      toast(t('print.pdfHint', { name: Print.suggestedPdfName(snap.title) }));
    }
    try {
      if (typeof window.print === 'function') window.print();
    } catch (e) {
      cleanupPrintSurface();
    }
  }

  /* --------------------------------------------------------- confirm dialog */

  var confirmState = { resolve: null, focus: null };

  function askConfirm(opts) {
    return new Promise(function (resolve) {
      confirmState.resolve = resolve;
      confirmState.focus = document.activeElement;
      $('confirmTitle').textContent = opts.title;
      $('confirmBody').textContent = opts.body;
      $('confirmIcon').innerHTML = Icons.svg(opts.icon || 'alert', 18);
      el.btnConfirmSave.hidden = opts.hideSave === true;
      el.btnConfirmSave.textContent = opts.saveLabel || t('action.save');
      el.btnConfirmDiscard.textContent = opts.discardLabel || t('action.discard');
      el.confirmModal.hidden = false;
      (opts.hideSave ? el.btnConfirmDiscard : el.btnConfirmSave).focus();
    });
  }

  function closeConfirm(value) {
    if (el.confirmModal.hidden) return;
    el.confirmModal.hidden = true;
    var resolve = confirmState.resolve;
    confirmState.resolve = null;
    if (resolve) resolve(value);
    if (confirmState.focus && typeof confirmState.focus.focus === 'function') {
      try { confirmState.focus.focus(); } catch (e) { void 0; }
    }
    confirmState.focus = null;
  }

  /** Resolve true when it is safe to throw the current document away. */
  var pendingDiscard = null;
  function confirmDiscard() {
    if (pendingDiscard) return pendingDiscard;
    if (!state.dirty) return Promise.resolve(true);
    pendingDiscard = askConfirm({
      title: t('unsaved.title'),
      body: t('unsaved.body', { name: state.name || 'README.md' }) + ' ' + t('unsaved.question'),
      icon: 'alert'
    }).then(function (choice) {
      if (choice === 'discard') return true;
      if (choice === 'save') return save(false).then(function (ok) { return ok && !state.dirty; });
      return false;
    }).finally(function () { pendingDiscard = null; });
    return pendingDiscard;
  }

  /* -------------------------------------------------------- render pipeline */

  /** Exact source line of every top-level token (raws are verbatim and contiguous). */
  function locateTokens(tokens, src) {
    var out = [];
    var cursor = 0;
    var line = 0;
    for (var i = 0; i < tokens.length; i++) {
      var raw = tokens[i].raw || '';
      var idx = raw ? src.indexOf(raw, cursor) : -1;
      var exact = idx >= 0 && !src.slice(cursor, idx).trim();
      if (idx < 0) idx = cursor;
      line += Tasks.countNewlines(src.slice(cursor, idx));
      out.push({ line: line, start: idx, exact: exact });
      cursor = idx + raw.length;
      line += Tasks.countNewlines(raw);
    }
    return out;
  }

  function errorBlock(err) {
    return '<div class="code-block"><div class="code-bar"><span class="code-lang">error</span></div>' +
      '<pre dir="ltr"><code>' + esc(t('error.parse', { reason: (err && err.message) || err })) +
      '</code></pre></div>\n';
  }

  function applyBlockDirection(node, mode) {
    if (mode !== 'auto') { node.setAttribute('dir', mode); return; }
    if (node.tagName === 'PRE' || node.classList.contains('code-block')) {
      node.setAttribute('dir', 'ltr');
      return;
    }
    var text = node.textContent || '';
    var dir = node.classList.contains('table-wrap') ? Direction.dominantDir(text) : Direction.blockDir(text);
    if (dir) node.setAttribute('dir', dir);
    else node.removeAttribute('dir');
  }

  function enhanceLinks(root) {
    root = root || el.preview;
    var base = state.baseUrl;
    var links = root.querySelectorAll('a[href]');
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      var href = a.getAttribute('href') || '';
      if (href.charAt(0) === '#') continue;
      // In-app folder navigation cancels this fallback when the file is accessible.
      if (!nativeAvailable()) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer nofollow');
      }
      if (nativeAvailable() || (state.folder && !/^[a-z][a-z\d+.-]*:|^\/\//i.test(href))) {
        a.setAttribute('data-native-href', href);
        if (/^https?:|^mailto:/i.test(href)) {
          a.setAttribute('rel', 'noopener noreferrer nofollow');
          a.setAttribute('data-external', '1');
        }
        continue;
      }
      var resolved = resolveUrl(href, base);
      if (resolved) a.setAttribute('href', resolved);
      if (/^https?:/i.test(resolved)) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer nofollow');
        a.setAttribute('data-external', '1');
      }
    }
    if (state.folder && !nativeAvailable()) { loadFolderImages(root); return; }
    if (!base && !nativeAvailable()) return;
    var imgs = root.querySelectorAll('img[src]');
    for (var j = 0; j < imgs.length; j++) {
      var src = imgs[j].getAttribute('src') || '';
      var r = nativeAvailable()
        ? (/^(?:https?:|data:image\/)/i.test(src) ? src : RV.Native.assetUrl(src, state.handle))
        : resolveUrl(src, base);
      if (nativeAvailable() && !r) imgs[j].removeAttribute('src');
      if (r) imgs[j].setAttribute('src', r);
    }
  }

  function resolveUrl(href, base) {
    if (!base) return href;
    if (/^(https?:|file:|data:|mailto:|#)/i.test(href)) return href;
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return href;
    try { return new URL(href, base).href; } catch (e) { return href; }
  }

  function measureParts() {
    var box = el.previewScroll.getBoundingClientRect();
    var base = el.previewScroll.scrollTop;
    for (var i = 0; i < state.anchors.length; i++) {
      var rect = state.anchors[i].el.getBoundingClientRect();
      state.anchors[i].top = rect.top - box.top + base;
      state.anchors[i].height = Math.max(1, rect.height);
    }
  }

  /** Match rendered checkboxes to source offsets, and switch interactive editing on or off. */
  function bindTasks(tokens, src) {
    var result = Tasks.collectTasks(tokens, src);
    var boxes = el.preview.querySelectorAll('input[data-rv-task]');
    var ok = result.ok && boxes.length === result.tasks.length && boxes.length === md.taskCount();
    var reason = result.reason || '';
    if (ok) {
      for (var i = 0; i < boxes.length; i++) {
        if (boxes[i].checked !== result.tasks[i].checked) {
          ok = false;
          reason = 'preview and source disagree';
          break;
        }
      }
    }
    state.taskSource = src;
    state.tasks = result.tasks;
    state.tasksOk = ok;
    state.taskReason = reason;
    applyTaskMode();
    updateTaskStats();
  }

  function applyTaskMode() {
    var usable = state.editPreview && state.tasksOk;
    el.preview.setAttribute('data-edit', usable ? '1' : '0');
    var boxes = el.preview.querySelectorAll('input[data-rv-task]');
    for (var i = 0; i < boxes.length; i++) boxes[i].disabled = !usable;

    el.btnEdit.setAttribute('aria-pressed', state.editPreview ? 'true' : 'false');
    el.editBadge.hidden = !state.editPreview;
    if (!state.editPreview) return;
    if (state.tasksOk) {
      el.editBadge.setAttribute('data-kind', 'on');
      el.editBadge.setAttribute('title', t('edit.on'));
    } else {
      el.editBadge.setAttribute('data-kind', 'warn');
      el.editBadge.setAttribute('title', t('edit.unavailable', { reason: state.taskReason }));
    }
  }

  function updateTaskStats() {
    var done = 0;
    for (var i = 0; i < state.tasks.length; i++) if (state.tasks[i].checked) done++;
    el.statusTasks.textContent = state.tasks.length
      ? t('status.tasks', { count: state.tasks.length, done: done })
      : '';
  }

  var previewBlocks = [], previewContext = '', previewFolder = null;
  function reconcileBlocks(blocks) {
    var retained = new Set();
    blocks.forEach(function (block) { block.nodes.forEach(function (node) { retained.add(node); }); });
    Array.prototype.slice.call(el.preview.childNodes).forEach(function (node) {
      if (!retained.has(node)) el.preview.removeChild(node);
    });
    var focused = el.preview.contains(document.activeElement) ? document.activeElement : null;
    var cursor = el.preview.firstChild;
    if (!cursor) {
      var fragment = document.createDocumentFragment();
      blocks.forEach(function (block) { block.nodes.forEach(function (node) { fragment.appendChild(node); }); });
      el.preview.appendChild(fragment);
    } else {
      blocks.forEach(function (block) {
        block.nodes.forEach(function (node) {
          if (node !== cursor) el.preview.insertBefore(node, cursor);
          cursor = node.nextSibling;
        });
      });
    }
    if (focused && focused.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
    folderUrls = folderUrls.filter(function (item) {
      if (item.img.isConnected) return true;
      URL.revokeObjectURL(item.url); return false;
    });
  }

  var structuredPreview = null;
  var inlineCodeView = null;
  var mountedVisual = null;
  var structuredMeasureFrame = 0;
  var previewEditTargets = new WeakMap();
  var previewEdit = null;

  function previewEditButton(parent, range) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn preview-edit-control';
    button.title = range.label;
    button.setAttribute('aria-label', range.label);
    if (range.type) button.textContent = t('previewEdit.short');
    else button.innerHTML = Icons.svg('pencil', 14);
    parent.appendChild(button);
    previewEditTargets.set(button, range);
    return button;
  }

  function openPreviewEdit(range, trigger) {
    if (!state.editPreview) return;
    if (range.documentId !== state.documentId || range.source !== el.editor.value) {
      toast(t('edit.stale'), 'warning'); scheduleRender(null, 0); return;
    }
    previewEdit = { range: range, trigger: trigger };
    var dialog = $('previewEditDialog'), input = $('previewEditInput');
    $('previewEditTitle').textContent = range.label;
    $('previewEditError').hidden = true;
    input.dir = state.format === 'markdown' ? 'auto' : 'ltr';
    input.value = range.source.slice(range.start, range.end);
    input.rows = range.type === 'ini' ? 1 : clamp(input.value.split('\n', 12).length + 1, 2, 12);
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    input.focus();
    input.setSelectionRange(0, range.type ? input.value.length : 0);
  }

  function closePreviewEdit() {
    var dialog = $('previewEditDialog'), trigger = previewEdit && previewEdit.trigger;
    previewEdit = null;
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
    $('previewEditInput').value = '';
    if (trigger && trigger.isConnected) trigger.focus();
  }

  function wirePreviewEdit() {
    var dialog = $('previewEditDialog'), form = $('previewEditForm'), input = $('previewEditInput');
    $('previewEditCancel').addEventListener('click', closePreviewEdit);
    dialog.addEventListener('cancel', function (event) { event.preventDefault(); closePreviewEdit(); });
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault(); form.querySelector('[type=submit]').click();
      }
    });
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      if (!previewEdit) return;
      var range = previewEdit.range, value = Encoding.normalizeNewlines(input.value), error = '';
      if (range.documentId !== state.documentId || range.source !== el.editor.value) error = t('edit.stale');
      else if (range.type === 'ini' && value.includes('\n')) error = t('previewEdit.singleLine');
      else if (range.type === 'json') {
        try { JSON.parse(value); } catch (err) { error = t('previewEdit.invalidJson'); }
      }
      if (error) {
        $('previewEditError').textContent = error;
        $('previewEditError').hidden = false;
        input.focus();
        return;
      }
      var next = range.source.slice(0, range.start) + value + range.source.slice(range.end);
      closePreviewEdit();
      if (next === range.source) return;
      applySourceEdit({ text: next, start: range.start, end: range.end, replacement: value });
      render({ immediate: true });
      el.previewScroll.focus({ preventScroll: true });
    });
  }

  function wireInlineCode(input, documentId) {
    function syncSelection() {
      el.editor.setSelectionRange(input.selectionStart, input.selectionEnd, input.selectionDirection);
    }
    input.addEventListener('beforeinput', function (event) {
      if (documentId !== state.documentId) return;
      if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
        event.preventDefault();
        undoEdit(event.inputType === 'historyRedo');
        return;
      }
      syncSelection();
      if (activeTab.lastEdit && activeTab.lastEdit.source === el.editor.value) activeTab.lastEdit = editorSnapshot();
    });
    input.addEventListener('input', function (event) {
      if (documentId !== state.documentId || !input.isConnected) return;
      if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') autoIndentAfterNewline(input);
      el.editor.value = input.value;
      syncSelection();
      markDirtyFromValue(event.inputType);
      scheduleRender();
    });
    ['click', 'keyup', 'select'].forEach(function (type) {
      input.addEventListener(type, updateStatsSoon);
    });
  }

  function clearVisual() {
    if (mountedVisual) { mountedVisual.view.dispose(); mountedVisual = null; }
  }

  function showFileSource(mode) {
    activeTab.showSource = mode === 'code';
    render({ immediate: true });
    var button = el.preview.querySelector('[data-file-view="' + mode + '"]');
    if (button) button.focus({ preventScroll: true });
  }

  function renderStructured(src) {
    var start = now();
    var folds = activeTab.structuredFolds || (activeTab.structuredFolds = new Map());
    var documentId = state.documentId;
    var type = VisualPreview.kind(state, src);
    var visual = type && !activeTab.showSource && state.mode !== 'write';
    var inlineEdit = !visual && state.editPreview && (state.format === 'text' || state.format.startsWith('code:'));
    var key = inlineEdit && JSON.stringify([documentId, state.name, state.format, I18n.getLocale()]);
    var newVisual = false;
    var oldCode = key && inlineCodeView && inlineCodeView.key === key;
    if (visual) {
      var match = mountedVisual && mountedVisual.src === src && mountedVisual.type === type &&
        mountedVisual.id === documentId && mountedVisual.locale === I18n.getLocale() &&
        mountedVisual.handle === state.handle && mountedVisual.name === state.name;
      if (!match) {
        clearVisual();
        mountedVisual = { view: createVisualView(type, state, src), src: src, type: type,
          id: documentId, locale: I18n.getLocale(), handle: state.handle, name: state.name };
        newVisual = true;
      }
      structuredPreview = mountedVisual.view;
    } else {
      clearVisual();
      structuredPreview = oldCode ? inlineCodeView.view : createFileView(state, src, {
        inlineEdit: inlineEdit,
        folds: folds,
        layout: function (populated) {
          if (documentId !== state.documentId || !view.element.isConnected) return;
          if (populated) {
            updateFileOutline(view);
            renderToc();
            if (!el.findBar.hidden && el.findInput.value) runFind(true);
          }
          if (structuredMeasureFrame) return;
          structuredMeasureFrame = requestAnimationFrame(function () {
            structuredMeasureFrame = 0;
            measureParts(); markActiveToc();
          });
        },
        edit: state.editPreview ? function (parent, from, to, label, type) {
          return previewEditButton(parent, { start: from, end: to, label: label, type: type, source: src, documentId: documentId });
        } : null
      });
    }
    var view = structuredPreview;
    if (type && (newVisual || !visual && !oldCode)) addFileViewSwitch(view, visual, showFileSource);
    $('structuredFind').hidden = !!visual;
    if (visual && !el.findBar.hidden) closeFind();
    if (inlineEdit) {
      if (!inlineCodeView || inlineCodeView.view !== view) {
        inlineCodeView = { key: key, view: view };
        wireInlineCode(view.input, documentId);
      }
      if (view.input.value !== src) {
        view.input.value = src;
        view.input.setSelectionRange(el.editor.selectionStart, el.editor.selectionEnd, el.editor.selectionDirection);
      }
      view.input.wrap = state.wrap ? 'soft' : 'off';
      view.input.rows = clamp(src.split('\n', 28).length + 1, 8, 28);
    } else inlineCodeView = null;
    reconcileBlocks([{ nodes: [view.element] }]);
    if (newVisual) view.mount();
    if (view.refresh) view.refresh();
    previewBlocks = [];
    el.preview.setAttribute('dir', 'ltr');
    updateFileOutline(view);
    state.tasks = [];
    state.tasksOk = true;
    state.taskReason = '';
    state.lines = src.split('\n').length;
    if (view.lineCount && inlineEdit) view.lineCount.textContent = t('code.lineCount', { count: state.lines });
    if (!el.findBar.hidden && el.findInput.value) runFind(true);
    measureParts();
    buildGutter();
    renderToc();
    markActiveToc();
    applyTaskMode();
    updateTaskStats();
    updateStats(src, now() - start);
    if (RV.Reading) RV.Reading.refresh();
  }

  function updateFileOutline(view) {
    state.anchors = view.entries;
    state.toc = state.anchors.filter(function (part) { return part.outline; }).map(function (part) {
      return { id: part.id, depth: 1, text: part.text, line: part.line, part: part };
    });
  }

  function openPreviewDetails(detail) {
    detail.open = true;
    var key = detail.dataset.previewFold;
    if (key !== undefined && activeTab.structuredFolds) activeTab.structuredFolds.set(key, true);
  }

  var markdownRender = null;
  function clearMarkdownRender() {
    if (!markdownRender) return;
    cancelAnimationFrame(markdownRender.frame);
    markdownRender = null;
    el.preview.removeAttribute('aria-busy');
    $('renderStatus').hidden = true;
  }

  function previewKey() {
    return JSON.stringify([state.documentId, state.format, state.baseUrl, I18n.getLocale(),
      state.editPreview, state.dirMode]);
  }

  function render(opts) {
    opts = opts || {};
    var src = el.editor.value;
    var key = previewKey();
    if (markdownRender && !opts.sync && markdownRender.src === src && markdownRender.key === key &&
        markdownRender.folder === state.folder) {
      if (opts.focusTask !== undefined) markdownRender.opts.focusTask = opts.focusTask;
      return;
    }
    var previous = markdownRender && markdownRender.key === key ? markdownRender : null;
    clearMarkdownRender();
    var structured = state.hasDocument && state.format !== 'markdown';
    el.preview.classList.toggle('structured-preview', structured);
    $('structuredFind').hidden = !state.hasDocument;
    if (structured) { renderStructured(el.editor.value); return; }
    clearVisual();
    structuredPreview = inlineCodeView = null;
    if (!state.hasDocument && !el.editor.value) {
      reconcileBlocks([]); previewBlocks = [];
      state.anchors = [];
      state.toc = [];
      state.tasks = [];
      state.lines = 1;
      buildGutter();
      renderToc();
      updateStats('', 0);
      applyTaskMode();
      updateTaskStats();
      if (RV.Reading) RV.Reading.refresh();
      return;
    }

    var job = { src: src, key: key, folder: state.folder, opts: opts, frame: 0 };
    if (previous) {
      job.restoreTop = previous.restoreTop;
      job.fragment = previous.fragment;
      job.findScroll = previous.findScroll;
    }
    var staged = !opts.sync && src.length >= 12000;
    if (staged) {
      markdownRender = job;
      el.preview.setAttribute('aria-busy', 'true');
      $('renderStatus').hidden = false;
      if (previewContext !== key) {
        reconcileBlocks([]);
        previewBlocks = [];
        state.anchors = []; state.toc = []; state.tasks = [];
        renderToc(); updateTaskStats();
      }
      queue(begin);
    } else begin();

    function queue(next) {
      job.frame = requestAnimationFrame(function () {
        if (markdownRender !== job) return;
        if (job.key !== previewKey() || job.src !== el.editor.value || job.folder !== state.folder) {
          clearMarkdownRender();
          return;
        }
        next();
      });
    }

    function begin() {
      var t0 = now();
      md.reset();

      var tokens;
      try {
        tokens = md.lexer(src);
      } catch (err) {
        if (staged) clearMarkdownRender();
        var reason = (err && err.message) || String(err);
        el.preview.textContent = t('error.parse', { reason: reason });
        previewBlocks = [];
        state.anchors = [];
        state.toc = [];
        state.tasks = [];
        state.tasksOk = true;
        state.taskReason = '';
        renderToc();
        applyTaskMode();
        updateTaskStats();
        updateStats(src, now() - t0);
        toast(t('error.parse', { reason: reason }), 'error');
        return;
      }

      var located = locateTokens(tokens, src);
      var context = key;
      var reusable = new Map();
      if (context === previewContext && previewFolder === state.folder && !find.hits.length) {
        previewBlocks.forEach(function (block) {
          if (!reusable.has(block.html)) reusable.set(block.html, []);
          reusable.get(block.html).push(block);
        });
      }
      var blocks = [];
      var parts = [];
      var toc = [];

      var direction = state.dirMode;
      var documentDir = direction === 'auto' ? Direction.dominantDir(src) : direction;
      var cursor = 0, paintedFirstBlocks = Boolean(el.preview.firstChild);
      if (staged) queue(build);
      else build();

      function build() {
        var deadline = performance.now() + 9;
        do {
          buildBlock(cursor++);
        } while (cursor < tokens.length && (!staged || performance.now() < deadline));
        if (staged && !paintedFirstBlocks && blocks.length && cursor < tokens.length) {
          el.preview.setAttribute('dir', documentDir);
          reconcileBlocks(blocks);
          paintedFirstBlocks = true;
        }
        if (staged) queue(cursor < tokens.length ? build : mount);
        else mount();
      }
      function buildBlock(i) {
        var token = tokens[i];
        if (!token) return;
        var html;
        try {
          html = md.renderBlock(token, tokens.links);
        } catch (err) {
          html = errorBlock(err);
        }
        if (!html) return;

        var matches = reusable.get(html);
        var block = matches && matches.length ? matches.shift() : null;
        if (!block) {
          var holder = document.createElement('div');
          holder.innerHTML = html;
          if (!holder.firstElementChild) return;
          block = { html: html, first: holder.firstElementChild, nodes: Array.prototype.slice.call(holder.childNodes) };
          enhanceLinks(holder); hl.all(holder);
        }
        var first = block.first;
        applyBlockDirection(first, direction);
        if (state.editPreview && located[i].exact) {
          var begin = located[i].start, raw = token.raw.replace(/\n+$/, '');
          var range = { start: begin, end: begin + raw.length, source: src, documentId: state.documentId, label: t('previewEdit.block') };
          if (!block.editButton) {
            var tools = document.createElement('div');
            tools.className = 'preview-edit-tools';
            block.editButton = previewEditButton(tools, range);
            block.nodes.unshift(tools);
          } else previewEditTargets.set(block.editButton, range);
        } else if (block.editButton) {
          block.nodes.shift();
          block.editButton = null;
        }
        blocks.push(block);

        var line = located[i].line + 1;
        var part = {
          el: first,
          line: line,
          endLine: line + Tasks.countNewlines(token.raw || ''),
          token: token,
          top: 0,
          height: 1
        };
        parts.push(part);
        if (token.type === 'heading') {
          toc.push({
            id: first.id,
            depth: token.depth,
            text: md.plainText(token.tokens),
            line: line,
            part: part
          });
        }
      }

      function mount() {
        reconcileBlocks(blocks);
        el.preview.setAttribute('dir', documentDir);
        previewBlocks = blocks; previewContext = context; previewFolder = state.folder;
        if (staged) queue(finish);
        else finish();
      }

      function finish() {
        if (staged) clearMarkdownRender();
        state.anchors = parts;
        state.toc = toc;
        if (!staged) measureParts();

        bindTasks(tokens, src);

        state.lines = src ? src.split('\n').length : 1;
        buildGutter();
        renderToc();
        if (staged) schedulePreviewMeasurement();
        else markActiveToc();
        updateStats(src, now() - t0);

        if (opts.focusTask !== undefined && opts.focusTask !== null) {
          var box = el.preview.querySelector('input[data-rv-task="' + opts.focusTask + '"]');
          if (box && !box.disabled && typeof box.focus === 'function') {
            try { box.focus({ preventScroll: true }); } catch (e) { box.focus(); }
          }
        }
        markGutterCursor();
        if (RV.Reading) RV.Reading.refresh();
        if (RV.Diagrams) RV.Diagrams.render(el.preview);
        if (job.restoreTop !== undefined) el.previewScroll.scrollTop = job.restoreTop;
        if (!el.findBar.hidden && el.findInput.value) runFind(!job.findScroll);
        if (job.fragment) jumpToFragment(job.fragment);
      }
    }
  }

  document.addEventListener('rv:diagram-layout', function () { measureParts(); markActiveToc(); });

  document.addEventListener('rv:fonts-layout', function () {
    measureParts(); markActiveToc();
    if (RV.Diagrams) { RV.Diagrams.render(el.preview); RV.Diagrams.render($('comparisonPreview')); }
  });

  var renderTimer = 0;
  var renderOpts = null;
  var lastRenderAt = 0;
  var RENDER_MAX_WAIT = 240;

  function runRender(opts) {
    lastRenderAt = Date.now();
    render(opts || {});
  }

  function flushRender() {
    renderTimer = 0;
    var opts = renderOpts || {};
    renderOpts = null;
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(function () { runRender(opts); });
    else runRender(opts);
  }

  /**
   * Coalesce renders while typing, but never wait longer than RENDER_MAX_WAIT after the previous
   * one — a trailing-only debounce would leave the preview frozen during continuous typing.
   */
  function scheduleRender(opts, delay) {
    if (opts && opts.immediate) { runRender(opts); return; }
    if (opts) {
      renderOpts = renderOpts || {};
      for (var key in opts) {
        if (Object.prototype.hasOwnProperty.call(opts, key)) renderOpts[key] = opts[key];
      }
    }
    if (renderTimer) return;
    var wait = delay === undefined ? RENDER_DELAY : delay;
    var since = Date.now() - lastRenderAt;
    if (since >= RENDER_MAX_WAIT) wait = 0;
    renderTimer = setTimeout(flushRender, Math.max(0, wait));
  }

  /* ------------------------------------------------------ interactive tasks */

  function toggleTaskFromPreview(box) {
    var index = parseInt(box.getAttribute('data-rv-task'), 10);
    var task = state.tasks[index];
    if (task) box.checked = task.checked;
    if (!state.editPreview) { toast(t('edit.off'), 'info'); return; }
    if (!state.tasksOk) {
      toast(t('edit.unavailable', { reason: state.taskReason }), 'warning');
      return;
    }
    if (state.taskSource !== el.editor.value) {
      toast(t('edit.stale'), 'warning');
      scheduleRender(null, 0);
      return;
    }
    var result = Tasks.toggleTask(el.editor.value, task);
    if (!result) {
      // The source moved since the last render: refresh and let the user click again.
      toast(t('edit.stale'), 'warning');
      scheduleRender(null, 0);
      return;
    }
    applySourceEdit(result);
    // The source is now the truth; mirror it immediately so the click feels instant.
    box.checked = result.checked;
    task.checked = result.checked;
    state.taskSource = el.editor.value;
    updateTaskStats();
    scheduleRender({ focusTask: index }, 60);
  }

  /** Replace the selected source range and preserve the rest of the file and editor history. */
  function applySourceEdit(result) {
    var ed = el.editor;
    var replacement = result.replacement === undefined ? result.text.slice(result.start, result.end) : result.replacement;
    var before = { start: ed.selectionStart, end: ed.selectionEnd };
    if (typeof ed.setRangeText === 'function') {
      ed.setRangeText(replacement, result.start, result.end, 'preserve');
    } else {
      ed.value = result.text;
      try { ed.setSelectionRange(before.start, before.end); } catch (e) { void 0; }
    }
    markDirtyFromValue();
  }

  function copyCode(trigger) {
    var block = trigger.closest('.code-block');
    var code = block ? block.querySelector('pre > code') : null;
    if (!code) return;
    var text = code.textContent || '';
    var done = function (ok) {
      var label = trigger.querySelector('.code-copy-text');
      trigger.setAttribute('data-state', ok ? 'done' : 'error');
      if (label) label.textContent = ok ? t('action.copied') : t('error.clipboard');
      setTimeout(function () {
        trigger.removeAttribute('data-state');
        if (label) label.textContent = t('action.copy');
      }, 1600);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () {
        done(legacyCopy(text));
      });
      return;
    }
    done(legacyCopy(text));
  }

  function legacyCopy(text) {
    try {
      var area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(area);
      return ok;
    } catch (e) { return false; }
  }

  /* --------------------------------------------------------------- table of contents */

  var tocNodes = [];
  function renderToc() {
    var root = document.createElement('ul'), stack = [];
    var filterLabel = t(state.format === 'markdown' ? 'toc.filter'
      : state.format.indexOf('code:') === 0 ? 'code.filter' : 'structured.filter');
    el.tocFilter.placeholder = filterLabel;
    el.tocFilter.setAttribute('aria-label', filterLabel);
    tocNodes = [];
    if (activeTab && !activeTab.tocCollapsed) activeTab.tocCollapsed = [];
    state.toc.forEach(function (item, index) {
      while (stack.length && stack[stack.length - 1].item.depth >= item.depth) stack.pop();
      var parent = stack.length ? stack[stack.length - 1] : null;
      var li = document.createElement('li'), row = document.createElement('div');
      var link = document.createElement('a'), children = document.createElement('ul');
      row.className = 'toc-row';
      link.href = '#' + item.id; link.setAttribute('data-i', index);
      link.textContent = item.text; link.title = item.text + ' · ' + t('toc.jump', { line: item.line });
      link.className = 'h' + item.depth;
      children.id = 'toc-children-' + index;
      row.appendChild(link); li.appendChild(row); li.appendChild(children);
      (parent ? parent.children : root).appendChild(li);
      var node = { item: item, index: index, li: li, row: row, link: link, children: children, parent: parent, branches: [] };
      if (parent) parent.branches.push(node);
      tocNodes.push(node); stack.push(node);
    });
    tocNodes.forEach(function (node) {
      var control = document.createElement(node.branches.length ? 'button' : 'span');
      control.className = 'toc-toggle';
      if (node.branches.length) {
        control.type = 'button'; control.innerHTML = Icons.svg('chevronDown', 14);
        control.setAttribute('data-toc-toggle', node.index);
        control.setAttribute('aria-controls', node.children.id);
      } else control.setAttribute('aria-hidden', 'true');
      node.control = control; node.row.insertBefore(control, node.link);
    });
    el.toc.textContent = ''; el.toc.appendChild(root);
    applyTocFilter(); markActiveToc();
  }

  function applyTocFilter() {
    var q = (state.tocFilter || '').trim().toLowerCase();
    var collapsed = activeTab && activeTab.tocCollapsed || [], shown = 0;
    tocNodes.slice().reverse().forEach(function (node) {
      node.match = !q || node.item.text.toLowerCase().indexOf(q) >= 0 || node.branches.some(function (child) { return child.match; });
    });
    tocNodes.forEach(function (node) {
      var folded = !q && collapsed.indexOf(node.item.id) >= 0;
      var parentHidden = node.parent && (node.parent.link.hidden || node.parent.children.hidden);
      node.li.hidden = !node.match; node.link.hidden = !node.match || !!parentHidden;
      node.children.hidden = folded || !node.branches.some(function (child) { return child.match; });
      if (!node.link.hidden) shown++;
      if (node.branches.length) {
        node.control.disabled = !!q;
        node.control.setAttribute('aria-expanded', node.children.hidden ? 'false' : 'true');
        node.control.setAttribute('aria-label', t(node.children.hidden ? 'reading.expand' : 'reading.collapse') + ': ' + node.item.text);
      }
    });
    el.tocClear.hidden = !q;
    el.tocEmpty.textContent = t(tocNodes.length ? 'toc.empty' : 'toc.none');
    el.tocEmpty.hidden = shown !== 0;
    ['tocExpandAll', 'tocCollapseAll'].forEach(function (id) {
      var button = $(id); if (button) button.disabled = !!q || !tocNodes.some(function (node) { return node.branches.length; });
    });
  }

  function markActiveToc() {
    if (el.sidebar.hidden || !state.toc.length) return;
    var top = el.previewScroll.scrollTop + 24, active = -1;
    for (var i = 0; i < state.toc.length; i++) {
      if (state.toc[i].part.top <= top) active = i;
      else break;
    }
    tocNodes.forEach(function (node) {
      node.link.classList.toggle('active', node.index === active);
      node.row.classList.remove('has-active');
      if (node.index === active) node.link.setAttribute('aria-current', 'location');
      else node.link.removeAttribute('aria-current');
    });
    var current = tocNodes[active];
    while (current && current.link.hidden) current = current.parent;
    if (current) current.row.classList.add('has-active');
  }

  /* -------------------------------------------------------------- scroll sync */

  function lineHeight() {
    var lh = parseFloat(window.getComputedStyle(el.editor).lineHeight);
    return isNaN(lh) || lh <= 0 ? 20.8 : lh;
  }

  function currentLine() {
    var st = el.editor.scrollTop;
    var max = el.editor.scrollHeight - el.editor.clientHeight;
    if (state.wrap) {
      if (max <= 0) return 1;
      return 1 + (st / max) * (state.lines - 1);
    }
    return Math.floor(st / lineHeight()) + 1;
  }

  function anchorForLine(line) {
    var a = state.anchors;
    if (!a.length) return null;
    var lo = 0, hi = a.length - 1, best = 0;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (a[mid].line <= line) { best = mid; lo = mid + 1; } else hi = mid - 1;
    }
    var pick = a[best];
    var span = pick.endLine - pick.line;
    var off = span > 0 ? clamp((line - pick.line) / span, 0, 1) : 0;
    return { top: pick.top + off * pick.height };
  }

  function anchorForTop(top) {
    var a = state.anchors;
    if (!a.length) return null;
    var lo = 0, hi = a.length - 1, best = 0;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (a[mid].top <= top) { best = mid; lo = mid + 1; } else hi = mid - 1;
    }
    var pick = a[best];
    var ratio = pick.height > 0 ? clamp((top - pick.top) / pick.height, 0, 1) : 0;
    var span = pick.endLine - pick.line;
    return { line: pick.line + ratio * span };
  }

  function ignoreEcho(pane, ms) {
    state.lock.pane = pane;
    state.lock.until = Date.now() + ms;
  }

  function isEcho(pane) {
    var l = state.lock;
    if (Date.now() >= l.until) return false;
    return l.pane === pane || l.pane === 'both';
  }

  var editorScrollQueued = false;
  function onEditorScroll() {
    el.gutterInner.style.transform = 'translateY(' + (-el.editor.scrollTop) + 'px)';
    if (!state.sync || state.mode === 'write') return;
    if (editorScrollQueued) return;
    editorScrollQueued = true;
    requestAnimationFrame(function () {
      editorScrollQueued = false;
      if (isEcho('editor')) return;
      var a = anchorForLine(currentLine());
      if (!a) return;
      ignoreEcho('preview', 160);
      el.previewScroll.scrollTop = Math.max(0, a.top - 12);
    });
  }

  var previewScrollQueued = false;
  function onPreviewScroll() {
    if (previewScrollQueued) return;
    previewScrollQueued = true;
    requestAnimationFrame(function () {
      previewScrollQueued = false;
      markActiveToc();
      if (!state.sync || state.mode === 'preview') return;
      if (isEcho('preview')) return;
      var a = anchorForTop(el.previewScroll.scrollTop + 8);
      if (!a) return;
      ignoreEcho('editor', 160);
      var lh = lineHeight();
      if (state.wrap) {
        var max = el.editor.scrollHeight - el.editor.clientHeight;
        if (max > 0) el.editor.scrollTop = ((a.line - 1) / Math.max(1, state.lines - 1)) * max;
      } else {
        el.editor.scrollTop = Math.max(0, (a.line - 1) * lh);
      }
    });
  }

  function jumpToLine(line, id) {
    ignoreEcho('both', 220);
    var text = el.editor.value;
    var lines = text.split('\n');
    var idx = clamp(line, 1, lines.length) - 1;

    if (state.mode !== 'preview') {
      var start = 0;
      for (var i = 0; i < idx; i++) start += lines[i].length + 1;
      el.editor.focus({ preventScroll: true });
      el.editor.setSelectionRange(start, start + lines[idx].length);
      if (state.wrap) {
        var max = el.editor.scrollHeight - el.editor.clientHeight;
        if (max > 0) el.editor.scrollTop = (idx / Math.max(1, lines.length - 1)) * max;
      } else {
        el.editor.scrollTop = Math.max(0, (idx - 3) * lineHeight());
      }
      markGutterCursor();
    }

    if (id) {
      var node = byId(id);
      if (node && node.parentElement.tagName === 'DETAILS') openPreviewDetails(node.parentElement);
      if (RV.Reading) RV.Reading.reveal(node);
      if (node && typeof node.scrollIntoView === 'function') {
        node.scrollIntoView({ block: 'start' });
        return;
      }
    }
    var a = anchorForLine(line);
    if (a) el.previewScroll.scrollTop = Math.max(0, a.top - 12);
  }

  function byId(id) {
    if (!id) return null;
    if (window.CSS && typeof CSS.escape === 'function') {
      return el.preview.querySelector('#' + CSS.escape(id));
    }
    var all = el.preview.querySelectorAll('[id]');
    for (var i = 0; i < all.length; i++) if (all[i].id === id) return all[i];
    return null;
  }

  /** Follow an in-document link; GitHub prefixes heading ids with "user-content-". */
  function jumpToFragment(fragment) {
    if (markdownRender) { markdownRender.fragment = fragment; return true; }
    var id = fragment;
    try { id = decodeURIComponent(fragment); } catch (e) { void 0; }
    var node = byId(id) || byId('user-content-' + id) || byId('user-content-' + id.toLowerCase());
    if (!node) return false;
    if (RV.Reading) RV.Reading.reveal(node);
    for (var i = 0; i < state.toc.length; i++) {
      if (state.toc[i].id === node.id) { jumpToLine(state.toc[i].line, node.id); return true; }
    }
    if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'start' });
    return true;
  }

  /* ------------------------------------------------------------------ gutter */

  var GUTTER_MAX = 20000;
  var gutterCurrent = null;

  function buildGutter() {
    if (state.mode === 'preview' || state.wrap || state.lines > GUTTER_MAX) {
      // The status bar still reports position when the source gutter is hidden or too large.
      if (el.gutterInner.firstChild) el.gutterInner.textContent = '';
      gutterCurrent = null;
      return;
    }
    var n = state.lines;
    if (el.gutterInner.childElementCount === n) { markGutterCursor(); return; }
    var html = '';
    for (var i = 1; i <= n; i++) html += '<span>' + i + '</span>';
    el.gutterInner.innerHTML = html;
    markGutterCursor();
  }

  function markGutterCursor() {
    if (state.wrap || !el.gutterInner.childElementCount) return;
    var line = el.editor.value.slice(0, el.editor.selectionStart).split('\n').length;
    var target = el.gutterInner.children[line - 1] || null;
    if (target === gutterCurrent) return;
    if (gutterCurrent) gutterCurrent.classList.remove('cur');
    gutterCurrent = target;
    if (gutterCurrent) gutterCurrent.classList.add('cur');
  }

  /* ------------------------------------------------------------------- stats */

  var statsTimer = 0;

  function updateStats(src, ms) {
    var lines = src ? src.split('\n') : [''];
    var cursor = structuredPreview && structuredPreview.input === document.activeElement ? structuredPreview.input : el.editor;
    var upto = src.slice(0, cursor.selectionStart);
    var row = upto.split('\n').length;
    if (structuredPreview && structuredPreview.activateLine && document.activeElement === el.editor) structuredPreview.activateLine(row);
    var col = upto.length - (upto.lastIndexOf('\n') + 1) + 1;
    el.statusPos.textContent = t('status.line', { line: row, col: col });

    var words = src.trim() ? src.trim().split(/\s+/).length : 0;
    el.statusCount.textContent = t('status.count', { words: words, chars: src.length });
    if (ms) el.statusPerf.textContent = t('status.render', { ms: Math.max(1, Math.round(ms)) });

    var lang = Direction.detectLanguage(src);
    el.statusLang.textContent = lang;
    el.editor.setAttribute('lang', lang);
    var direction = state.dirMode;
    if (direction === 'auto') direction = state.format === 'markdown' ? Direction.dominantDir(src) : 'ltr';
    el.editor.setAttribute('dir', direction);

    el.editorMeta.textContent = t('status.sourceMeta', { lines: lines.length, chars: src.length });
    el.previewMeta.textContent = state.format !== 'markdown' ? '' : state.anchors.length
      ? t('status.previewMeta', { count: state.anchors.length, direction: t('dir.' + state.dirMode) })
      : '';
    updateChrome();
  }

  function updateStatsSoon() {
    clearTimeout(statsTimer);
    statsTimer = setTimeout(function () { updateStats(el.editor.value, 0); }, 120);
  }

  /* -------------------------------------------------------------- appearance */

  function applyTheme() {
    var dark = isDark();
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    el.hljsLight.disabled = dark;
    el.hljsDark.disabled = !dark;
    if (RV.Appearance) RV.Appearance.apply();
    updateThemeButton();
    if (RV.Diagrams) { RV.Diagrams.render(el.preview); RV.Diagrams.render($('comparisonPreview')); }
  }

  /** The theme button doubles as an indicator: its glyph and tooltip name the active mode. */
  function updateThemeButton() {
    var dark = isDark();
    el.btnTheme.setAttribute('aria-checked', String(dark));
    el.btnTheme.title = t(dark ? 'theme.switchLight' : 'theme.switchDark');
  }

  function toggleTheme() {
    setTheme(isDark() ? 'light' : 'dark');
  }

  function setTheme(theme, preview) {
    if (['auto', 'light', 'dark'].indexOf(theme) < 0) return;
    state.theme = theme;
    applyTheme();
    updateChrome();
    if (preview) return;
    saveSettings();
    toast(t('info.theme', {
      mode: t('theme.' + (state.theme === 'auto' ? 'system' : state.theme))
    }));
  }

  function applyFont() {
    document.documentElement.style.setProperty('--rv-font', state.font);
  }

  function applyWrap() {
    el.editor.setAttribute('data-wrap', state.wrap ? '1' : '0');
    el.editorWrap.setAttribute('data-wrap', state.wrap ? '1' : '0');
    buildGutter();
  }

  function schedulePreviewMeasurement() {
    requestAnimationFrame(function () { measureParts(); markActiveToc(); });
  }

  function applyMode() {
    document.body.setAttribute('data-mode', state.mode);
    el.panes.setAttribute('data-mode', state.mode);
    // Anchors measured while a pane was hidden are meaningless: re-measure.
    buildGutter();
    schedulePreviewMeasurement();
  }

  function applySidebar() {
    var visible = state.sidebar;
    el.sidebar.hidden = !visible;
    el.layout.setAttribute('data-sidebar', visible ? 'on' : 'off');
    el.btnToc.setAttribute('aria-pressed', visible ? 'true' : 'false');
    markActiveToc();
  }

  function closeMobileSidebar() {
    if (!isNarrowWorkspace() || !state.sidebar) return false;
    state.sidebar = false;
    applySidebar();
    saveSettings();
    return true;
  }

  function applySplit() {
    document.documentElement.style.setProperty('--split', String(state.split / 100));
    el.resizer.setAttribute('aria-valuenow', String(Math.round(state.split)));
  }
  function applySplitOrientation() {
    var sideBySideComparison = comparison.visible && isNarrowWorkspace() && compareLayout() === 'columns';
    var stacked = isNarrowWorkspace() && !sideBySideComparison;
    el.panes.dataset.axis = stacked ? 'rows' : 'columns';
    el.resizer.setAttribute('aria-orientation', stacked ? 'horizontal' : 'vertical');
  }

  function setDir(mode) {
    state.dirMode = mode;
    updateChrome();
    saveSettings();
    render({ immediate: true });
  }

  function setEditPreview(on) {
    var wasInline = structuredPreview && structuredPreview.input === document.activeElement;
    state.editPreview = !!on;
    if (on && VisualPreview.kind(state, el.editor.value)) activeTab.showSource = true;
    if (!state.tasksOk) applyTaskMode();
    else render({ immediate: true });
    if (on && state.mode !== 'write' && structuredPreview && structuredPreview.input) structuredPreview.input.focus({ preventScroll: true });
    else if (wasInline) el.previewScroll.focus({ preventScroll: true });
    saveSettings();
    toast(state.editPreview
      ? (state.tasksOk ? t('info.editOn') : t('edit.unavailable', { reason: state.taskReason }))
      : t('info.editOff'), state.editPreview && !state.tasksOk ? 'warning' : 'info');
  }

  var formatChoices = null, formatDocument = 0, formatAnchor = null;
  function fillPreviewFormats(selected) {
    var list = $('previewFormat'), query = $('previewFormatSearch').value.trim().toLowerCase().replace(/^\./, '');
    var choices = [['', t('structured.auto'), 'auto'], ['markdown', 'Markdown', 'md'],
      ['json', 'JSON', ''], ['ini', 'INI', 'conf cfg'], ['text', t('structured.text'), 'txt plain']]
      .concat(formatChoices);
    if (query) {
      choices = choices.map(function (choice) {
        var label = choice[1].toLowerCase(), keys = choice[2].split(' ');
        var rank = label === query ? 0 : keys.includes(query) ? 1 : label.startsWith(query) ? 2
          : (label + ' ' + choice[2]).includes(query) ? 3 : -1;
        return { choice: choice, rank: rank };
      }).filter(function (item) { return item.rank >= 0; })
        .sort(function (a, b) { return a.rank - b.rank; })
        .map(function (item) { return item.choice; });
    }
    var options = document.createDocumentFragment();
    choices.forEach(function (choice) {
      var option = document.createElement('option');
      option.value = choice[0]; option.textContent = choice[1];
      options.appendChild(option);
    });
    list.replaceChildren(options);
    list.size = clamp(choices.length, 2, 9);
    list.hidden = !choices.length;
    if (selected !== undefined) list.value = selected;
    if (list.selectedIndex < 0 && list.options.length) list.selectedIndex = 0;
    $('previewFormatApply').disabled = !list.options.length;
    $('previewFormatEmpty').hidden = !!list.options.length;
  }

  function openPreviewFormat() {
    var panel = $('previewFormatPanel'), trigger = $('btnPreviewFormat');
    if (pendingSave || pendingDiscard || $('previewEditDialog').open ||
        !$('appearancePanel').hidden || !$('serviceModal').hidden) return;
    if (!panel.hidden) { closePreviewFormat(true); return; }
    if (state.readingFocus) setReadingFocus(false);
    RV.Shell.close(!!trigger.closest('#toolbarOverflow:not([hidden])'));
    formatAnchor = trigger.getClientRects().length ? trigger : $('btnToolbarMore');
    if (!formatAnchor.getClientRects().length) formatAnchor = $('brandMark');
    if (!formatChoices) {
      var labels = { ini: 'INI syntax', json: 'JSON syntax', markdown: 'Markdown syntax', xml: 'XML' };
      formatChoices = Code.languages.filter(function (entry) { return entry[0] !== 'plaintext'; }).map(function (entry) {
        return ['code:' + entry[0], labels[entry[0]] || entry[1], entry[0] + ' ' + (entry[2] || '')];
      }).concat([['code:html', 'HTML', 'html htm'], ['code:toml', 'TOML', 'toml'],
        ['code:jsonc', 'JSONC', 'jsonc'], ['code:json5', 'JSON5', 'json5']])
        .sort(function (a, b) { return a[1].localeCompare(b[1]); });
    }
    formatDocument = state.documentId;
    $('previewFormatFile').textContent = state.name || t('tabs.untitled');
    $('previewFormatSearch').value = '';
    fillPreviewFormats(state.formatOverride);
    RV.Shell.setPopup(formatAnchor, panel, true);
    $('previewFormatSearch').focus();
  }

  function closePreviewFormat(focus) {
    if (!formatAnchor) return;
    var anchor = formatAnchor;
    formatAnchor = null;
    RV.Shell.setPopup(anchor, $('previewFormatPanel'), false);
    if (focus) anchor.focus({ preventScroll: true });
  }

  function wirePreviewFormat() {
    var panel = $('previewFormatPanel'), list = $('previewFormat'), trigger = $('btnPreviewFormat');
    trigger.addEventListener('click', openPreviewFormat);
    $('previewFormatCancel').addEventListener('click', function () { closePreviewFormat(true); });
    panel.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePreviewFormat(true); }
    });
    ['pointerdown', 'focusin'].forEach(function (type) {
      document.addEventListener(type, function (event) {
        if (!panel.contains(event.target) && !trigger.contains(event.target)) closePreviewFormat();
      });
    });
    window.addEventListener('resize', function () { closePreviewFormat(panel.contains(document.activeElement)); });
    $('previewFormatSearch').addEventListener('input', function () { fillPreviewFormats(); });
    $('previewFormatSearch').addEventListener('keydown', function (event) {
      if (event.key === 'ArrowDown' && list.options.length) { event.preventDefault(); list.focus(); }
    });
    list.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); $('previewFormatApply').click(); }
    });
    list.addEventListener('dblclick', function () { $('previewFormatApply').click(); });
    $('previewFormatForm').addEventListener('submit', function (event) {
      event.preventDefault();
      if (list.selectedIndex < 0) return;
      var selected = list.value;
      closePreviewFormat(true);
      if (formatDocument !== state.documentId || pendingSave || pendingDiscard) return;
      if (!state.hasDocument) {
        if (!selected) return;
        setDoc('', 'README.md', null, { draftName: true });
      }
      state.formatOverride = formatChoice(selected);
      state.format = state.formatOverride || documentFormat(state.draftName ? 'README.md' : state.name, el.editor.value);
      if (state.draftName) state.name = Code.suggestedName(state.format);
      activeTab.structuredFolds = null;
      if (state.mode === 'write') setMode('preview');
      render({ immediate: true });
    });
  }

  /* ------------------------------------------------------------------ wiring */

  function wireToolbar() {
    el.btnFocus.addEventListener('click', function () { setReadingFocus(!state.readingFocus); });
    el.btnExitReadingFocus.addEventListener('click', function () { setReadingFocus(false); });
    el.btnOpen.addEventListener('click', pickOpen);
    wirePreviewFormat();
    el.btnSave.addEventListener('click', function () { save(false); });
    el.btnSaveAs.addEventListener('click', function () { save(true); });
    el.btnReload.addEventListener('click', reloadFromDisk);
    el.btnBack.addEventListener('click', function () { goHistory(-1); });
    el.btnForward.addEventListener('click', function () { goHistory(1); });
    el.btnPrint.addEventListener('click', function () { openPrintPreview('print'); });
    el.btnExport.addEventListener('click', exportHtml);
    el.btnTheme.addEventListener('click', toggleTheme);
    el.btnEmptyOpen.addEventListener('click', pickOpen);
    el.btnEmptySample.addEventListener('click', function () {
      confirmDiscard().then(function (proceed) { if (proceed) loadSample(); });
    });

    el.btnWrap.addEventListener('click', function () {
      state.wrap = !state.wrap;
      applyWrap();
      updateChrome();
      saveSettings();
    });

    el.btnSync.addEventListener('click', function () {
      state.sync = !state.sync;
      updateChrome();
      saveSettings();
      toast(state.sync ? t('info.syncOn') : t('info.syncOff'));
    });

    el.btnToc.addEventListener('click', function () {
      state.sidebar = !state.sidebar;
      applySidebar();
      updateChrome();
      saveSettings();
    });
    function dismissContentsOutside(event) {
      // Both the toolbar and the View menu can toggle the drawer.
      if (!el.sidebar.contains(event.target) && !event.target.closest('#btnToc, #brandMark, #appMenuPanel')) {
        closeMobileSidebar();
      }
    }
    document.addEventListener('focusin', dismissContentsOutside);
    document.addEventListener('pointerdown', dismissContentsOutside);

    el.btnEdit.addEventListener('click', function () { setEditPreview(!state.editPreview); });

    el.btnFontUp.addEventListener('click', function () {
      state.font = clamp(state.font + 1, FONT_MIN, FONT_MAX);
      applyFont(); updateChrome(); saveSettings();
    });
    el.btnFontDown.addEventListener('click', function () {
      state.font = clamp(state.font - 1, FONT_MIN, FONT_MAX);
      applyFont(); updateChrome(); saveSettings();
    });

    eachNode('[data-dir]', function (b) {
      b.addEventListener('click', function () { setDir(b.getAttribute('data-dir')); });
    });

    eachNode('[data-mode-btn]', function (b) {
      b.addEventListener('click', function () { setMode(b.getAttribute('data-mode-btn')); });
    });

    el.baseUrl.addEventListener('input', function () {
      state.baseUrl = el.baseUrl.value.trim();
      manualBaseUrl = state.baseUrl;
      state.autoBase = false;
      saveSettings();
      scheduleRender();
    });

    el.fileInput.addEventListener('change', function () {
      var f = el.fileInput.files && el.fileInput.files[0];
      if (f) openFileTab(f, null);
      el.fileInput.value = '';
    });
  }

  var focusSnapshot = null;
  function setReadingFocus(on) {
    on = !!on;
    if (on === state.readingFocus || (on && !state.hasDocument)) return;
    var target = document.activeElement;
    if (on) {
      if (RV.Shell) target = RV.Shell.popupFocusTarget(target);
      focusSnapshot = { mode: state.mode, focus: target, comparePage: $('workspaceViews').dataset.comparePage };
      if (comparison.visible) selectComparisonPage('main');
      if (RV.Shell) RV.Shell.close();
      $('readingOptions').open = false;
      state.mode = 'preview';
    } else {
      target = focusSnapshot.focus;
      state.mode = focusSnapshot.mode;
      if (comparison.visible && focusSnapshot.comparePage) selectComparisonPage(focusSnapshot.comparePage);
      focusSnapshot = null;
    }
    state.readingFocus = on;
    document.body.setAttribute('data-reading-focus', on ? '1' : '0');
    applyMode(); updateChrome();
    if (on) el.previewScroll.focus({ preventScroll: true });
    else if (target && target.isConnected) (target.closest('[hidden]') ? $('brandMark') : target).focus({ preventScroll: true });
    requestAnimationFrame(function () { measureParts(); markActiveToc(); });
  }
  function setMode(mode) {
    if (state.readingFocus) setReadingFocus(false);
    if (state.mode === mode) return;
    state.mode = mode;
    applyMode();
    updateChrome();
    saveSettings();
  }

  function wireModals() {
    var helpFocus;
    var showHelp = function (show) {
      el.helpModal.hidden = !show;
      if (show) {
        helpFocus = document.activeElement;
        if (RV.Shell) { helpFocus = RV.Shell.popupFocusTarget(helpFocus); RV.Shell.close(); }
        el.btnHelpDone.focus();
      } else {
        (helpFocus && helpFocus.getClientRects().length ? helpFocus : $('brandMark')).focus();
      }
    };

    el.btnHelp.addEventListener('click', function () { showHelp(true); });
    el.btnHelpClose.addEventListener('click', function () { showHelp(false); });
    el.btnHelpDone.addEventListener('click', function () { showHelp(false); });
    el.helpModal.addEventListener('mousedown', function (e) {
      if (e.target === el.helpModal) showHelp(false);
    });

    $('localeSelect').addEventListener('change', function (e) {
      if (I18n.setLocale(e.target.value)) {
        saveSettings();
        applyLocale();
      }
    });

    el.btnConfirmSave.addEventListener('click', function () { closeConfirm('save'); });
    el.btnConfirmDiscard.addEventListener('click', function () { closeConfirm('discard'); });
    el.btnConfirmCancel.addEventListener('click', function () { closeConfirm(null); });
    el.confirmModal.addEventListener('mousedown', function (e) {
      if (e.target === el.confirmModal) closeConfirm(null);
    });

    $('btnPrintClose').addEventListener('click', closePrintPreview);
    $('btnPrintCancel').addEventListener('click', closePrintPreview);
    $('btnPrintNow').addEventListener('click', function () { executePrint(false); });
    $('btnPrintPdf').addEventListener('click', function () { executePrint(true); });
    el.printPreviewModal.addEventListener('mousedown', function (e) {
      if (e.target === el.printPreviewModal) closePrintPreview();
    });
    var onPrintOptionChange = function () {
      clearTimeout(printState.scaleTimer);
      printState.options = readPrintOptionsFromForm();
      savePrintOptions(printState.options);
      refreshPrintPreview();
    };
    ['printPaper', 'printOrientation', 'printMargins', 'printTheme', 'printHeader', 'printShowLinks', 'printScale'].forEach(function (id) {
      $(id).addEventListener('change', onPrintOptionChange);
    });
    $('printScale').addEventListener('input', function () {
      $('printScaleValue').textContent = $('printScale').value + '%';
      clearTimeout(printState.scaleTimer);
      printState.scaleTimer = setTimeout(onPrintOptionChange, 120);
    });
    $('printPreviewFrame').addEventListener('load', updatePrintPageMetrics);

    document.addEventListener('keydown', function (e) {
      var key = shortcutKey(e);
      var inForeignInput = e.target && e.target !== el.editor &&
        !(structuredPreview && structuredPreview.input === e.target) &&
        (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable);
      if (el.confirmModal.hidden && el.helpModal.hidden && el.printPreviewModal.hidden &&
          !$('paneSizes').open && !e.isComposing && e.keyCode !== 229 && !inForeignInput &&
          (e.ctrlKey || e.metaKey) && !e.altKey &&
          !$('previewFormatPanel').contains(e.target) && !$('previewEditDialog').contains(e.target) && (key === 'z' || key === 'y')) {
        e.preventDefault(); e.stopPropagation(); undoEdit(key === 'y' || e.shiftKey); return;
      }
      if (e.key === 'Tab') {
        var modal = !el.confirmModal.hidden ? el.confirmModal
          : (!el.printPreviewModal.hidden ? el.printPreviewModal : (!el.helpModal.hidden ? el.helpModal : null));
        if (!modal) return;
        var items = Array.prototype.filter.call(
          modal.querySelectorAll('button, select, input, [tabindex]:not([tabindex="-1"])'),
          function (n) { return !n.disabled && !n.hidden; });
        if (!items.length) return;
        var first = items[0];
        var last = items[items.length - 1];
        var inside = modal.contains(document.activeElement);
        if (e.shiftKey && (document.activeElement === first || !inside)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (document.activeElement === last || !inside)) { e.preventDefault(); first.focus(); }
        return;
      }
      if (e.key !== 'Escape') return;
      if (!el.confirmModal.hidden) { closeConfirm(null); e.stopPropagation(); return; }
      if (!el.printPreviewModal.hidden) { closePrintPreview(); e.stopPropagation(); return; }
      if (!el.helpModal.hidden) { showHelp(false); e.stopPropagation(); }
    });
  }

  function wireEditor() {
    if (el.editor._rvWired) return;
    el.editor._rvWired = true;
    var composing = false, editor = el.editor;
    el.editor.addEventListener('beforeinput', function (event) {
      if (editor !== el.editor) return;
      if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
        event.preventDefault(); undoEdit(event.inputType === 'historyRedo'); return;
      }
      if (activeTab && activeTab.lastEdit && activeTab.lastEdit.source === el.editor.value) activeTab.lastEdit = editorSnapshot();
    });
    el.editor.addEventListener('compositionstart', function () { composing = true; });
    el.editor.addEventListener('compositionend', function () { composing = false; });

    el.editor.addEventListener('input', function (e) {
      // An IME may finish after focus has already moved to another document.
      if (editor !== el.editor) {
        var owner = tabs.filter(function (tab) { return tab.editor === editor; })[0];
        if (owner) {
          if (owner.lastEdit && owner.lastEdit.source !== editor.value) owner.undo.push(owner.lastEdit);
          owner.redo = []; trimUndo(owner.undo, owner);
          owner.lastEdit = editorSnapshot(editor); owner.editType = null;
          owner.source = editor.value; owner.dirty = owner.needsSave || owner.source !== owner.saved;
          updateChrome();
        }
        return;
      }
      if (e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak') {
        autoIndentAfterNewline(el.editor);
      }
      markDirtyFromValue(e.inputType);
      scheduleRender();
    });

    el.editor.addEventListener('scroll', onEditorScroll, { passive: true });

    el.editor.addEventListener('keydown', function (e) {
      if (composing || e.isComposing || e.keyCode === 229) return;
      var key = shortcutKey(e);
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (key === 'z' || key === 'y')) {
        e.preventDefault(); e.stopPropagation(); undoEdit(key === 'y' || e.shiftKey); return;
      }
      if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        indentSelection(e.shiftKey);
      }
    });

    ['keyup', 'click', 'select', 'focus'].forEach(function (type) {
      el.editor.addEventListener(type, function () {
        markGutterCursor();
        updateStatsSoon();
      });
    });
  }

  function indentSelection(outdent) {
    var ed = el.editor;
    var v = ed.value;
    var s = ed.selectionStart;
    var e = ed.selectionEnd;
    var ls = v.lastIndexOf('\n', s - 1) + 1;
    var last = e > s && v.charAt(e - 1) === '\n' ? e - 1 : e;
    var le = v.indexOf('\n', last);
    if (le < 0) le = v.length;
    var block = v.slice(ls, le);
    var lines = block.split('\n');
    var offset = ls;
    var changes = [];
    var next = lines.map(function (line) {
      var removed = outdent ? (/^( {1,2}|\t)/.exec(line) || [''])[0].length : 0;
      var added = outdent ? 0 : 2;
      changes.push({ start: offset, removed: removed, added: added });
      offset += line.length + 1;
      return outdent ? line.slice(removed) : '  ' + line;
    }).join('\n');
    function move(pos) {
      var delta = 0;
      changes.forEach(function (change) {
        if (pos >= change.start) {
          delta += change.added - Math.min(change.removed, pos - change.start);
        }
      });
      return pos + delta;
    }
    ed.focus({ preventScroll: true });
    ed.setRangeText(next, ls, le, 'end');
    ed.setSelectionRange(move(s), move(e));
    markDirtyFromValue();
    scheduleRender();
  }

  function autoIndentAfterNewline(ed) {
    var pos = ed.selectionStart;
    var v = ed.value;
    if (pos !== ed.selectionEnd || v.charAt(pos - 1) !== '\n') return;
    var ls = v.lastIndexOf('\n', pos - 2) + 1;
    var line = v.slice(ls, pos - 1);
    var m = (state.format === 'markdown' ? /^([ \t]*)(?:([-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|(>)[ \t]?)?/
      : /^([ \t]*)/).exec(line);
    if (!m) return;
    var indent = m[1];
    if (m[2]) indent += m[2] + ' ';
    else if (m[3]) indent += '> ';
    if (!indent) return;
    var nextCh = v.charAt(pos);
    if (nextCh && !/\s/.test(nextCh)) return;
    ed.setRangeText(indent, pos, pos, 'end');
  }

  function wirePreview() {
    el.previewScroll.addEventListener('scroll', onPreviewScroll, { passive: true });

    var showLink = function (e) {
      var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      var href = a ? (a.getAttribute('data-native-href') || a.getAttribute('href') || '') : '';
      if (a && a.classList.contains('heading-anchor')) href = '';
      el.statusLink.textContent = href;
      el.statusLink.title = href;
    };
    el.preview.addEventListener('mouseover', showLink);
    el.preview.addEventListener('focusin', showLink);
    el.preview.addEventListener('mouseleave', function () { el.statusLink.textContent = ''; });

    el.preview.addEventListener('click', function (e) {
      var target = e.target;
      if (!target || typeof target.closest !== 'function') return;

      var edit = target.closest('.preview-edit-control');
      var editTarget = edit && previewEditTargets.get(edit);
      if (editTarget) { e.preventDefault(); openPreviewEdit(editTarget, edit); return; }

      var copy = target.closest('[data-copy-code]');
      if (copy) { e.preventDefault(); copyCode(copy); return; }

      var link = target.closest('a[href]');
      var rawHref = link ? (link.getAttribute('data-native-href') || link.getAttribute('href') || '') : '';
      if (link && rawHref.charAt(0) === '#' && !link.classList.contains('heading-anchor')) {
        e.preventDefault();
        jumpToFragment(rawHref.slice(1));
        return;
      }
      if (nativeAvailable() && link) {
        e.preventDefault();
        var href = rawHref;
        if (/^(https?:|mailto:)/i.test(href)) {
          Promise.resolve(RV.Native.openExternal(href)).catch(function (err) { reportOpen(err, href); });
        } else {
          var path = RV.Native.resolveLocalUrl(href, state.handle, true);
          var hash = href.indexOf('#') >= 0 ? href.slice(href.indexOf('#') + 1) : '';
          if (path) {
            openNativePath(path, true).then(function (ok) { if (ok && hash) jumpToFragment(hash); });
          }
        }
        return;
      }

      if (link && state.folder && !/^[a-z][a-z\d+.-]*:|^\/\//i.test(rawHref) && openFolderLink(rawHref)) {
        e.preventDefault();
        return;
      }

      var anchor = target.closest('a.heading-anchor');
      if (anchor) {
        e.preventDefault();
        var id = (anchor.getAttribute('href') || '').replace(/^#/, '');
        var item = null;
        for (var i = 0; i < state.toc.length; i++) {
          if (state.toc[i].id === id) { item = state.toc[i]; break; }
        }
        jumpToLine(item ? item.line : currentLine(), id);
      }
    });

    el.preview.addEventListener('change', function (event) {
      if (event.target.matches('input[data-rv-task]')) toggleTaskFromPreview(event.target);
    });
    el.preview.addEventListener('keydown', function (e) {
      var target = e.target;
      if (!target || typeof target.closest !== 'function') return;
      var copy = target.closest('[data-copy-code]');
      if (copy && (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar')) {
        e.preventDefault();
        copyCode(copy);
      }
    });

    el.toc.addEventListener('click', function (e) {
      var toggle = e.target.closest && e.target.closest('[data-toc-toggle]');
      if (toggle && activeTab) {
        var node = tocNodes[+toggle.getAttribute('data-toc-toggle')];
        var collapsed = activeTab.tocCollapsed, index = collapsed.indexOf(node.item.id);
        if (index < 0) collapsed.push(node.item.id); else collapsed.splice(index, 1);
        applyTocFilter(); markActiveToc(); return;
      }
      var a = e.target && e.target.closest ? e.target.closest('a[data-i]') : null;
      if (!a) return;
      e.preventDefault();
      var item = state.toc[+a.getAttribute('data-i')];
      if (item) {
        jumpToLine(item.line, item.id);
        if (isNarrowWorkspace()) {
          closeMobileSidebar();
          (state.mode === 'write' ? el.editor : el.previewScroll).focus({ preventScroll: true });
        }
      }
    });

    ['tocExpandAll', 'tocCollapseAll'].forEach(function (id) {
      $(id).addEventListener('click', function () {
        if (!activeTab) return;
        activeTab.tocCollapsed = id === 'tocExpandAll' ? [] : tocNodes.filter(function (node) { return node.branches.length; }).map(function (node) { return node.item.id; });
        applyTocFilter(); markActiveToc();
      });
    });
    el.tocFilter.addEventListener('input', function () {
      state.tocFilter = el.tocFilter.value;
      applyTocFilter();
      markActiveToc();
    });

    el.tocClear.addEventListener('click', function () {
      el.tocFilter.value = '';
      state.tocFilter = '';
      applyTocFilter(); markActiveToc();
      el.tocFilter.focus();
    });
  }

  function wireDragDrop() {
    if (nativeAvailable()) {
      ['dragenter', 'dragover', 'drop'].forEach(function (type) {
        window.addEventListener(type, function (e) { e.preventDefault(); });
      });
      return;
    }
    var depth = 0;

    function hasFiles(e) {
      var dt = e.dataTransfer;
      if (!dt || !dt.types) return false;
      for (var i = 0; i < dt.types.length; i++) if (dt.types[i] === 'Files') return true;
      return false;
    }

    window.addEventListener('dragenter', function (e) {
      if (!hasFiles(e)) return;
      depth++;
      document.body.classList.add('dragover');
      e.preventDefault();
    });
    window.addEventListener('dragover', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', function () {
      depth = Math.max(0, depth - 1);
      if (!depth) document.body.classList.remove('dragover');
    });
    window.addEventListener('drop', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      document.body.classList.remove('dragover');
      handleDrop(e.dataTransfer);
    });
  }

  function handleDrop(dt) {
    var items = dt.items ? Array.prototype.slice.call(dt.items) : [];
    var entries = [];
    items.forEach(function (item) {
      if (item.kind !== 'file') return;
      var entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
      if (entry) entries.push(entry);
    });

    var files = dt.files ? Array.prototype.slice.call(dt.files) : [];
    var mdFile = files.filter(isMarkdown)[0] || files[0];
    var directories = entries.filter(function (x) { return x.isDirectory; });

    // A folder was dropped: open every supported document inside it, each in its own tab.
    if (!mdFile && directories.length) {
      var root = directories[0];
      findDocuments(root).then(function (entries) {
        if (!entries.length) { toast(t('error.notFound'), 'error'); return; }
        return entries.reduce(function (chain, entry) {
          return chain.then(function () { return openFolderEntry(root, entry, true); });
        }, Promise.resolve());
      }).catch(function (err) {
        toast(t('error.open', { name: entryName(directories[0]), reason: (err && err.message) || err }), 'error');
      });
      return;
    }

    if (!mdFile) return;
    Promise.resolve().then(function () {
      var first = items.filter(function (item) {
        return item.kind === 'file' && item.getAsFile && item.getAsFile() === mdFile;
      })[0];
      if (first && first.getAsFileSystemHandle) {
        first.getAsFileSystemHandle().then(function (h) {
          openFileTab(mdFile, h && h.kind === 'file' ? h : null);
        }).catch(function () { openFileTab(mdFile, null); });
      } else {
        openFileTab(mdFile, null);
      }
    });
  }

  function entryName(entry) { return (entry && entry.name) || ''; }

  function isMarkdown(f) {
    return /\.(md|markdown|mdown|mkd|mdwn|txt)$/i.test(f.name || '');
  }

  /** readEntries returns results in batches (about 100 in Chromium): read until empty. */
  function readAll(entry) {
    var reader = entry.createReader();
    var all = [];
    return new Promise(function (resolve) {
      (function more() {
        reader.readEntries(function (list) {
          if (!list || !list.length) { resolve(all); return; }
          all = all.concat(Array.prototype.slice.call(list));
          more();
        }, function () { resolve(all); });
      })();
    });
  }

  var README_RE = /^readme\.(md|markdown|mdown|mdwn|mkd|txt)$/i;

  function findReadme(entry, depth) {
    if (depth > 3) return Promise.resolve(null);
    return readAll(entry).then(function (list) {
      list.sort(function (a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
      for (var i = 0; i < list.length; i++) {
        if (list[i].isFile && README_RE.test(list[i].name)) return list[i];
      }
      var dirs = list.filter(function (x) {
        return x.isDirectory && x.name.charAt(0) !== '.' && x.name !== 'node_modules';
      });
      var idx = 0;
      return (function next() {
        if (idx >= dirs.length) return null;
        return findReadme(dirs[idx++], depth + 1).then(function (found) { return found || next(); });
      })();
    });
  }

  function findDocuments(entry) {
    return readAll(entry).then(function (list) {
      list.sort(function (a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
      var found = list.filter(function (x) { return x.isFile && isSupportedDocument(x.name); });
      var dirs = list.filter(function (x) {
        return x.isDirectory && x.name.charAt(0) !== '.' && x.name !== 'node_modules';
      });
      var idx = 0;
      return (function next(all) {
        if (idx >= dirs.length) return all;
        return findDocuments(dirs[idx++]).then(function (nested) { return next(all.concat(nested)); });
      })(found);
    });
  }

  function openEntry(entry) {
    return new Promise(function (resolve, reject) { entry.file(resolve, reject); });
  }

  /* ----------------------------------------------- dropped folder (browser) */

  var folderUrls = [];

  function relPath(root, entry) {
    return entry.fullPath.slice(root.fullPath.length).replace(/^\//, '');
  }

  /** Resolve href against the open document inside the dropped folder; null if it escapes. */
  function folderPath(href) {
    var f = state.folder;
    if (!f || /^[a-z][a-z\d+.-]*:|^\/\/|^#/i.test(href)) return null;
    var value;
    try { value = decodeURIComponent(href.split(/[?#]/)[0]); } catch (e) { return null; }
    var out = value.charAt(0) === '/' ? [] : f.path.split('/').slice(0, -1);
    var parts = value.split('/');
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i] || parts[i] === '.') continue;
      if (parts[i] === '..') { if (!out.length) return null; out.pop(); } else out.push(parts[i]);
    }
    return out.join('/');
  }

  function folderGet(path, dir) {
    var root = state.folder.root;
    return new Promise(function (resolve, reject) {
      if (!path) { resolve(root); return; }
      (dir ? root.getDirectory : root.getFile).call(root, path, {}, resolve, reject);
    });
  }

  function openFolderEntry(root, entry, inNewTab) {
    var documentId = state.documentId;
    var source = el.editor.value;
    return openEntry(entry).then(function (file) {
      if (!inNewTab && (state.documentId !== documentId || el.editor.value !== source)) return false;
      return (inNewTab ? openFileTab(file, null) : loadFile(file, null)).then(function (ok) {
        if (ok) {
          state.folder = { root: root, path: relPath(root, entry) };
          state.autoBase = true;
          state.baseUrl = '';
          el.baseUrl.value = '';
          render({ immediate: true });
          pushHistory();
        }
        return ok;
      });
    });
  }

  /* ---------------------------------------------------- link navigation history */

  /* ------------------------------------------------------- find in document */

  /* ------------------------------------------------- recent files (native) */

  var RECENT = 'rv.recent';

  function readRecent() {
    try {
      var list = JSON.parse(localStorage.getItem(RECENT) || '[]');
      return Array.isArray(list) ? list.filter(function (p) { return typeof p === 'string'; }) : [];
    } catch (e) { return []; }
  }

  function rememberRecent() {
    if (!nativeAvailable() || !state.handle || !state.handle.path || /^content:/i.test(state.handle.path)) return;
    var path = state.handle.path;
    var list = readRecent().filter(function (p) { return p !== path; });
    list.unshift(path);
    try { localStorage.setItem(RECENT, JSON.stringify(list.slice(0, 8))); } catch (e) { void 0; }
    renderRecent();
  }

  function renderRecent() {
    var list = nativeAvailable() ? readRecent() : [];
    el.recentList.hidden = !list.length;
    if (!list.length) { el.recentList.textContent = ''; return; }
    var html = '<p class="recent-title">' + esc(t('recent.title')) + '</p>';
    for (var i = 0; i < list.length; i++) {
      var name = list[i].replace(/\\/g, '/').split('/').pop();
      html += '<button type="button" class="recent-item" data-path="' + esc(list[i]) + '" title="' +
        esc(list[i]) + '"><b>' + esc(name) + '</b><span dir="ltr">' + esc(list[i]) + '</span></button>';
    }
    el.recentList.innerHTML = html;
  }

  function wireRecent() {
    el.recentList.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-path]') : null;
      if (!b) return;
      var path = b.getAttribute('data-path');
      replaceFromPath(path, RV.Native.openRecent);
    });
  }

  /* --------------------------------------- reload when the file changes on disk */

  var watch = { handle: null, mtime: 0, busy: false };

  function trackModified() {
    var h = state.handle;
    watch.handle = h;
    watch.mtime = 0;
    if (!h || typeof h.modified !== 'function') return;
    h.modified().then(function (m) { if (watch.handle === h) watch.mtime = m; }, function () { void 0; });
  }

  function checkModified() {
    var h = state.handle;
    if (!h || h !== watch.handle || typeof h.modified !== 'function' || watch.busy || !watch.mtime) return;
    if (document.hidden) return;
    watch.busy = true;
    h.modified().then(function (m) {
      if (h !== state.handle || !m || m === watch.mtime) return;
      watch.mtime = m;
      if (state.dirty) { toast(t('info.changedOnDisk', { name: state.name }), 'warning'); return; }
      var top = el.previewScroll.scrollTop;
      return readHandle(h, true).then(function (ok) {
        if (!ok) return;
        if (markdownRender) markdownRender.restoreTop = top;
        else el.previewScroll.scrollTop = top;
        toast(t('info.reloaded', { name: state.name }), 'info');
      });
    }).catch(function () { void 0; }).then(function () { watch.busy = false; });
  }

  var find = { hits: [], index: -1 };

  function clearFindMarks() {
    if (find.hits.length) previewBlocks = [];
    if (RV.Reading) RV.Reading.clearFindVisibility();
    var parents = new Set();
    eachNode('mark.rv-find', function (m) {
      var parent = m.parentNode;
      parent.replaceChild(document.createTextNode(m.textContent), m);
      parents.add(parent);
    }, el.preview);
    parents.forEach(function (parent) { parent.normalize(); });
    find.hits = [];
    find.index = -1;
  }

  function findInCodeLine(line, pattern) {
    var text = line.textContent, matches = [], match;
    pattern.lastIndex = 0;
    while (matches.length + find.hits.length < 1000 && (match = pattern.exec(text))) {
      matches.push({ start: match.index, end: pattern.lastIndex, marks: [] });
    }
    if (!matches.length) return;
    var walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT, null), nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    var offset = 0, index = 0;
    nodes.forEach(function (node) {
      var value = node.nodeValue, limit = offset + value.length;
      if (index < matches.length && matches[index].start < limit && value.length) {
        var fragment = document.createDocumentFragment(), cursor = 0;
        while (index < matches.length && matches[index].start < limit) {
          var hit = matches[index], start = Math.max(0, hit.start - offset), end = Math.min(value.length, hit.end - offset);
          if (start > cursor) fragment.appendChild(document.createTextNode(value.slice(cursor, start)));
          var mark = document.createElement('mark');
          mark.className = 'rv-find';
          mark.textContent = value.slice(start, end);
          fragment.appendChild(mark);
          hit.marks.push(mark);
          cursor = end;
          if (hit.end > limit) break;
          index++;
        }
        if (cursor < value.length) fragment.appendChild(document.createTextNode(value.slice(cursor)));
        node.parentNode.replaceChild(fragment, node);
      }
      offset = limit;
    });
    matches.forEach(function (hit) { find.hits.push(hit.marks); });
  }

  function runFind(keepIndex) {
    var previous = find.index;
    clearFindMarks();
    var q = el.findBar.hidden ? '' : el.findInput.value;
    if (!q) { el.findCount.textContent = ''; return; }
    if (markdownRender) {
      markdownRender.findScroll = !keepIndex;
      el.findCount.textContent = t('preview.loading');
      return;
    }
    if (structuredPreview && structuredPreview.complete) structuredPreview.complete();
    var pattern = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
    if (structuredPreview && structuredPreview.input) {
      var input = structuredPreview.input;
      var matches = new RegExp(pattern.source, 'giu'), result;
      while (find.hits.length < 1000 && (result = matches.exec(input.value))) {
        find.hits.push({ start: result.index, end: matches.lastIndex });
      }
    } else if (structuredPreview && structuredPreview.activateLine) {
      var codePattern = new RegExp(pattern.source, 'giu');
      eachNode('.code-line-text, .code-raw > code', function (line) {
        if (find.hits.length < 1000) findInCodeLine(line, codePattern);
      }, el.preview);
    } else {
      var walker = document.createTreeWalker(el.preview, NodeFilter.SHOW_TEXT, null);
      var nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      for (var i = 0; i < nodes.length && find.hits.length < 1000; i++) {
        var node = nodes[i];
        if (node.parentElement.closest('.preview-edit-control, .structured-path')) continue;
        var match = pattern.exec(node.nodeValue);
        while (match && find.hits.length < 1000) {
          var hit = node.splitText(match.index);
          node = hit.splitText(match[0].length);
          var mark = document.createElement('mark');
          mark.className = 'rv-find';
          hit.parentNode.replaceChild(mark, hit);
          mark.appendChild(hit);
          find.hits.push([mark]);
          match = pattern.exec(node.nodeValue);
        }
      }
    }
    if (!find.hits.length) { el.findCount.textContent = t('find.none'); return; }
    find.index = keepIndex && previous >= 0 ? Math.min(previous, find.hits.length - 1) : 0;
    showFindHit(!keepIndex);
  }

  function showFindHit(scroll) {
    el.findCount.textContent = (find.index + 1) + ' / ' + find.hits.length;
    var current = find.hits[find.index];
    if (structuredPreview && structuredPreview.input) {
      if (scroll) {
        var input = structuredPreview.input;
        input.setSelectionRange(current.start, current.end);
        var row = input.value.slice(0, current.start).split('\n').length - 1;
        input.scrollTop = row * parseFloat(getComputedStyle(input).lineHeight);
      }
      return;
    }
    find.hits.forEach(function (hit) {
      hit.forEach(function (mark) { mark.classList.toggle('current', hit === current); });
    });
    var cur = current[0];
    if (structuredPreview && cur) {
      for (var detail = cur.closest('details'); detail; detail = detail.parentElement.closest('details')) openPreviewDetails(detail);
    }
    if (RV.Reading) { RV.Reading.clearFindVisibility(); RV.Reading.reveal(cur); }
    if (scroll && cur && typeof cur.scrollIntoView === 'function') cur.scrollIntoView({ block: 'center' });
  }

  function stepFind(step) {
    if (!find.hits.length) { runFind(false); return; }
    find.index = (find.index + step + find.hits.length) % find.hits.length;
    showFindHit(true);
  }

  function openFind() {
    if (state.readingFocus) setReadingFocus(false);
    if (comparison.visible && compareLayout() === 'pages') selectComparisonPage('main');
    if (state.mode === 'write') setMode('split');
    if (VisualPreview.kind(state, el.editor.value) && !activeTab.showSource) showFileSource('code');
    el.findBar.hidden = false;
    var input = structuredPreview && structuredPreview.input;
    var sel = input && document.activeElement === input ? input.value.slice(input.selectionStart, input.selectionEnd)
      : window.getSelection ? String(window.getSelection()) : '';
    if (sel && sel.length < 100 && sel.indexOf('\n') < 0) el.findInput.value = sel;
    el.findInput.focus();
    el.findInput.select();
    runFind(false);
  }

  function closeFind() {
    el.findBar.hidden = true;
    clearFindMarks();
    el.findCount.textContent = '';
    var target = structuredPreview && structuredPreview.input || $('structuredFind');
    if (target.getClientRects().length) target.focus({ preventScroll: true });
  }

  function wireFind() {
    $('structuredFind').addEventListener('click', openFind);
    el.findInput.addEventListener('input', function () { runFind(false); });
    el.findInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFind(); }
    });
    el.findNext.addEventListener('click', function () { stepFind(1); });
    el.findPrev.addEventListener('click', function () { stepFind(-1); });
    el.findClose.addEventListener('click', closeFind);
  }

  var nav = { list: [], index: -1, moving: false };

  function currentLocation() {
    if (state.folder) return { folder: state.folder.root, path: state.folder.path };
    if (nativeAvailable() && state.handle && state.handle.path) return { native: state.handle.path };
    return null;
  }

  function sameLocation(a, b) {
    return !!a && !!b && a.native === b.native && a.folder === b.folder && a.path === b.path;
  }

  function pushHistory() {
    if (nav.moving) return;
    var loc = currentLocation();
    if (!loc || sameLocation(loc, nav.list[nav.index])) { updateNavButtons(); return; }
    nav.list = nav.list.slice(0, nav.index + 1);
    nav.list.push(loc);
    nav.index = nav.list.length - 1;
    updateNavButtons();
  }

  function updateNavButtons() {
    if (!el.btnBack) return;
    el.btnBack.disabled = nav.index <= 0;
    el.btnForward.disabled = nav.index >= nav.list.length - 1;
  }

  function goHistory(step) {
    var history = nav;
    var documentId = state.documentId;
    var target = history.index + step;
    var loc = history.list[target];
    if (!loc) return;
    history.moving = true;
    var opening = loc.native
      ? openNativePath(loc.native)
      : (function () {
        var root = loc.folder;
        return new Promise(function (resolve, reject) { root.getFile(loc.path, {}, resolve, reject); })
          .then(function (entry) {
            if (state.documentId !== documentId) return false;
            return confirmDiscard().then(function (ok) { return ok ? openFolderEntry(root, entry) : false; });
          });
      })();
    Promise.resolve(opening).then(function (ok) {
      if (ok) history.index = target;
    }).catch(function (err) { reportOpen(err); }).then(function () {
      history.moving = false;
      updateNavButtons();
    });
  }

  function openFolderLink(href) {
    var documentId = state.documentId;
    var path = folderPath(href);
    if (path === null) return false;
    var hash = href.indexOf('#') >= 0 ? href.slice(href.indexOf('#') + 1) : '';
    var root = state.folder.root;
    var target = /\.(md|markdown|mdown|mkd|mdwn|txt)$/i.test(path)
      ? folderGet(path, false)
      : folderGet(path, true).then(function (dir) {
        return findReadme(dir, 3).then(function (found) {
          if (!found) throw new Error(t('error.notFound'));
          return found;
        });
      });
    target.then(function (entry) {
      if (state.documentId !== documentId) return false;
      return confirmDiscard().then(function (proceed) {
        return proceed ? openFolderEntry(root, entry) : false;
      });
    }).then(function (ok) {
      if (ok && hash) jumpToFragment(hash);
    }).catch(function (err) {
      toast(t('error.open', { name: path, reason: (err && err.message) || err }), 'error');
    });
    return true;
  }

  function loadFolderImages(root) {
    var folder = state.folder;
    eachNode('img[src]', function (img) {
      var path = folderPath(img.getAttribute('src') || '');
      if (path === null) return;
      img.removeAttribute('src');
      folderGet(path, false).then(openEntry).then(function (file) {
        if (state.folder !== folder || !img.isConnected) return;
        var url = URL.createObjectURL(file);
        folderUrls.push({ img: img, url: url });
        img.setAttribute('src', url);
      }).catch(function () { void 0; });
    }, root);
  }

  var paneSizeSteps = Object.create(null);
  function wirePaneDivider(divider, container, min, max, current, resize, finish) {
    var pointer = null;
    function stacked() { return divider.getAttribute('aria-orientation') === 'horizontal'; }
    function rtl() { return document.documentElement.dir === 'rtl'; }
    paneSizeSteps[divider.id] = function (step) {
      resize(step ? current() + step * 3 : 50);
      finish();
    };
    divider.addEventListener('pointerdown', function (event) {
      if (event.button !== 0 || pointer !== null) return;
      pointer = event.pointerId;
      divider.setAttribute('data-dragging', '1');
      if (divider.setPointerCapture) divider.setPointerCapture(pointer);
      event.preventDefault();
    });
    divider.addEventListener('pointermove', function (event) {
      if (pointer === null || event.pointerId !== pointer) return;
      var rect = container.getBoundingClientRect();
      var size = stacked() ? rect.height : rect.width;
      var offset = stacked() ? event.clientY - rect.top
        : rtl() ? rect.right - event.clientX : event.clientX - rect.left;
      if (size > 6) resize((offset - 3) / (size - 6) * 100);
    });
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(function (type) {
      divider.addEventListener(type, function (event) {
        if (pointer === null || event.pointerId !== pointer) return;
        pointer = null;
        divider.removeAttribute('data-dragging');
        finish();
      });
    });
    divider.addEventListener('keydown', function (event) {
      var value, step = stacked() || !rtl() ? 3 : -3;
      if (event.key === 'Home') value = min;
      else if (event.key === 'End') value = max;
      else if (event.key === (stacked() ? 'ArrowUp' : 'ArrowLeft')) value = current() - step;
      else if (event.key === (stacked() ? 'ArrowDown' : 'ArrowRight')) value = current() + step;
      else return;
      event.preventDefault();
      resize(value);
      finish();
    });
  }

  function wireResizer() {
    wirePaneDivider(el.resizer, el.panes, 15, 85, function () { return state.split; }, function (value) {
      state.split = clamp(value, 15, 85);
      applySplit();
    }, function () { saveSettings(); measureParts(); markActiveToc(); });
  }

  function visiblePaneSizes() {
    return Array.from($('paneSizeTarget').options).filter(function (option) {
      return $(option.value).getClientRects().length > 0;
    });
  }
  function showPaneSize() {
    var target = $('paneSizeTarget').value;
    if (target) $('paneSizeValue').value = $(target).getAttribute('aria-valuenow') +
      (target === 'tabRailResizer' ? ' px' : '%');
  }
  function openPaneSizes() {
    var choices = visiblePaneSizes(), select = $('paneSizeTarget');
    if (!choices.length) return;
    Array.from(select.options).forEach(function (option) { option.disabled = !choices.includes(option); });
    if (!choices.some(function (option) { return option.selected; })) select.value = choices[0].value;
    showPaneSize();
    $('paneSizes').showModal();
  }
  function wirePaneSizes() {
    $('paneSizeTarget').addEventListener('change', showPaneSize);
    eachNode('[data-pane-step]', function (button) {
      button.addEventListener('click', function () {
        paneSizeSteps[$('paneSizeTarget').value](Number(button.dataset.paneStep));
        showPaneSize();
      });
    }, $('paneSizes'));
  }

  function shortcutKey(event) {
    var key = (event.key || '').toLowerCase();
    // Keep Latin-layout shortcuts and use the physical letter for non-Latin layouts.
    if (/^[a-z]$/.test(key) || !/^Key[A-Z]$/.test(event.code)) return key;
    return event.code.slice(3).toLowerCase();
  }

  function cycleDocumentTabs(backward) {
    if (tabs.length < 2 || !el.confirmModal.hidden || !el.helpModal.hidden ||
        !$('appearancePanel').hidden || !$('serviceModal').hidden) return;
    var bar = $('documentTabs'), focus = document.activeElement;
    var fromEditor = focus === el.editor, fromTabs = bar.contains(focus);
    var fromInline = structuredPreview && structuredPreview.input === focus;
    var next = (tabs.indexOf(activeTab) + (backward ? -1 : 1) + tabs.length) % tabs.length;
    if (!switchTab(tabs[next].id)) return;
    if (fromEditor) el.editor.focus({ preventScroll: true });
    else if (fromInline) (structuredPreview && structuredPreview.input || el.previewScroll).focus({ preventScroll: true });
    else if (fromTabs) bar.querySelector('[aria-selected="true"]').focus({ preventScroll: true });
  }

  function focusContentsFilter() {
    if (state.readingFocus) setReadingFocus(false);
    state.sidebar = true;
    applySidebar(); updateChrome(); saveSettings();
    el.tocFilter.focus();
    el.tocFilter.select();
  }

  function wireGlobalKeys() {
    document.addEventListener('keydown', function (e) {
      if (!el.confirmModal.hidden || !el.helpModal.hidden || !el.printPreviewModal.hidden || $('previewEditDialog').open || $('paneSizes').open) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (formatAnchor) {
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && shortcutKey(e) === 'l') {
          e.preventDefault();
          closePreviewFormat(true);
        }
        return;
      }
      if (e.key === 'Tab' && e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        cycleDocumentTabs(e.shiftKey);
        return;
      }
      if (e.key === 'F8' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault(); setReadingFocus(!state.readingFocus); return;
      }
      if (state.readingFocus && e.key === 'Escape') { e.preventDefault(); setReadingFocus(false); return; }
      if (state.readingFocus && e.key === 'F10') setReadingFocus(false);
      if (e.key === 'Escape' && $('appMenuPanel').hidden && closeMobileSidebar()) {
        e.preventDefault(); el.btnToc.focus(); return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        var tag = (e.target && e.target.tagName) || '';
        if (tag === 'TEXTAREA' || tag === 'INPUT') return;
        e.preventDefault();
        goHistory(e.key === 'ArrowLeft' ? -1 : 1);
        return;
      }
      var mod = e.ctrlKey || e.metaKey;
      if (!mod || e.altKey) return;
      var key = shortcutKey(e);
      if (key === 's') { e.preventDefault(); save(e.shiftKey); return; }
      if (key === 'o') { e.preventDefault(); pickOpen(); return; }
      if (key === 'p' && !e.shiftKey) { if (!state.hasDocument) return; e.preventDefault(); openPrintPreview('print'); return; }
      if (key === 'f' && e.shiftKey) { e.preventDefault(); openFind(); return; }
      if (key === 'l' && e.shiftKey) { e.preventDefault(); openPreviewFormat(); return; }
      if (key === 'e') { e.preventDefault(); setEditPreview(!state.editPreview); return; }
      if (key === '1') { e.preventDefault(); setMode('write'); return; }
      if (key === '2') { e.preventDefault(); setMode('split'); return; }
      if (key === '3') { e.preventDefault(); setMode('preview'); return; }
      if (key === 'f') { e.preventDefault(); focusContentsFilter(); }
    });
  }

  function wireMisc() {
    if (darkMq && typeof darkMq.addEventListener === 'function') {
      darkMq.addEventListener('change', function () {
        if (state.theme === 'auto') { applyTheme(); updateChrome(); }
      });
    }

    var resizeQueued = false;
    window.addEventListener('resize', function () {
      placeWorkspaceActions();
      refreshComparison();
      applySidebar();
      if (!el.printPreviewModal.hidden) updatePrintPageMetrics();
      el.gutterInner.style.transform = 'translateY(' + (-el.editor.scrollTop) + 'px)';
      if (resizeQueued) return;
      resizeQueued = true;
      setTimeout(function () {
        resizeQueued = false;
        measureParts();
        markActiveToc();
      }, 150);
    });

    window.addEventListener('beforeunload', function (e) {
      captureTab();
      var range = previewEdit && previewEdit.range;
      var unapplied = range && $('previewEditInput').value !== range.source.slice(range.start, range.end);
      if (nativeAvailable() || (!unapplied && !tabs.some(function (tab) { return tab.dirty; }))) return undefined;
      e.preventDefault();
      e.returnValue = '';
      return '';
    });

    window.addEventListener('beforeprint', function () {
      el.previewScroll.scrollTop = 0;
    });
    window.addEventListener('afterprint', cleanupPrintSurface);
  }

  /* ------------------------------------------------------------------ sample */

  var SAMPLE = [
    '# README Viewer',
    '',
    'A local, offline Markdown reader. This sample doubles as a rendering test:',
    'headings, tables, code, links, **bold**, *italic*, ~~strikethrough~~ and `inline code`.',
    '',
    "## Diagrams",
    "",
    "These diagrams render offline in Preview, Split and the second reading pane.",
    "Use **Source** to show the code, **Expand** to zoom, or **Save SVG** to save an image.",
    "",
    "### System flowchart",
    "",
    "```mermaid",
    "flowchart TD",
    "  T[\"Telegram bot\"] --> W[\"Cloudflare Worker · Hono\"]",
    "  A[\"Mini App · Preact\"] --> W",
    "  C[\"Cron trigger\"] --> W",
    "  W --> L[\"Shared accounting and access rules\"]",
    "  L --> D[\"D1 · ledger and encrypted cards\"]",
    "```",
    "",
    "### نمودار توالی فارسی",
    "",
    "این نمونه برای بررسی شکل حروف فارسی و پیام‌های رفت‌وبرگشت است.",
    "",
    "```mermaid",
    "sequenceDiagram",
    "  participant U as کاربر",
    "  participant B as بات تلگرام",
    "  participant S as سرور",
    "  U->>B: ثبت هزینه",
    "  B->>S: ذخیره اطلاعات",
    "  S-->>B: ثبت موفق",
    "  B-->>U: نمایش نتیجه",
    "```",
    "",
    "### Entity relationships",
    "",
    "```mermaid",
    "erDiagram",
    "  USER ||--o{ EXPENSE : records",
    "  GROUP ||--o{ EXPENSE : contains",
    "  USER }o--o{ GROUP : joins",
    "  EXPENSE ||--|{ SHARE : splits",
    "  USER ||--o{ SHARE : owes",
    "```",
    "",
    "### Progress overview",
    "",
    "```mermaid",
    "pie title Reading progress",
    "  \"Completed\" : 6",
    "  \"In progress\" : 3",
    "  \"Remaining\" : 2",
    "```",
    "",
    "> [!NOTE]",
    "> These diagrams render offline with full Mermaid. Use the Layout control on a flowchart to compare Dagre with ELK.",
    "",
    "",
    "### Mindmap",
    "",
    "```mermaid",
    "mindmap",
    "  root((README Viewer))",
    "    Reading",
    "      Tabs",
    "      Search",
    "    Diagrams",
    "      Flowchart",
    "      Sequence",
    "    Export",
    "      HTML",
    "      SVG",
    "```",
    "",
    "### Architecture",
    "",
    "```mermaid",
    "architecture-beta",
    "  service api(server)[API]",
    "  service db(database)[Database]",
    "  api:R -- L:db",
    "```",
    "",
    "",
    "### Mathematics",
    "",
    "Formula labels use native MathML generated by the bundled Mermaid engine.",
    "Try Expand, Save SVG and Export as HTML; no network or extra math fonts are needed.",
    "",
    "```mermaid",
    "flowchart TD",
    "  P[\"$$x^2 + y^2 = z^2$$\"] --> F[\"$$\\frac{a}{b}$$\"]",
    "  F --> I[\"$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$\"]",
    "  I --> M[\"$$\\begin{pmatrix}a & b \\\\\\\\ c & d\\end{pmatrix}$$\"]",
    "```",
    "",
    "",
    '## Tasks',
    '',
    'Turn on **Edit in preview**, then click any checkbox — only its `[ ]` marker is rewritten.',
    '',
    '- [x] Render GitHub flavoured Markdown',
    '- [ ] Learn PostgreSQL',
    '- [ ] Ship the release notes',
    '  - [x] Draft the changelog',
    '  - [ ] Tag the next release',
    '- [ ] Duplicate task',
    '- [ ] Duplicate task',
    '',
    '> Block quotes keep their own direction, and nested lists stay aligned.',
    '',
    '## Code',
    '',
    '```python',
    'def greet(name: str) -> str:',
    '    return f"Hello, {name}!"',
    '```',
    '',
    '```bash',
    'npm test && open index.html',
    '```',
    '',
    '## Table',
    '',
    '| Feature | Status | Notes |',
    '| --- | :---: | --- |',
    '| Task lists | ✅ | Interactive in preview |',
    '| RTL content | ✅ | Per block |',
    '| Offline | ✅ | No network calls |',
    '',
    '## فارسی',
    '',
    'این پاراگراف راست‌به‌چپ است و جهت آن به‌صورت خودکار تشخیص داده می‌شود.',
    'متن فارسی در میان متن English باید درست نمایش داده شود، بدون به‌هم‌ریختن پرانتزها (parentheses).',
    '',
    '- [x] پشتیبانی از کیبورد فارسی',
    '- [ ] پشتیبانی از ورودی چینی و ژاپنی (IME)',
    '',
    '---',
    '',
    'Links: [external](https://github.com) and a relative [reference][ref].',
    '',
    '[ref]: https://example.com "Reference"',
    ''
  ].join('\n');

  function loadSample() {
    setDoc(SAMPLE, 'sample.md', null, { eol: '\n', bom: false, encoding: 'utf-8' });
  }

  /* -------------------------------------------------------------------- boot */

  function cacheEls() {
    var ids = ['layout', 'panes', 'sidebar', 'toc', 'tocFilter', 'tocClear', 'tocEmpty',
      'baseUrl', 'editor', 'editorWrap', 'gutter', 'gutterInner', 'previewScroll', 'preview',
      'emptyState', 'resizer', 'fileName', 'fileState', 'fileInput', 'statusFile', 'statusPos',
      'statusCount', 'statusTasks', 'statusPerf', 'statusLang', 'statusEncoding', 'toasts',
      'editorMeta', 'previewMeta', 'editBadge', 'helpModal', 'confirmModal', 'printPreviewModal', 'printSurface',
      'hljsLight', 'hljsDark', 'btnOpen', 'btnSave', 'btnSaveAs', 'btnReload', 'btnPrint',
      'btnExport', 'btnTheme', 'btnWrap', 'btnSync', 'btnToc', 'btnEdit', 'btnFontUp',
      'btnFontDown', 'btnHelp', 'btnHelpClose', 'btnHelpDone', 'btnConfirmSave', 'btnBack', 'btnForward',
      'btnConfirmDiscard', 'btnConfirmCancel', 'btnEmptyOpen', 'btnEmptySample', 'fontValue',
      'findBar', 'findInput', 'findCount', 'findPrev', 'findNext', 'findClose',
      'statusLink', 'recentList', 'btnFocus', 'btnExitReadingFocus'];
    for (var i = 0; i < ids.length; i++) el[ids[i]] = $(ids[i]);
  }

  function boot() {
    cacheEls();

    md = Markdown.create({
      marked: window.marked,
      purify: window.DOMPurify,
      icons: Icons.svg
    }, { strings: I18n.t });
    hl = Highlight.create({ hljs: window.hljs });

    if (RV.Diagrams) RV.Diagrams.download = download;
    loadSettings();
    Icons.inject(document.body);

    applyTheme();
    applyFont();
    applyWrap();
    applySidebar();
    applySplit();
    document.body.setAttribute('data-mode', state.mode);
    el.panes.setAttribute('data-mode', state.mode);
    el.baseUrl.value = state.baseUrl;

    wireToolbar();
    wireModals();
    wireEditor();
    wirePreview();
    wirePreviewEdit();
    wireDragDrop();
    wireResizer();
    wireGlobalKeys();
    wireMisc();
    wireFind();
    wireRecent();
    wireComparison();
    wireLinkMenus();
    renderRecent();
    setInterval(checkModified, 2000);
    window.addEventListener('focus', checkModified);

    applyLocale();
    var tabbar = $('documentTabs');
    if (!tabbar) {
      tabbar = document.createElement('div'); tabbar.id = 'documentTabs';
      el.panes.parentNode.insertBefore(tabbar, el.panes);
    }
    wireTabReordering(tabbar);
    wireTabRename(tabbar);
    tabbar.addEventListener('scroll', hideTabPreview, { passive: true });
    window.addEventListener('resize', hideTabPreview);
    window.addEventListener('blur', hideTabPreview);
    document.addEventListener('pointerdown', hideTabPreview, true);
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') hideTabPreview();
    });
    $('tabPreview').addEventListener('pointerenter', function () { clearTimeout(tabPreviewCloseTimer); });
    $('tabPreview').addEventListener('pointerleave', function () { leaveTabPreview(tabPreviewAnchor); });
    wireTabRailResizer();
    function revealActiveTab() { scrollTabIntoView(tabbar); }
    if (typeof ResizeObserver === 'function') new ResizeObserver(revealActiveTab).observe(tabbar);
    else window.addEventListener('resize', revealActiveTab);
    document.addEventListener('rv:fonts-layout', revealActiveTab);
    var newButton = $('btnNewTab');
    if (newButton) newButton.addEventListener('click', function () { newTab(); });
    $('btnTabLayout').addEventListener('click', toggleTabLayout);
    wirePaneSizes();
    if (!nativeAvailable() && /(?:^|[?&])desktop(?:-plain)?(?:[=&]|$)/.test(window.location.search)) {
      document.documentElement.dataset.desktopTitlebar = '';
    }
    applyTabLayout();
    newTab();
    markGutterCursor();
    var sessionReady = RV.Reading ? RV.Reading.init(window.RVApp) : Promise.resolve();
    if (RV.Shell) RV.Shell.init({
      undo: function () { undoFromMenu(false); },
      redo: function () { undoFromMenu(true); },
      getTheme: function () { return state.theme; }, setTheme: setTheme,
      find: openFind, filterContents: focusContentsFilter,
      resizeLayout: openPaneSizes, canResizeLayout: function () { return visiblePaneSizes().length > 0; },
      moveTabBack: function () { moveActiveTab(-1); },
      moveTabForward: function () { moveActiveTab(1); },
      close: function () { closeTab(activeTab.id); },
      exportPdf: function () { openPrintPreview('pdf'); },
      verticalTabs: toggleTabLayout,
      canUndo: function () { return !!(activeTab && activeTab.undo.length); },
      canRedo: function () { return !!(activeTab && activeTab.redo.length); }
    });
    if (RV.Appearance) RV.Appearance.init({
      get: function () { var reading = RV.Reading.appearance(); return { theme: state.theme, font: state.font, width: reading.width, spacing: reading.spacing }; },
      preview: function (value) {
        state.font = clamp(Number(value.font) || 16, FONT_MIN, FONT_MAX); applyFont();
        RV.Reading.appearance(value, false); setTheme(value.theme, true);
        requestAnimationFrame(function () { measureParts(); markActiveToc(); });
      },
      save: function () { return saveSettings() && RV.Reading.appearance(RV.Reading.appearance(), true); }
    });
    if (RV.Updates) RV.Updates.init(window.RVApp);
    var workspaceReady = Promise.resolve(sessionReady).then(function () { state.ready = true; });
    workspaceReady.catch(reportOpen);
    if (nativeAvailable()) {
      RV.Native.initialize({
        onTitlebar: applyTabLayout,
        isSupportedFile: isSupportedDocument,
        openPath: function (path) {
          return workspaceReady.then(function () { return openNativePath(path, false, true); }).then(function (ok) {
            if (ok) setMode('preview');
            return ok;
          });
        },
        confirmClose: function () {
          if ($('previewEditDialog').open) return false;
          if ($('paneSizes').open) { $('paneSizes').close(); return false; }
          return workspaceReady.then(function () {
            return RV.Reading && RV.Reading.saveSession();
          }).then(function (saved) {
            return saved || confirmAllDirty();
          });
        }, onError: reportOpen,
        onDrag: function (active) { document.body.classList.toggle('dragover', !!active); }
      }).catch(reportOpen);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  /* Exposed for debugging and for the jsdom test suite. */
  window.RVApp = {
    state: state,
    el: el,
    render: render,
    scheduleRender: scheduleRender,
    toggleTaskFromPreview: toggleTaskFromPreview,
    loadSample: loadSample,
    setDoc: setDoc,
    restoreTab: restoreTab, readSessionFile: readSessionFile, newTab: newTab, switchTab: switchTab, closeTab: closeTab, listTabs: listTabs,
    confirmAllDirty: confirmAllDirty, openFileTab: openFileTab, openHandleTab: openHandleTab,
    whenDocumentsReady: function () { return Promise.all([pendingSave, pendingDiscard]); },
    showComparison: showComparison, hideComparison: hideComparison,
    setEmpty: setEmpty,
    setEditPreview: setEditPreview,
    setMode: setMode,
    setReadingFocus: setReadingFocus,
    save: save,
    openPrintPreview: openPrintPreview,
    closePrintPreview: closePrintPreview,
    executePrint: executePrint,
    confirmDiscard: confirmDiscard,
    openNativePath: openNativePath,
    toast: toast,
    applyLocale: applyLocale,
    SAMPLE: SAMPLE
  };
}());
