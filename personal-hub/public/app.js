'use strict';

(function () {
  var state = {
    section: 'notes',
    notes: [],
    files: [],
    links: [],
    folders: [],
    trash: { notes: [], links: [], files: [], folders: [] },
    currentFolder: null,
    cursor: { file: null, note: null, link: null },
    currentNote: null,
    saveTimer: null,
    dirty: false,
    appName: 'مركزك',
    srcPick: loadLastSource(),
    srcFilter: { note: 'all', link: 'all', file: 'all' },
  };

  var $ = function (sel) { return document.querySelector(sel); };
  var $$ = function (sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); };

  function show(el, yes) { el.classList.toggle('hidden', !yes); }

  // ---------------- where an item came from (phone / laptop) ----------------
  var SRC_LABEL = { phone: 'موبايل', laptop: 'لاب' };
  var SRC_OPTIONS = [
    { value: '', label: 'غير محدد' },
    { value: 'phone', label: 'موبايل' },
    { value: 'laptop', label: 'لاب' },
  ];

  function loadLastSource() {
    var v = null;
    try { v = localStorage.getItem('hub:src'); } catch (e) {}
    if (v === 'phone' || v === 'laptop') return v;
    return /Android|iPhone|iPad|iPod|Mobile|Windows Phone/i.test(navigator.userAgent || '') ? 'phone' : 'laptop';
  }

  function saveLastSource(v) {
    try { localStorage.setItem('hub:src', v); } catch (e) {}
  }

  function srcChip(source) {
    if (!SRC_LABEL[source]) return '';
    return '<span class="src-chip">' + SRC_LABEL[source] + '</span>';
  }

  function passSrc(item, kind) {
    var f = state.srcFilter[kind] || 'all';
    if (f === 'all') return true;
    return (item && item.source) === f;
  }

  function paintSeg(seg, value) {
    if (!seg) return;
    Array.prototype.slice.call(seg.querySelectorAll('button[data-v]')).forEach(function (b) {
      b.classList.toggle('on', b.dataset.v === (value || 'all'));
    });
  }

  function paintPickers() {
    $$('.seg[data-pick]').forEach(function (seg) { paintSeg(seg, state.srcPick); });
  }

  // if the current filter would hide the thing that was just created, drop the filter
  function ensureVisible(kind, item) {
    var f = state.srcFilter[kind] || 'all';
    if (f === 'all') return;
    if (item && item.source === f) return;
    state.srcFilter[kind] = 'all';
    paintSeg($('.seg[data-filter="' + kind + '"]'), 'all');
  }

  function showFilterNote(list, kind, total, shown) {
    if (!list) return;
    var existing = list.querySelector('.list-note');
    if (existing) existing.parentNode.removeChild(existing);
    if (shown === 0 && total > 0) {
      var p = document.createElement('p');
      p.className = 'muted tiny list-note';
      p.textContent = 'مفيش حاجات من ' + (SRC_LABEL[state.srcFilter[kind]] || '') + ' هنا. غيّر العرض من فوق.';
      list.appendChild(p);
    }
  }

  function wireSourceControls() {
    $$('.seg[data-pick]').forEach(function (seg) {
      seg.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('button[data-v]') : null;
        if (!b) return;
        state.srcPick = b.dataset.v;
        saveLastSource(state.srcPick);
        paintPickers();
      });
    });
    $$('.seg[data-filter]').forEach(function (seg) {
      var kind = seg.dataset.filter;
      paintSeg(seg, state.srcFilter[kind]);
      seg.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('button[data-v]') : null;
        if (!b) return;
        state.srcFilter[kind] = b.dataset.v;
        paintSeg(seg, b.dataset.v);
        rerender(kind);
      });
    });
    paintPickers();
  }

  var noteSrcSeg = $('.seg[data-note-src]');
  if (noteSrcSeg) {
    noteSrcSeg.addEventListener('click', async function (e) {
      var b = e.target.closest ? e.target.closest('button[data-v]') : null;
      if (!b || !state.currentNote) return;
      var v = b.dataset.v;
      paintSeg(noteSrcSeg, v);
      state.srcPick = v;
      saveLastSource(v);
      paintPickers();
      try {
        await api('/api/notes/' + state.currentNote.id, { method: 'PATCH', body: { source: v } });
        state.currentNote.source = v;
        var i = state.notes.findIndex(function (n) { return n.id === state.currentNote.id; });
        if (i > -1) state.notes[i].source = v;
      } catch (err) {
        toast('مش عارف أحفظ المصدر');
      }
    });
  }

  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg;
    show(t, true);
    clearTimeout(t._timer);
    t._timer = setTimeout(function () { show(t, false); }, 2400);
  }

  function fmtSize(bytes) {
    if (!bytes && bytes !== 0) return '';
    var units = ['بايت', 'ك.ب', 'م.ب', 'ج.ب'];
    var i = 0;
    var n = bytes;
    while (n >= 1024 && i < units.length - 1) { n = n / 1024; i++; }
    return (Math.round(n * 10) / 10) + ' ' + units[i];
  }

  function fmtDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    var now = new Date();
    var sameDay = d.toDateString() === now.toDateString();
    var opts = sameDay
      ? { hour: '2-digit', minute: '2-digit' }
      : { day: 'numeric', month: 'short' };
    try { return d.toLocaleString('ar-EG-u-nu-latn', opts); } catch (e) { return d.toISOString().slice(0, 16).replace('T', ' '); }
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  async function api(path, options) {
    var opts = Object.assign({ headers: {} }, options || {});
    if (opts.body && !(opts.body instanceof FormData)) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    var res = await fetch(path, opts);
    if (res.status === 401) {
      showAuth();
      throw new Error('unauthorized');
    }
    var data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) throw new Error((data && data.error) || ('http_' + res.status));
    return data;
  }

  async function copyText(text, label) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      toast(label || 'اتنسخ');
    } catch (e) {
      toast('مش عارف أنسخ، علّم على النص وانسخه بإيدك');
    }
  }

  // ---------------- auth ----------------
  function applyAppName(name) {
    if (!name) return;
    state.appName = name;
    document.title = name;
    $$('.brand-name').forEach(function (el) { el.textContent = name; });
    $('#auth-title').textContent = name;
  }

  function showAuth() {
    show($('#view-app'), false);
    show($('#view-auth'), true);
    show($('#form-login'), true);
    $('#auth-title').textContent = state.appName || 'مركزك';
    $('#auth-sub').textContent = 'سجّل دخول بالإيميل وكلمة السر.';
    $('#auth-error').classList.add('hidden');
    setTimeout(function () { var i = $('#login-email'); if (i) i.focus(); }, 120);
  }

  function authError(msg) {
    var el = $('#auth-error');
    el.textContent = msg;
    show(el, true);
  }

  $('#form-login').addEventListener('submit', async function (e) {
    e.preventDefault();
    try {
      await api('/api/login', {
        method: 'POST',
        body: { email: $('#login-email').value.trim(), password: $('#login-pass').value },
      });
      $('#login-pass').value = '';
      await enterApp();
    } catch (err) {
      if (err.message === 'too_many_attempts') return authError('محاولات كتير. استنى ربع ساعة وجرب تاني.');
      authError('الإيميل أو كلمة السر غلط.');
    }
  });

  $('#btn-logout').addEventListener('click', async function () {
    if (!confirm('تسجيل الخروج من الجهاز ده؟')) return;
    try { await api('/api/logout', { method: 'POST' }); } catch (e) {}
    location.reload();
  });

  // ---------------- app shell ----------------
  async function enterApp() {
    show($('#view-auth'), false);
    show($('#view-app'), true);
    await refreshAll();
    await loadSettings();
    setSection(state.section);
  }

  async function refreshAll() {
    var results = await Promise.all([
      api('/api/notes').catch(function () { return { notes: [] }; }),
      api('/api/files').catch(function () { return { files: [] }; }),
      api('/api/links').catch(function () { return { links: [] }; }),
      api('/api/folders').catch(function () { return { folders: [] }; }),
      api('/api/trash').catch(function () { return { notes: [], links: [], files: [], folders: [] }; }),
    ]);
    state.notes = results[0].notes || [];
    state.files = results[1].files || [];
    state.links = results[2].links || [];
    state.folders = results[3].folders || [];
    state.trash = results[4];
    renderNotes();
    renderFiles();
    renderLinks();
    updateCounts();
  }

  function updateCounts() {
    $('#count-notes').textContent = state.notes.length;
    $('#count-files').textContent = state.files.length;
    $('#count-links').textContent = state.links.length;
    var t = state.trash || { notes: [], links: [], files: [], folders: [] };
    var total = t.notes.length + t.links.length + t.files.length + t.folders.length;
    $('#count-trash').textContent = total;
  }

  var titles = { notes: 'كتابة', files: 'ملفات', links: 'روابط', settings: 'الإعدادات', trash: 'السلة' };

  function setSection(name) {
    state.section = name;
    $$('.nav-item').forEach(function (b) { b.classList.toggle('active', b.dataset.section === name); });
    ['notes', 'files', 'links', 'settings', 'trash'].forEach(function (s) {
      show($('#section-' + s), s === name);
    });
    $('#section-title').textContent = titles[name];
    show($('#btn-new'), name === 'notes' || name === 'links');
    if (name === 'files') renderFiles();
    if (name === 'trash') renderTrash();
    closeSidebar();
  }

  function openSidebar() { $('#sidebar').classList.add('open'); show($('#scrim'), true); }
  function closeSidebar() { $('#sidebar').classList.remove('open'); show($('#scrim'), false); }

  $('#btn-open-sidebar').addEventListener('click', openSidebar);
  $('#btn-close-sidebar').addEventListener('click', closeSidebar);
  $('#scrim').addEventListener('click', closeSidebar);
  $$('.nav-item').forEach(function (b) {
    b.addEventListener('click', function () { setSection(b.dataset.section); });
  });

  $('#empty-new-note').addEventListener('click', function () { createNote(); });
  $('#empty-pick-file').addEventListener('click', function () { $('#file-input').click(); });
  $('#empty-add-link').addEventListener('click', function () { setSection('links'); $('#link-url').focus(); });

  $('#btn-new').addEventListener('click', function () {
    if (state.section === 'notes') createNote();
    else if (state.section === 'links') $('#link-url').focus();
  });

  // ---------------- pin & order ----------------
  async function togglePin(type, item) {
    var ep = { note: '/api/notes/', link: '/api/links/', file: '/api/files/', folder: '/api/folders/' }[type];
    try {
      await api(ep + item.id, { method: 'PATCH', body: { pinned: !item.pinned } });
      await refreshAll();
      toast(item.pinned ? 'اتشال من المثبت' : 'اتثبت فوق');
    } catch (e) {
      toast('مش عارف أثبت دلوقتي');
    }
  }

  function orderOf(container) {
    return Array.prototype.slice.call(container.children).map(function (el) { return el.dataset.id || ''; }).join(',');
  }

  function commitOrder(container, type) {
    var ids = Array.prototype.slice.call(container.children).map(function (el) { return el.dataset.id; }).filter(Boolean);
    if (!ids.length) return;
    api('/api/reorder', { method: 'POST', body: { type: type, ids: ids } })
      .then(function () { toast('الترتيب اتحفظ'); })
      .catch(function () { toast('مش عارف أحفظ الترتيب'); });
  }

  function attachDrag(container, type) {
    if (!container) return;
    var dragging = null;
    var startOrder = '';
    Array.prototype.slice.call(container.children).forEach(function (el) {
      if (!el.dataset.id) return;
      el.setAttribute('draggable', 'true');
      el.classList.add('draggable');
      el.addEventListener('dragstart', function (e) {
        dragging = el;
        el.classList.add('dragging');
        startOrder = orderOf(container);
        try { e.dataTransfer.setData('text/plain', el.dataset.id); } catch (err) {}
      });
      el.addEventListener('dragend', function () {
        el.classList.remove('dragging');
        var now = orderOf(container);
        if (dragging && now !== startOrder) commitOrder(container, type);
        dragging = null;
      });
      el.addEventListener('dragover', function (e) {
        e.preventDefault();
        if (!dragging || dragging === el) return;
        var r = el.getBoundingClientRect();
        var after = (e.clientY - r.top) > r.height / 2;
        container.insertBefore(dragging, after ? el.nextSibling : el);
      });
    });
  }

  // ---------------- notes ----------------
  function renderNotes() {
    renderCrumbs('note');
    renderFolderGrid('note');
    var list = $('#notes-list');
    list.innerHTML = '';
    var all = state.notes.filter(function (n) { return (n.folder_id || null) === (state.cursor.note || null); });
    var here = all.filter(function (n) { return passSrc(n, 'note'); });
    show($('#notes-empty'), all.length === 0 && foldersIn(state.cursor.note, 'note').length === 0);
    showFilterNote(list, 'note', all.length, here.length);
    here.forEach(function (note) {
      var card = document.createElement('div');
      card.className = 'card clickable';
      card.dataset.id = note.id;
      var snippet = (note.body || '').replace(/\s+/g, ' ').slice(0, 160) || 'ملاحظة فاضية';
      card.innerHTML =
        '<div class="grow">' +
        '<h3>' + esc(note.title || 'بدون عنوان') + '</h3>' +
        '<p>' + esc(snippet) + '</p>' +
        '<div class="meta">' + esc(fmtDate(note.updated_at)) + srcChip(note.source) + '</div>' +
        '</div>' +
        '<div class="row-actions">' +
        '<button class="btn ghost small pin-btn" title="تثبيت فوق" data-pin="' + note.id + '">' + (note.pinned ? '★' : '☆') + '</button>' +
        '<button class="btn ghost small" data-move="' + note.id + '">نقل</button>' +
        '<button class="btn ghost small" data-copy="' + note.id + '">نسخ</button>' +
        '</div>';
      card.querySelector('.grow').addEventListener('click', function () { openNote(note.id); });
      card.querySelector('[data-copy]').addEventListener('click', function (ev) {
        ev.stopPropagation();
        var n = state.notes.find(function (x) { return x.id === note.id; });
        copyText((n.title ? n.title + '\n\n' : '') + n.body, 'النص اتنسخ');
      });
      card.querySelector('[data-move]').addEventListener('click', function (ev) {
        ev.stopPropagation();
        moveItem('note', note);
      });
      card.querySelector('[data-pin]').addEventListener('click', function (ev) {
        ev.stopPropagation();
        togglePin('note', note);
      });
      list.appendChild(card);
    });
    attachDrag(list, 'note');
  }

  async function createNote() {
    if (state.creatingNote) return;          // a double tap must not make two notes
    state.creatingNote = true;
    try {
      var data = await api('/api/notes', { method: 'POST', body: { title: '', body: '', source: state.srcPick } });
      state.notes.unshift(data.note);
      ensureVisible('note', data.note);
      renderNotes();
      updateCounts();
      openNote(data.note.id, true);
    } catch (e) {
      toast('مش عارف أعمل ملاحظة جديدة، جرّب تاني');
    } finally {
      state.creatingNote = false;
    }
  }

  function openNote(id, focusTitle) {
    var note = state.notes.find(function (n) { return n.id === id; });
    if (!note) return;
    state.currentNote = note;
    show($('#notes-list'), false);
    show($('#notes-empty'), false);
    show($('#folders-notes'), false);
    show($('#section-notes .src-bar'), false);
    show($('#editor'), true);
    $('#note-title').value = note.title || '';
    $('#note-body').value = note.body || '';
    $('#editor-status').textContent = 'محفوظ';
    paintSeg(noteSrcSeg, note.source || '');
    if (focusTitle) $('#note-title').focus();
    else $('#note-body').focus();
  }

  async function closeEditor() {
    await flushSave();
    state.currentNote = null;
    show($('#editor'), false);
    show($('#notes-list'), true);
    show($('#folders-notes'), true);
    show($('#section-notes .src-bar'), true);
    renderNotes();
  }

  $('#btn-editor-back').addEventListener('click', closeEditor);

  function scheduleSave() {
    if (!state.currentNote) return;
    state.dirty = true;
    $('#editor-status').textContent = 'بيكتب…';
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(flushSave, 700);
  }

  async function flushSave() {
    if (state.savePromise) { try { await state.savePromise; } catch (e) {} }
    if (!state.currentNote || !state.dirty) return;
    var note = state.currentNote;
    var payload = { title: $('#note-title').value, body: $('#note-body').value };
    state.dirty = false;
    try {
      state.savePromise = api('/api/notes/' + note.id, { method: 'PATCH', body: payload });
      var data = await state.savePromise;
      state.savePromise = null;
      Object.assign(note, data.note);
      var idx = state.notes.findIndex(function (n) { return n.id === note.id; });
      if (idx > -1) {
        var updated = state.notes.splice(idx, 1)[0];
        state.notes.unshift(Object.assign({}, updated));
      }
      $('#editor-status').textContent = 'محفوظ';
    } catch (e) {
      state.savePromise = null;
      state.dirty = true;
      $('#editor-status').textContent = 'مش محفوظ!';
      toast('فيه مشكلة في الحفظ، جرّب تاني');
    }
  }

  $('#note-title').addEventListener('input', scheduleSave);
  $('#note-body').addEventListener('input', scheduleSave);
  $('#note-body').addEventListener('blur', flushSave);

  $('#btn-copy-note').addEventListener('click', function () {
    var t = $('#note-title').value;
    var b = $('#note-body').value;
    copyText((t ? t + '\n\n' : '') + b, 'النص اتنسخ');
  });

  $('#btn-delete-note').addEventListener('click', async function () {
    if (!state.currentNote) return;
    if (!confirm('تحذف الملاحظة دي؟')) return;
    var id = state.currentNote.id;
    await api('/api/notes/' + id, { method: 'DELETE' });
    state.notes = state.notes.filter(function (n) { return n.id !== id; });
    refreshAll().catch(function () {});
    state.currentNote = null;
    state.dirty = false;
    show($('#editor'), false);
    show($('#notes-list'), true);
    renderNotes();
    updateCounts();
    toast('اتحذفت');
  });

  // ---------------- modal ----------------
  function closeModal() { $('#modal').classList.add('hidden'); }

  function openModal(opts) {
    var modal = $('#modal');
    $('#modal-title').textContent = opts.title || '';
    var fieldsEl = $('#modal-fields');
    fieldsEl.innerHTML = '';

    opts.fields.forEach(function (f) {
      var wrap = document.createElement('label');
      wrap.className = 'field';
      var label = document.createElement('span');
      label.textContent = f.label;
      wrap.appendChild(label);

      var input;
      if (f.type === 'select') {
        input = document.createElement('select');
        input.className = 'input';
        (f.options || []).forEach(function (o) {
          var opt = document.createElement('option');
          opt.value = o.value;
          opt.textContent = o.label;
          if (String(o.value) === String(f.value == null ? '' : f.value)) opt.selected = true;
          input.appendChild(opt);
        });
      } else {
        input = document.createElement('input');
        input.className = 'input';
        input.type = f.type || 'text';
        input.value = f.value == null ? '' : f.value;
        if (f.dir) input.dir = f.dir;
      }
      input.id = 'modal-f-' + f.name;
      wrap.appendChild(input);
      fieldsEl.appendChild(wrap);
    });

    $('#modal-submit').textContent = opts.submitLabel || 'حفظ';
    modal.classList.remove('hidden');
    setTimeout(function () {
      var first = fieldsEl.querySelector('input, select');
      if (first) { first.focus(); if (first.select) first.select(); }
    }, 60);

    function submit() {
      var values = {};
      opts.fields.forEach(function (f) { values[f.name] = $('#modal-f-' + f.name).value; });
      var btn = $('#modal-submit');
      btn.disabled = true;
      Promise.resolve(opts.onSubmit(values)).then(function (ok) {
        if (ok !== false) closeModal();
      }).finally(function () { btn.disabled = false; });
    }

    $('#modal-submit').onclick = submit;
    fieldsEl.querySelectorAll('input').forEach(function (input) {
      input.onkeydown = function (e) {
        if (e.key === 'Enter') { e.preventDefault(); submit(); }
      };
    });
  }

  $('#modal-cancel').addEventListener('click', closeModal);
  $('#modal').addEventListener('click', function (e) { if (e.target === $('#modal')) closeModal(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeModal(); });

  // ---------------- files & folders ----------------
  var ICON_FOLDER = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z"/></svg>';

  var KINDS = {
    file: { grid: '#folders-grid', crumbs: '#crumbs', noun: 'ملف', plural: 'ملفات' },
    note: { grid: '#folders-notes', crumbs: '#crumbs-notes', noun: 'ملاحظة', plural: 'ملاحظة' },
    link: { grid: '#folders-links', crumbs: '#crumbs-links', noun: 'لينك', plural: 'لينك' },
  };

  function rerender(kind) {
    if (kind === 'note') renderNotes();
    else if (kind === 'link') renderLinks();
    else renderFiles();
  }

  function foldersIn(parentId, kind) {
    kind = kind || 'file';
    return state.folders.filter(function (f) {
      return (f.kind || 'file') === kind && (f.parent_id || null) === (parentId || null);
    });
  }

  function folderById(id) {
    return state.folders.find(function (f) { return f.id === id; });
  }

  function folderPath(id) {
    var path = [];
    var cur = id ? folderById(id) : null;
    var guard = 0;
    while (cur && guard++ < 40) {
      path.unshift(cur);
      cur = cur.parent_id ? folderById(cur.parent_id) : null;
    }
    return path;
  }

  function descendantIds(id, kind) {
    var out = {};
    var stack = [id];
    while (stack.length) {
      var current = stack.pop();
      foldersIn(current, kind).forEach(function (child) { out[child.id] = true; stack.push(child.id); });
    }
    return out;
  }

  function folderOptions(excludeId, kind) {
    kind = kind || 'file';
    var blocked = excludeId ? descendantIds(excludeId, kind) : {};
    if (excludeId) blocked[excludeId] = true;
    var options = [{ value: '', label: 'الرئيسية' }];
    function walk(parentId, depth) {
      foldersIn(parentId, kind).forEach(function (f) {
        if (blocked[f.id]) return;
        options.push({ value: f.id, label: new Array(depth + 1).join('— ') + f.name });
        walk(f.id, depth + 1);
      });
    }
    walk(null, 0);
    return options;
  }

  function renderCrumbs(kind) {
    kind = kind || 'file';
    var el = $(KINDS[kind].crumbs);
    if (!el) return;
    el.innerHTML = '';
    var cur = state.cursor[kind] || null;
    var root = document.createElement('button');
    root.className = 'crumb' + (cur ? '' : ' current');
    root.textContent = 'الرئيسية';
    root.onclick = function () { state.cursor[kind] = null; rerender(kind); };
    el.appendChild(root);
    folderPath(cur).forEach(function (f, i) {
      var sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.textContent = '›';
      el.appendChild(sep);
      var b = document.createElement('button');
      b.className = 'crumb' + (i === folderPath(cur).length - 1 ? ' current' : '');
      b.textContent = f.name;
      b.onclick = function () { state.cursor[kind] = f.id; rerender(kind); };
      el.appendChild(b);
    });
  }

  function itemCountIn(folderId, kind) {
    if (kind === 'note') return state.notes.filter(function (n) { return n.folder_id === folderId; }).length;
    if (kind === 'link') return state.links.filter(function (l) { return l.folder_id === folderId; }).length;
    return state.files.filter(function (f) { return f.folder_id === folderId; }).length;
  }

  function renderFolderGrid(kind) {
    kind = kind || 'file';
    var grid = $(KINDS[kind].grid);
    if (!grid) return;
    grid.innerHTML = '';
    var subfolders = foldersIn(state.cursor[kind], kind);
    subfolders.forEach(function (folder) {
      var n = itemCountIn(folder.id, kind);
      var subCount = foldersIn(folder.id, kind).length;
      var bits = [];
      if (n) bits.push(n + ' ' + KINDS[kind].plural);
      if (subCount) bits.push(subCount + ' مجلد');
      if (!bits.length) bits.push('فاضي');

      var card = document.createElement('div');
      card.className = 'folder-card';
      card.dataset.id = folder.id;
      card.innerHTML =
        '<div class="folder-ico">' + ICON_FOLDER + '</div>' +
        '<div class="folder-name"></div>' +
        '<div class="folder-sub muted tiny"></div>' +
        '<div class="folder-actions">' +
        '<button class="link-btn" data-act="pin">' + (folder.pinned ? '★' : '☆') + '</button>' +
        '<button class="link-btn" data-act="rename">تعديل</button>' +
        '<button class="link-btn danger" data-act="delete">حذف</button>' +
        '</div>';
      card.querySelector('.folder-name').textContent = folder.name;
      card.querySelector('.folder-sub').textContent = bits.join(' • ');
      card.addEventListener('click', function () { state.cursor[kind] = folder.id; rerender(kind); });
      card.querySelector('[data-act="pin"]').addEventListener('click', function (e) {
        e.stopPropagation();
        togglePin('folder', folder);
      });
      card.querySelector('[data-act="rename"]').addEventListener('click', function (e) {
        e.stopPropagation();
        editFolder(folder, kind);
      });
      card.querySelector('[data-act="delete"]').addEventListener('click', function (e) {
        e.stopPropagation();
        removeFolder(folder, kind);
      });
      grid.appendChild(card);
    });
    attachDrag(grid, 'folder');
  }

  async function editFile(file) {
    openModal({
      title: 'تعديل الملف',
      submitLabel: 'حفظ',
      fields: [
        { name: 'name', label: 'الاسم', value: file.name },
        { name: 'folderId', label: 'المجلد', type: 'select', value: file.folder_id || '', options: folderOptions(null, 'file') },
        { name: 'source', label: 'المنشأ', type: 'select', value: file.source || '', options: SRC_OPTIONS },
      ],
      onSubmit: async function (values) {
        if (!values.name.trim()) { toast('اكتب اسم'); return false; }
        var data = await api('/api/files/' + file.id, { method: 'PATCH', body: { name: values.name.trim(), folderId: values.folderId || null, source: values.source || null } });
        var i = state.files.findIndex(function (f) { return f.id === file.id; });
        if (i > -1) state.files[i] = data.file;
        renderFiles();
        toast('اتحفظ');
      },
    });
  }

  async function removeFile(file) {
    if (!confirm('تحذف "' + file.name + '"؟ هيروح للسلة وتقدر ترجّعه.')) return;
    await api('/api/files/' + file.id, { method: 'DELETE' });
    state.files = state.files.filter(function (f) { return f.id !== file.id; });
    await refreshAll();
    renderFiles();
    toast('الملف راح للسلة');
  }

  function editFolder(folder, kind) {
    kind = kind || folder.kind || 'file';
    openModal({
      title: 'تعديل المجلد',
      submitLabel: 'حفظ',
      fields: [
        { name: 'name', label: 'الاسم', value: folder.name },
        { name: 'parentId', label: 'جوه مجلد', type: 'select', value: folder.parent_id || '', options: folderOptions(folder.id, kind) },
      ],
      onSubmit: async function (values) {
        if (!values.name.trim()) { toast('اكتب اسم'); return false; }
        try {
          var data = await api('/api/folders/' + folder.id, { method: 'PATCH', body: { name: values.name.trim(), parentId: values.parentId || null } });
          var i = state.folders.findIndex(function (f) { return f.id === folder.id; });
          if (i > -1) state.folders[i] = data.folder;
          rerender(kind);
          toast('اتحفظ');
        } catch (e) {
          toast('مش عارف أحفظ، جرب اسم تاني');
          return false;
        }
      },
    });
  }

  async function removeFolder(folder, kind) {
    kind = kind || folder.kind || 'file';
    if (!confirm('تحذف مجلد "' + folder.name + '"؟ اللي جواه هيرجع للمجلد اللي فوقه.')) return;
    await api('/api/folders/' + folder.id, { method: 'DELETE' });
    await refreshAll();
    rerender(kind);
    toast('المجلد اتحذف');
  }

  function newFolder(kind) {
    kind = kind || 'file';
    openModal({
      title: 'مجلد جديد',
      submitLabel: 'إنشاء',
      fields: [{ name: 'name', label: 'اسم المجلد', value: '' }],
      onSubmit: async function (values) {
        var name = values.name.trim();
        if (!name) { toast('اكتب اسم'); return false; }
        var data = await api('/api/folders', { method: 'POST', body: { name: name, parentId: state.cursor[kind], kind: kind } });
        state.folders.push(data.folder);
        rerender(kind);
        toast('المجلد اتعمل');
      },
    });
  }

  function moveItem(kind, item) {
    openModal({
      title: 'نقل',
      submitLabel: 'نقل',
      fields: [{ name: 'folderId', label: 'المجلد', type: 'select', value: item.folder_id || '', options: folderOptions(null, kind) }],
      onSubmit: async function (values) {
        var endpoint = kind === 'note' ? '/api/notes/' : '/api/links/';
        await api(endpoint + item.id, { method: 'PATCH', body: { folderId: values.folderId || null } });
        await refreshAll();
        rerender(kind);
        toast('اتنقل');
      },
    });
  }

  function renderFiles() {
    renderCrumbs('file');
    renderFolderGrid('file');
    var list = $('#files-list');
    list.innerHTML = '';
    var all = state.files.filter(function (f) { return (f.folder_id || null) === (state.cursor.file || null); });
    var here = all.filter(function (f) { return passSrc(f, 'file'); });
    showFilterNote(list, 'file', all.length, here.length);
    here.forEach(function (file) {
      var isImg = /^image\//.test(file.mime || '');
      var isVideo = /^video\//.test(file.mime || '');
      var card = document.createElement('div');
      card.className = 'card';
      card.dataset.id = file.id;
      card.innerHTML =
        '<div class="file-ico">' + (isImg
          ? '<img src="/api/files/' + file.id + '/download?inline=1" alt="" loading="lazy" />'
          : '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/></svg>') + '</div>' +
        '<div class="grow">' +
        '<h3></h3>' +
        '<div class="meta"></div>' +
        '</div>' +
        '<div class="row-actions">' +
        (isImg || isVideo ? '<button class="btn ghost small" data-act="preview">معاينة</button>' : '') +
        '<a class="btn primary small" href="/api/files/' + file.id + '/download" download>تنزيل</a>' +
        '<button class="btn ghost small pin-btn" title="تثبيت فوق" data-act="pin">' + (file.pinned ? '★' : '☆') + '</button>' +
        '<button class="btn ghost small" data-act="edit">تعديل</button>' +
        '<button class="btn danger small" data-act="del">حذف</button>' +
        '</div>';
      card.querySelector('h3').textContent = file.name;
      card.querySelector('.meta').innerHTML = esc(fmtSize(file.size) + ' • ' + fmtDate(file.created_at)) + srcChip(file.source);
      var prev = card.querySelector('[data-act="preview"]');
      if (prev) prev.addEventListener('click', function () { openPreview(file); });
      card.querySelector('[data-act="pin"]').addEventListener('click', function () { togglePin('file', file); });
      card.querySelector('[data-act="edit"]').addEventListener('click', function () { editFile(file); });
      card.querySelector('[data-act="del"]').addEventListener('click', function () { removeFile(file); });
      list.appendChild(card);
    });
    attachDrag(list, 'file');
    var nothing = foldersIn(state.cursor.file, 'file').length === 0 && here.length === 0;
    show($('#files-empty'), nothing);
    show($('#folders-grid'), foldersIn(state.cursor.file, 'file').length > 0);
  }

  function openPreview(file) {
    var box = $('#preview');
    var body = $('#preview-body');
    var isVideo = /^video\//.test(file.mime || '');
    body.innerHTML = '';
    var node;
    if (isVideo) {
      node = document.createElement('video');
      node.controls = true;
      node.autoplay = true;
      node.playsInline = true;
    } else {
      node = document.createElement('img');
      node.alt = file.name;
    }
    node.src = '/api/files/' + file.id + '/download?inline=1';
    body.appendChild(node);
    $('#preview-name').textContent = file.name;
    $('#preview-download').setAttribute('href', '/api/files/' + file.id + '/download');
    box.classList.remove('hidden');
  }

  function closePreview() {
    $('#preview').classList.add('hidden');
    $('#preview-body').innerHTML = '';
  }
  $('#preview-close').addEventListener('click', closePreview);
  $('#preview').addEventListener('click', function (e) { if (e.target === $('#preview')) closePreview(); });

  function uploadFiles(fileList) {
    Array.prototype.slice.call(fileList).forEach(function (file) {
      var form = new FormData();
      form.append('file', file, file.name);
      if (state.cursor.file) form.append('folderId', state.cursor.file);
      form.append('source', state.srcPick);
      var xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/files');
      var progress = $('#upload-progress');
      var bar = $('#upload-bar');
      show(progress, true);
      bar.style.width = '0%';
      xhr.upload.onprogress = function (e) {
        if (e.lengthComputable) bar.style.width = Math.round((e.loaded / e.total) * 100) + '%';
      };
      xhr.onload = function () {
        show(progress, false);
        if (xhr.status === 401) return showAuth();
        if (xhr.status >= 200 && xhr.status < 300) {
          var data = JSON.parse(xhr.responseText);
          state.files.unshift(data.file);
          ensureVisible('file', data.file);
          renderFiles();
          updateCounts();
          toast('اترفع: ' + data.file.name);
        } else {
          toast('الرفع فشل (' + xhr.status + ')');
        }
      };
      xhr.onerror = function () { show(progress, false); toast('الرفع فشل، اتأكد من النت'); };
      xhr.send(form);
    });
  }

  var restoreBtn = $('#btn-restore');
  if (restoreBtn) {
    restoreBtn.addEventListener('click', function () { $('#restore-input').click(); });
    $('#restore-input').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!f) return;
      if (!confirm('هيتم استبدال كل اللي موجود دلوقتي بمحتوى النسخة الاحتياطية. تكمل؟')) return;
      var status = $('#restore-status');
      status.textContent = 'بيرجع…';
      var form = new FormData();
      form.append('file', f, f.name);
      api('/api/restore', { method: 'POST', body: form }).then(function (data) {
        status.textContent = 'اتسترجع: ' + data.restored.notes + ' ملاحظة، ' + data.restored.links + ' لينك، ' + data.restored.files + ' ملف';
        return refreshAll();
      }).then(function () {
        toast('النسخة رجعت');
      }).catch(function () {
        status.textContent = 'الملف مش مقروء أو مش نسخة احتياطية';
        toast('الاسترجاع فشل');
      });
    });
  }

  $('#btn-pick-file').addEventListener('click', function () { $('#file-input').click(); });
  var uploadTop = $('#btn-upload-top');
  if (uploadTop) uploadTop.addEventListener('click', function () { $('#file-input').click(); });
  $('#btn-new-folder').addEventListener('click', function () { newFolder('file'); });
  $('#btn-new-folder-notes').addEventListener('click', function () { newFolder('note'); });
  $('#btn-new-folder-links').addEventListener('click', function () { newFolder('link'); });
  $('#file-input').addEventListener('change', function (e) {
    if (e.target.files && e.target.files.length) uploadFiles(e.target.files);
    e.target.value = '';
  });

  var dz = $('#dropzone');
  ['dragenter', 'dragover'].forEach(function (ev) {
    dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.add('drag'); });
  });
  ['dragleave', 'drop'].forEach(function (ev) {
    dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.remove('drag'); });
  });
  dz.addEventListener('drop', function (e) {
    if (e.dataTransfer && e.dataTransfer.files.length) uploadFiles(e.dataTransfer.files);
  });
  dz.addEventListener('click', function (e) {
    if (e.target.tagName !== 'BUTTON') $('#file-input').click();
  });

  // ---------------- links ----------------
  function renderLinks() {
    renderCrumbs('link');
    renderFolderGrid('link');
    var list = $('#links-list');
    list.innerHTML = '';
    var all = state.links.filter(function (l) { return (l.folder_id || null) === (state.cursor.link || null); });
    var here = all.filter(function (l) { return passSrc(l, 'link'); });
    show($('#links-empty'), all.length === 0 && foldersIn(state.cursor.link, 'link').length === 0);
    showFilterNote(list, 'link', all.length, here.length);
    here.forEach(function (link) {
      var card = document.createElement('div');
      card.className = 'card';
      card.dataset.id = link.id;
      var host = '';
      try { host = new URL(link.url).hostname.replace(/^www\./, ''); } catch (e) { host = ''; }
      card.innerHTML =
        '<div class="file-ico">' + '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1"/></svg>' + '</div>' +
        '<div class="grow">' +
        '<h3>' + esc(link.title || host || link.url) + '</h3>' +
        '<p>' + esc(link.url) + '</p>' +
        '<div class="meta">' + esc(fmtDate(link.created_at)) + srcChip(link.source) + '</div>' +
        '</div>' +
        '<div class="row-actions">' +
        '<a class="btn ghost small" href="' + esc(link.url) + '" target="_blank" rel="noopener">فتح</a>' +
        '<button class="btn ghost small pin-btn" title="تثبيت فوق" data-pin="' + link.id + '">' + (link.pinned ? '★' : '☆') + '</button>' +
        '<button class="btn ghost small" data-edit="' + link.id + '">تعديل</button>' +
        '<button class="btn ghost small" data-copy="' + link.id + '">نسخ</button>' +
        '<button class="btn danger small" data-del="' + link.id + '">حذف</button>' +
        '</div>';
      card.querySelector('[data-copy]').addEventListener('click', function () { copyText(link.url, 'اللينك اتنسخ'); });
      card.querySelector('[data-pin]').addEventListener('click', function () { togglePin('link', link); });
      card.querySelector('[data-edit]').addEventListener('click', function () {
        openModal({
          title: 'تعديل اللينك',
          submitLabel: 'حفظ',
          fields: [
            { name: 'title', label: 'الاسم', value: link.title || '' },
            { name: 'url', label: 'الرابط', value: link.url, dir: 'ltr' },
            { name: 'folderId', label: 'المجلد', type: 'select', value: link.folder_id || '', options: folderOptions(null, 'link') },
            { name: 'source', label: 'المنشأ', type: 'select', value: link.source || '', options: SRC_OPTIONS },
          ],
          onSubmit: async function (values) {
            if (!values.url.trim()) { toast('اكتب الرابط'); return false; }
            var data = await api('/api/links/' + link.id, { method: 'PATCH', body: { title: values.title, url: values.url, folderId: values.folderId || null, source: values.source || null } });
            var i = state.links.findIndex(function (l) { return l.id === link.id; });
            if (i > -1) state.links[i] = data.link;
            renderLinks();
            toast('اتحفظ');
          },
        });
      });
      card.querySelector('[data-del]').addEventListener('click', async function () {
        await api('/api/links/' + link.id, { method: 'DELETE' });
        state.links = state.links.filter(function (l) { return l.id !== link.id; });
        await refreshAll();
        renderLinks();
      });
      list.appendChild(card);
    });
    attachDrag(list, 'link');
  }

  $('#form-link').addEventListener('submit', async function (e) {
    e.preventDefault();
    if (state.addingLink) return;            // a double tap must not make two links
    var url = $('#link-url').value.trim();
    if (!url) return;
    var title = $('#link-title').value.trim();
    state.addingLink = true;
    try {
      var data = await api('/api/links', { method: 'POST', body: { url: url, title: title, source: state.srcPick } });
      state.links.unshift(data.link);
      ensureVisible('link', data.link);
      $('#link-url').value = '';
      $('#link-title').value = '';
      renderLinks();
      updateCounts();
      toast('اللينك اتضاف');
    } catch (err) {
      toast('مش عارف أضيف اللينك');
    } finally {
      state.addingLink = false;
    }
  });

  // ---------------- settings ----------------
  async function loadSettings() {
    var s = await api('/api/settings');
    applyAppName(s.appName);
    $('#set-appname').value = s.appName || '';
    $('#set-email').value = s.email || '';
    try {
      var b = await api('/api/build');
      var el = $('#build-info');
      if (el) el.textContent = 'إصدار الكود: ' + b.version + ' • النسخة الجاهزة: ' + (b.preparedVersion || '—') + ' • ' + b.files + ' ملف • اتبني ' + b.generatedAtCairo;
    } catch (e) {}
    try {
      var local = await api('/api/local');
      var card = $('#card-local');
      if (card && local && local.local && local.primary) {
        $('#local-url').textContent = local.primary;
        if (local.qr) { $('#local-qr').src = local.qr; show($('#local-qr'), true); }
        else { show($('#local-qr'), false); }
        show(card, true);
      } else if (card) {
        show(card, false);
      }
    } catch (e) {}
  }

  $('#btn-save-appname').addEventListener('click', async function () {
    var name = $('#set-appname').value.trim();
    if (!name) return toast('اكتب اسم الأول');
    try {
      var s = await api('/api/settings', { method: 'PATCH', body: { appName: name } });
      applyAppName(s.appName);
      toast('الاسم اتغير');
    } catch (e) { toast('مش عارف أحفظ الاسم'); }
  });

  $('#btn-save-email').addEventListener('click', async function () {
    var email = $('#set-email').value.trim();
    if (!email) return toast('اكتب الإيميل');
    try {
      var s = await api('/api/settings', { method: 'PATCH', body: { email: email } });
      $('#set-email').value = s.email;
      toast('الإيميل اتغير. استخدمه في الدخول من المرة الجاية');
    } catch (e) { toast('الإيميل مش صح'); }
  });

  $('#btn-save-password').addEventListener('click', async function () {
    var current = $('#pw-current').value;
    var next = $('#pw-new').value;
    var confirm = $('#pw-confirm').value;
    if (!current) return toast('اكتب كلمة السر الحالية');
    if (next.length < 6) return toast('كلمة السر الجديدة لازم ٦ حروف على الأقل');
    if (next !== confirm) return toast('الكلمتين الجداد مش زي بعض');
    try {
      await api('/api/account/password', { method: 'POST', body: { currentPassword: current, newPassword: next } });
      $('#pw-current').value = '';
      $('#pw-new').value = '';
      $('#pw-confirm').value = '';
      toast('كلمة السر اتغيرت');
    } catch (e) {
      toast(e.message === 'invalid_password' ? 'كلمة السر الحالية غلط' : 'مش عارف أغيّر كلمة السر');
    }
  });

  // ---------------- trash ----------------
  function renderTrash() {
    var list = $('#trash-list');
    list.innerHTML = '';
    var t = state.trash || { notes: [], links: [], files: [], folders: [] };
    var rows = [];
    t.folders.forEach(function (f) { rows.push({ type: 'folder', id: f.id, title: f.name, sub: 'مجلد' }); });
    t.files.forEach(function (f) { rows.push({ type: 'file', id: f.id, title: f.name, sub: 'ملف • ' + fmtSize(f.size) }); });
    t.notes.forEach(function (n) { rows.push({ type: 'note', id: n.id, title: n.title || 'بدون عنوان', sub: 'ملاحظة' }); });
    t.links.forEach(function (l) { rows.push({ type: 'link', id: l.id, title: l.title || l.url, sub: 'لينك' }); });

    show($('#trash-empty'), rows.length === 0);

    rows.forEach(function (row) {
      var card = document.createElement('div');
      card.className = 'card';
      card.innerHTML =
        '<div class="grow"><h3></h3><div class="meta"></div></div>' +
        '<div class="trash-actions">' +
        '<button class="btn primary small" data-act="restore">استرجاع</button>' +
        '<button class="btn danger small" data-act="purge">مسح نهائي</button>' +
        '</div>';
      card.querySelector('h3').textContent = row.title;
      card.querySelector('.meta').textContent = row.sub;
      card.querySelector('[data-act="restore"]').addEventListener('click', async function () {
        await api('/api/trash/' + row.type + '/' + row.id + '/restore', { method: 'POST' });
        await refreshAll();
        renderTrash();
        toast('رجع تاني');
      });
      card.querySelector('[data-act="purge"]').addEventListener('click', async function () {
        if (!confirm('مسح نهائي؟ مش هينفع ترجّعه.')) return;
        await api('/api/trash/' + row.type + '/' + row.id, { method: 'DELETE' });
        await refreshAll();
        renderTrash();
        toast('اتمسح نهائي');
      });
      list.appendChild(card);
    });
  }

  // ---------------- search ----------------
  var searchTimer = null;

  function hideSearch() { show($('#search-results'), false); }

  function renderSearchResults(data) {
    var box = $('#search-results');
    box.innerHTML = '';
    var items = [];
    data.folders.forEach(function (f) { items.push({ kind: 'folder', title: f.name, sub: 'مجلد', id: f.id, folder: f }); });
    data.files.forEach(function (f) { items.push({ kind: 'file', title: f.name, sub: 'ملف', id: f.id, file: f }); });
    data.notes.forEach(function (n) { items.push({ kind: 'note', title: n.title || 'بدون عنوان', sub: (n.body || '').slice(0, 60), id: n.id, folder_id: n.folder_id || null }); });
    data.links.forEach(function (l) { items.push({ kind: 'link', title: l.title || l.url, sub: l.url, id: l.id, folder_id: l.folder_id || null }); });

    if (!items.length) {
      box.innerHTML = '<div class="search-empty">مفيش نتايج</div>';
      show(box, true);
      return;
    }

    items.slice(0, 20).forEach(function (item) {
      var el = document.createElement('div');
      el.className = 'search-item';
      el.innerHTML = '<span class="si-ico">' + (item.kind === 'folder' ? ICON_FOLDER : item.kind === 'file' ? '📄' : item.kind === 'note' ? '✎' : '🔗') + '</span>' +
        '<span class="si-text"><div class="si-title"></div><div class="si-sub"></div></span>';
      el.querySelector('.si-title').textContent = item.title;
      el.querySelector('.si-sub').textContent = item.sub || '';
      el.addEventListener('click', function () {
        hideSearch();
        $('#search').value = '';
        if (item.kind === 'folder') {
          var fk = item.folder.kind || 'file';
          var sec = fk === 'note' ? 'notes' : fk === 'link' ? 'links' : 'files';
          setSection(sec);
          state.cursor[fk] = item.id;
          rerender(fk);
        } else if (item.kind === 'file') {
          setSection('files');
          state.cursor.file = item.file.folder_id || null;
          renderFiles();
          openPreview(item.file);
        } else if (item.kind === 'note') {
          setSection('notes');
          state.cursor.note = item.folder_id || null;
          renderNotes();
          openNote(item.id);
        } else if (item.kind === 'link') {
          setSection('links');
          state.cursor.link = item.folder_id || null;
          renderLinks();
        }
      });
      box.appendChild(el);
    });
    show(box, true);
  }

  $('#search').addEventListener('input', function (e) {
    var q = e.target.value.trim();
    clearTimeout(searchTimer);
    if (!q) return hideSearch();
    searchTimer = setTimeout(async function () {
      try {
        var data = await api('/api/search?q=' + encodeURIComponent(q));
        renderSearchResults(data);
      } catch (err) { hideSearch(); }
    }, 220);
  });
  $('#search').addEventListener('blur', function () { setTimeout(hideSearch, 180); });

  // ---------------- theme ----------------
  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('hub-theme', theme); } catch (e) {}
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#f5f7fc' : '#0b0d12');
    var btn = $('#btn-theme');
    if (btn) btn.textContent = theme === 'light' ? 'الوضع الداكن' : 'الوضع الفاتح';
  }

  $('#btn-theme').addEventListener('click', function () {
    applyTheme(currentTheme() === 'light' ? 'dark' : 'light');
  });

  // ---------------- pwa ----------------
  var deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferredPrompt = e;
    show($('#btn-install'), true);
  });
  window.addEventListener('appinstalled', function () {
    show($('#btn-install'), false);
    toast('اتثبت على الجهاز');
  });
  $('#btn-install').addEventListener('click', function () {
    var isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
    var howTo = isIOS
      ? 'من سفاري: زر المشاركة ⤴ ثم "إضافة إلى الشاشة الرئيسية"'
      : 'من قائمة المتصفح ⋮ اختار "تثبيت التطبيق" أو "إضافة إلى الشاشة الرئيسية"';
    if (deferredPrompt) {
      try {
        var p = deferredPrompt;
        deferredPrompt = null;
        p.prompt();
        toast(howTo);
        if (p.userChoice && p.userChoice.then) {
          p.userChoice.then(function (choice) {
            if (choice && choice.outcome === 'accepted') { show($('#btn-install'), false); toast('اتثبت على الجهاز'); }
            else toast(howTo);
          }).catch(function () { toast(howTo); });
        } else { toast(howTo); }
      } catch (e) { toast(howTo); }
      return;
    }
    toast(howTo);
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then(function (reg) {
        reg.update().catch(function () {});
      }).catch(function () {});
    });
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      try {
        if (sessionStorage.getItem('hub-sw-reloaded') === '1') return;
        sessionStorage.setItem('hub-sw-reloaded', '1');
      } catch (e) {}
      location.reload();
    });
  }

  window.addEventListener('online', function () { $('#sync-state').textContent = 'متزامن'; });
  window.addEventListener('offline', function () { $('#sync-state').textContent = 'أوفلاين'; });

  // refresh when the app comes back to the foreground (phone/laptop hand-off)
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && !$('#view-app').classList.contains('hidden')) {
      if (!state.dirty) refreshAll().catch(function () {});
    }
  });

  // ---------------- boot ----------------
  applyTheme(currentTheme());
  wireSourceControls();

  (async function boot() {
    try {
      var s = await fetch('/api/state').then(function (r) { return r.json(); });
      if (s.appName) applyAppName(s.appName);
      if (s.authed) return enterApp();
      return showAuth();
    } catch (e) {
      showAuth();
    }
  })();
})();
