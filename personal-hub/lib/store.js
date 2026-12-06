'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Storage is pluggable:
 *  - DATABASE_URL set  -> Postgres (Neon), everything lives in SQL. Use this on Vercel.
 *  - DATABASE_URL unset -> local mode: one JSON file + blobs on disk (laptop / any box with a disk).
 */
async function createStore() {
  if (process.env.DATABASE_URL) {
    const { createPgStore } = require('./store-pg');
    return createPgStore(process.env.DATABASE_URL);
  }
  return createLocalStore(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
}

function createLocalStore(dir) {
  const dbPath = path.join(dir, 'db.json');
  const blobDir = path.join(dir, 'blobs');
  fs.mkdirSync(blobDir, { recursive: true });

  const empty = {
    user: null, notes: [], links: [], files: [], folders: [], sessions: [],
    settings: { appName: 'مركزك' },
  };
  let db = empty;
  if (fs.existsSync(dbPath)) {
    try { db = Object.assign({}, empty, JSON.parse(fs.readFileSync(dbPath, 'utf8'))); }
    catch (e) { console.error('db.json unreadable, starting empty'); }
  }
  if (!Array.isArray(db.folders)) db.folders = [];

  let chain = Promise.resolve();
  function save() {
    const snapshot = JSON.stringify(db);
    chain = chain.then(function () {
      const tmp = dbPath + '.tmp';
      fs.writeFileSync(tmp, snapshot);
      fs.renameSync(tmp, dbPath);
    }).catch(function (e) { console.error('save failed', e.message); });
    return chain;
  }

  function now() { return new Date().toISOString(); }

  function orderBy(a, b) {
    var pa = a.pinned ? 1 : 0, pb = b.pinned ? 1 : 0;
    if (pa !== pb) return pb - pa;
    var sa = a.sort_order == null ? Number.MAX_SAFE_INTEGER : a.sort_order;
    var sb = b.sort_order == null ? Number.MAX_SAFE_INTEGER : b.sort_order;
    return sa - sb;
  }

  const BUCKETS = { note: 'notes', link: 'links', file: 'files', folder: 'folders' };

  return {
    mode: 'local',
    async getUser() { return db.user; },
    async getSettings() {
      return Object.assign({ appName: 'مركزك' }, db.settings || {});
    },
    async updateSettings(patch) {
      db.settings = Object.assign({ appName: 'مركزك' }, db.settings || {}, patch || {});
      await save();
      return db.settings;
    },
    async updateUser(patch) {
      if (!db.user) return null;
      if (typeof patch.email === 'string') db.user.email = patch.email;
      if (typeof patch.passHash === 'string') db.user.pass_hash = patch.passHash;
      await save();
      return db.user;
    },
    async createUser(input) {
      db.user = { id: crypto.randomUUID(), email: input.email, pass_hash: input.passHash, created_at: now() };
      await save();
      return db.user;
    },
    async createSession(token, expiresAt) {
      db.sessions = db.sessions.filter(function (s) { return new Date(s.expires_at) > new Date(); });
      db.sessions.push({ token: token, expires_at: expiresAt });
      await save();
    },
    async getSession(token) {
      return db.sessions.find(function (s) { return s.token === token; }) || null;
    },
    async deleteSession(token) {
      db.sessions = db.sessions.filter(function (s) { return s.token !== token; });
      await save();
    },

    // ---- notes ----
    async listNotes() {
      return db.notes.filter(function (n) { return !n.deleted_at; }).slice()
        .sort(function (a, b) { return (b.updated_at || '').localeCompare(a.updated_at || ''); })
        .sort(orderBy)
        .map(function (n) { return Object.assign({}, n, { source: n.source || null }); });
    },
    async createNote(input) {
      const note = { id: crypto.randomUUID(), title: input.title || '', body: input.body || '', folder_id: input.folderId || null, source: input.source || null, created_at: now(), updated_at: now(), deleted_at: null };
      db.notes.push(note);
      await save();
      return note;
    },
    async updateNote(id, patch) {
      const note = db.notes.find(function (n) { return n.id === id; });
      if (!note) return null;
      if (typeof patch.title === 'string') note.title = patch.title;
      if (typeof patch.body === 'string') note.body = patch.body;
      if (patch.folderId !== undefined) note.folder_id = patch.folderId || null;
      if (typeof patch.pinned === 'boolean') note.pinned = patch.pinned;
      if (patch.source !== undefined) note.source = patch.source || null;
      note.updated_at = now();
      await save();
      return Object.assign({}, note);
    },
    async deleteNote(id) {
      const note = db.notes.find(function (n) { return n.id === id; });
      if (note) { note.deleted_at = now(); await save(); }
    },

    // ---- links ----
    async listLinks() {
      return db.links.filter(function (l) { return !l.deleted_at; }).slice()
        .sort(function (a, b) { return (b.created_at || '').localeCompare(a.created_at || ''); })
        .sort(orderBy)
        .map(function (l) { return Object.assign({}, l, { source: l.source || null }); });
    },
    async createLink(input) {
      const link = { id: crypto.randomUUID(), url: input.url, title: input.title || '', folder_id: input.folderId || null, source: input.source || null, created_at: now(), deleted_at: null };
      db.links.push(link);
      await save();
      return link;
    },
    async updateLink(id, patch) {
      const link = db.links.find(function (l) { return l.id === id; });
      if (!link) return null;
      if (typeof patch.url === 'string') link.url = patch.url;
      if (typeof patch.title === 'string') link.title = patch.title;
      if (patch.folderId !== undefined) link.folder_id = patch.folderId || null;
      if (typeof patch.pinned === 'boolean') link.pinned = patch.pinned;
      if (patch.source !== undefined) link.source = patch.source || null;
      await save();
      return Object.assign({}, link);
    },
    async deleteLink(id) {
      const link = db.links.find(function (l) { return l.id === id; });
      if (link) { link.deleted_at = now(); await save(); }
    },

    // ---- folders ----
    async listFolders(kind) {
      return db.folders.filter(function (f) {
        return !f.deleted_at && (!kind || (f.kind || 'file') === kind);
      }).slice()
        .sort(function (a, b) { return (a.name || '').localeCompare(b.name || '', 'ar'); })
        .sort(orderBy)
        .map(function (f) { return Object.assign({}, f, { kind: f.kind || 'file' }); });
    },
    async createFolder(input) {
      const folder = { id: crypto.randomUUID(), name: input.name, parent_id: input.parentId || null, kind: input.kind || 'file', created_at: now(), deleted_at: null };
      db.folders.push(folder);
      await save();
      return folder;
    },
    async updateFolder(id, patch) {
      const folder = db.folders.find(function (f) { return f.id === id; });
      if (!folder) return null;
      if (typeof patch.name === 'string') folder.name = patch.name;
      if (patch.parentId !== undefined) folder.parent_id = patch.parentId || null;
      if (typeof patch.pinned === 'boolean') folder.pinned = patch.pinned;
      await save();
      return Object.assign({}, folder);
    },
    async deleteFolder(id) {
      const folder = db.folders.find(function (f) { return f.id === id; });
      if (!folder) return null;
      const parentId = folder.parent_id || null;
      db.folders.forEach(function (f) { if (f.parent_id === id) f.parent_id = parentId; });
      const kind = folder.kind || 'file';
      const bucket = kind === 'note' ? db.notes : kind === 'link' ? db.links : db.files;
      bucket.forEach(function (x) { if (x.folder_id === id) x.folder_id = parentId; });
      folder.deleted_at = now();
      await save();
      return { movedTo: parentId };
    },

    // ---- files ----
    async listFiles() {
      return db.files.filter(function (f) { return !f.deleted_at; }).slice()
        .sort(function (a, b) { return (b.created_at || '').localeCompare(a.created_at || ''); })
        .sort(orderBy)
        .map(function (f) {
          return { id: f.id, name: f.name, mime: f.mime, size: f.size, folder_id: f.folder_id || null, source: f.source || null, pinned: !!f.pinned, sort_order: f.sort_order == null ? null : f.sort_order, created_at: f.created_at };
        });
    },
    async createFile(input) {
      const id = crypto.randomUUID();
      fs.writeFileSync(path.join(blobDir, id), input.data);
      const meta = { id: id, name: input.name, mime: input.mime, size: input.size, folder_id: input.folderId || null, source: input.source || null, created_at: now(), deleted_at: null };
      db.files.push(meta);
      await save();
      return meta;
    },
    async updateFile(id, patch) {
      const file = db.files.find(function (f) { return f.id === id; });
      if (!file) return null;
      if (typeof patch.name === 'string') file.name = patch.name;
      if (patch.folderId !== undefined) file.folder_id = patch.folderId || null;
      if (typeof patch.pinned === 'boolean') file.pinned = patch.pinned;
      if (patch.source !== undefined) file.source = patch.source || null;
      await save();
      return { id: file.id, name: file.name, mime: file.mime, size: file.size, folder_id: file.folder_id, source: file.source || null, pinned: !!file.pinned, sort_order: file.sort_order == null ? null : file.sort_order, created_at: file.created_at };
    },
    async getFile(id) {
      const meta = db.files.find(function (f) { return f.id === id; });
      if (!meta) return null;
      const p = path.join(blobDir, id);
      if (!fs.existsSync(p)) return null;
      return { id: meta.id, name: meta.name, mime: meta.mime, data: fs.readFileSync(p) };
    },
    async deleteFile(id) {
      const file = db.files.find(function (f) { return f.id === id; });
      if (file) { file.deleted_at = now(); await save(); }
    },

    async reorder(type, ids) {
      const key = BUCKETS[type];
      if (!key) return null;
      const list = db[key];
      ids.forEach(function (id, i) {
        const item = list.find(function (x) { return x.id === id; });
        if (item) item.sort_order = i;
      });
      await save();
      return { updated: ids.length };
    },

    async replaceAll(payload) {
      db.notes = (payload.notes || []).map(function (n) { return Object.assign({ deleted_at: null }, n); });
      db.links = (payload.links || []).map(function (l) { return Object.assign({ deleted_at: null }, l); });
      db.folders = (payload.folders || []).map(function (f) { return Object.assign({ deleted_at: null, kind: f.kind || 'file' }, f); });
      db.files = (payload.files || []).map(function (f) { return Object.assign({ deleted_at: null }, f.meta); });
      try {
        fs.readdirSync(blobDir).forEach(function (name) {
          try { fs.unlinkSync(path.join(blobDir, name)); } catch (e) {}
        });
      } catch (e) {}
      (payload.files || []).forEach(function (f) {
        fs.writeFileSync(path.join(blobDir, f.meta.id), f.data);
      });
      await save();
      return { notes: db.notes.length, links: db.links.length, folders: db.folders.length, files: db.files.length };
    },

    // ---- trash ----
    async listTrash() {
      function pick(list) { return list.filter(function (x) { return !!x.deleted_at; }); }
      return {
        notes: pick(db.notes).map(function (n) { return { id: n.id, title: n.title, body: n.body, deleted_at: n.deleted_at }; }),
        links: pick(db.links).map(function (l) { return { id: l.id, title: l.title, url: l.url, deleted_at: l.deleted_at }; }),
        files: pick(db.files).map(function (f) { return { id: f.id, name: f.name, mime: f.mime, size: f.size, deleted_at: f.deleted_at }; }),
        folders: pick(db.folders).map(function (f) { return { id: f.id, name: f.name, deleted_at: f.deleted_at }; }),
      };
    },
    async restoreItem(type, id) {
      const lists = { note: db.notes, link: db.links, file: db.files, folder: db.folders };
      const list = lists[type];
      if (!list) return null;
      const item = list.find(function (x) { return x.id === id; });
      if (!item) return null;
      item.deleted_at = null;
      await save();
      return { id: id };
    },
    async purgeItem(type, id) {
      const lists = { note: db.notes, link: db.links, file: db.files, folder: db.folders };
      const list = lists[type];
      if (!list) return null;
      const item = list.find(function (x) { return x.id === id; });
      if (!item) return null;
      const idx = list.indexOf(item);
      list.splice(idx, 1);
      if (type === 'file') { try { fs.unlinkSync(path.join(blobDir, id)); } catch (e) {} }
      await save();
      return { id: id };
    },
  };
}

module.exports = { createStore: createStore };
