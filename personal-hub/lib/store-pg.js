'use strict';

const crypto = require('crypto');
const { Pool } = require('pg');

async function createPgStore(connectionString) {
  const useSsl = !/sslmode=disable/.test(connectionString);
  const pool = new Pool({
    connectionString: connectionString,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
    max: 3,
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS hub_user (
      id uuid PRIMARY KEY,
      email text,
      pass_hash text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE hub_user ADD COLUMN IF NOT EXISTS email text;
    CREATE TABLE IF NOT EXISTS hub_session (
      token text PRIMARY KEY,
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS hub_note (
      id uuid PRIMARY KEY,
      title text NOT NULL DEFAULT '',
      body text NOT NULL DEFAULT '',
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS hub_link (
      id uuid PRIMARY KEY,
      url text NOT NULL,
      title text NOT NULL DEFAULT '',
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS hub_setting (
      key text PRIMARY KEY,
      value text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS hub_folder (
      id uuid PRIMARY KEY,
      name text NOT NULL,
      parent_id uuid,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS hub_file (
      id uuid PRIMARY KEY,
      name text NOT NULL,
      mime text NOT NULL DEFAULT 'application/octet-stream',
      size bigint NOT NULL,
      data bytea NOT NULL,
      folder_id uuid,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE hub_file ADD COLUMN IF NOT EXISTS folder_id uuid;
    ALTER TABLE hub_note ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
    ALTER TABLE hub_link ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
    ALTER TABLE hub_file ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
    ALTER TABLE hub_folder ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
    ALTER TABLE hub_folder ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'file';
    ALTER TABLE hub_note ADD COLUMN IF NOT EXISTS folder_id uuid;
    ALTER TABLE hub_link ADD COLUMN IF NOT EXISTS folder_id uuid;
    ALTER TABLE hub_note ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false;
    ALTER TABLE hub_link ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false;
    ALTER TABLE hub_file ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false;
    ALTER TABLE hub_folder ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false;
    ALTER TABLE hub_note ADD COLUMN IF NOT EXISTS sort_order int;
    ALTER TABLE hub_link ADD COLUMN IF NOT EXISTS sort_order int;
    ALTER TABLE hub_file ADD COLUMN IF NOT EXISTS sort_order int;
    ALTER TABLE hub_folder ADD COLUMN IF NOT EXISTS sort_order int;
    ALTER TABLE hub_note ADD COLUMN IF NOT EXISTS source text;
    ALTER TABLE hub_link ADD COLUMN IF NOT EXISTS source text;
    ALTER TABLE hub_file ADD COLUMN IF NOT EXISTS source text;
  `);

  function row(r) { return r || null; }

  return {
    mode: 'postgres',
    async getUser() {
      const r = await pool.query('SELECT id, email, pass_hash, created_at FROM hub_user ORDER BY created_at LIMIT 1');
      return row(r.rows[0]);
    },
    async getSettings() {
      const r = await pool.query('SELECT key, value FROM hub_setting');
      const out = { appName: 'مركزك' };
      r.rows.forEach(function (x) { if (x.key === 'appName') out.appName = x.value; });
      return out;
    },
    async updateSettings(patch) {
      if (patch && typeof patch.appName === 'string') {
        await pool.query(
          "INSERT INTO hub_setting (key, value) VALUES ('appName', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
          [patch.appName]
        );
      }
      return this.getSettings();
    },
    async updateUser(patch) {
      const current = await this.getUser();
      if (!current) return null;
      const r = await pool.query(
        'UPDATE hub_user SET email = COALESCE($2, email), pass_hash = COALESCE($3, pass_hash) WHERE id = $1 RETURNING id, email, pass_hash',
        [current.id, typeof patch.email === 'string' ? patch.email : null, typeof patch.passHash === 'string' ? patch.passHash : null]
      );
      return row(r.rows[0]);
    },
    async createUser(input) {
      const r = await pool.query(
        'INSERT INTO hub_user (id, email, pass_hash) VALUES ($1,$2,$3) RETURNING id, email, pass_hash, created_at',
        [crypto.randomUUID(), input.email, input.passHash]
      );
      return r.rows[0];
    },
    async createSession(token, expiresAt) {
      await pool.query('DELETE FROM hub_session WHERE expires_at < now()');
      await pool.query('INSERT INTO hub_session (token, expires_at) VALUES ($1,$2)', [token, expiresAt]);
    },
    async getSession(token) {
      const r = await pool.query('SELECT token, expires_at FROM hub_session WHERE token = $1', [token]);
      return row(r.rows[0]);
    },
    async deleteSession(token) {
      await pool.query('DELETE FROM hub_session WHERE token = $1', [token]);
    },

    async listNotes() {
      const r = await pool.query('SELECT id, title, body, folder_id, source, created_at, updated_at FROM hub_note WHERE deleted_at IS NULL ORDER BY updated_at DESC');
      return r.rows;
    },
    async createNote(input) {
      const r = await pool.query(
        'INSERT INTO hub_note (id, title, body, folder_id, source) VALUES ($1,$2,$3,$4,$5) RETURNING id, title, body, folder_id, source, created_at, updated_at',
        [crypto.randomUUID(), input.title || '', input.body || '', input.folderId || null, input.source || null]
      );
      return r.rows[0];
    },
    async updateNote(id, patch) {
      const r = await pool.query(
        `UPDATE hub_note SET
           title = COALESCE($2, title),
           body = COALESCE($3, body),
           folder_id = CASE WHEN $4::boolean THEN $5::uuid ELSE folder_id END,
           pinned = COALESCE($6::boolean, pinned),
           source = CASE WHEN $7::boolean THEN $8::text ELSE source END,
           updated_at = now()
         WHERE id = $1
         RETURNING id, title, body, folder_id, source, created_at, updated_at`,
        [id, typeof patch.title === 'string' ? patch.title : null, typeof patch.body === 'string' ? patch.body : null, patch.folderId !== undefined, patch.folderId || null, typeof patch.pinned === 'boolean' ? patch.pinned : null, patch.source !== undefined, patch.source || null]
      );
      return row(r.rows[0]);
    },
    async deleteNote(id) {
      await pool.query('UPDATE hub_note SET deleted_at = now() WHERE id = $1', [id]);
    },

    async listLinks() {
      const r = await pool.query('SELECT id, url, title, folder_id, source, created_at FROM hub_link WHERE deleted_at IS NULL ORDER BY created_at DESC');
      return r.rows;
    },
    async createLink(input) {
      const r = await pool.query(
        'INSERT INTO hub_link (id, url, title, folder_id, source) VALUES ($1,$2,$3,$4,$5) RETURNING id, url, title, folder_id, source, created_at',
        [crypto.randomUUID(), input.url, input.title || '', input.folderId || null, input.source || null]
      );
      return r.rows[0];
    },
    async updateLink(id, patch) {
      const r = await pool.query(
        `UPDATE hub_link SET url = COALESCE($2, url), title = COALESCE($3, title),
           folder_id = CASE WHEN $4::boolean THEN $5::uuid ELSE folder_id END,
           pinned = COALESCE($6::boolean, pinned),
           source = CASE WHEN $7::boolean THEN $8::text ELSE source END
         WHERE id = $1
         RETURNING id, url, title, folder_id, source, created_at`,
        [id, typeof patch.url === 'string' ? patch.url : null, typeof patch.title === 'string' ? patch.title : null, patch.folderId !== undefined, patch.folderId || null, typeof patch.pinned === 'boolean' ? patch.pinned : null, patch.source !== undefined, patch.source || null]
      );
      return row(r.rows[0]);
    },
    async deleteLink(id) {
      await pool.query('UPDATE hub_link SET deleted_at = now() WHERE id = $1', [id]);
    },

    async reorder(type, ids) {
      const table = { note: 'hub_note', link: 'hub_link', file: 'hub_file', folder: 'hub_folder' }[type];
      if (!table) return null;
      for (let i = 0; i < ids.length; i++) {
        await pool.query('UPDATE ' + table + ' SET sort_order = $2 WHERE id = $1', [ids[i], i]);
      }
      return { updated: ids.length };
    },

    async replaceAll(payload) {
      await pool.query('DELETE FROM hub_file');
      await pool.query('DELETE FROM hub_note');
      await pool.query('DELETE FROM hub_link');
      await pool.query('DELETE FROM hub_folder');
      for (const f of payload.folders || []) {
        await pool.query('INSERT INTO hub_folder (id, name, parent_id, kind) VALUES ($1,$2,$3,$4)', [f.id, f.name, f.parent_id || null, f.kind || 'file']);
      }
      for (const n of payload.notes || []) {
        await pool.query('INSERT INTO hub_note (id, title, body, folder_id, source) VALUES ($1,$2,$3,$4,$5)', [n.id, n.title || '', n.body || '', n.folder_id || null, n.source || null]);
      }
      for (const l of payload.links || []) {
        await pool.query('INSERT INTO hub_link (id, url, title, folder_id, source) VALUES ($1,$2,$3,$4,$5)', [l.id, l.url, l.title || '', l.folder_id || null, l.source || null]);
      }
      for (const f of payload.files || []) {
        await pool.query('INSERT INTO hub_file (id, name, mime, size, data, folder_id, source) VALUES ($1,$2,$3,$4,$5,$6,$7)', [f.meta.id, f.meta.name, f.meta.mime, f.meta.size, f.data, f.meta.folder_id || null, f.meta.source || null]);
      }
      return { notes: (payload.notes || []).length, links: (payload.links || []).length, folders: (payload.folders || []).length, files: (payload.files || []).length };
    },

    async listFolders(kind) {
      const r = await pool.query(
        'SELECT id, name, parent_id, kind, created_at FROM hub_folder WHERE deleted_at IS NULL AND ($1::text IS NULL OR kind = $1) ORDER BY name',
        [kind || null]
      );
      return r.rows;
    },
    async createFolder(input) {
      const r = await pool.query(
        'INSERT INTO hub_folder (id, name, parent_id, kind) VALUES ($1,$2,$3,$4) RETURNING id, name, parent_id, kind, created_at',
        [crypto.randomUUID(), input.name, input.parentId || null, input.kind || 'file']
      );
      return r.rows[0];
    },
    async updateFolder(id, patch) {
      const r = await pool.query(
        `UPDATE hub_folder SET
           name = COALESCE($2, name),
           parent_id = CASE WHEN $3::boolean THEN $4::uuid ELSE parent_id END
         WHERE id = $1
         RETURNING id, name, parent_id, kind, created_at`,
        [id, typeof patch.name === 'string' ? patch.name : null, patch.parentId !== undefined, patch.parentId || null]
      );
      return row(r.rows[0]);
    },
    async deleteFolder(id) {
      const current = await pool.query('SELECT parent_id, kind FROM hub_folder WHERE id = $1', [id]);
      if (!current.rows[0]) return null;
      const parentId = current.rows[0].parent_id || null;
      const kind = current.rows[0].kind || 'file';
      await pool.query('UPDATE hub_folder SET parent_id = $2 WHERE parent_id = $1', [id, parentId]);
      const table = kind === 'note' ? 'hub_note' : kind === 'link' ? 'hub_link' : 'hub_file';
      await pool.query('UPDATE ' + table + ' SET folder_id = $2 WHERE folder_id = $1', [id, parentId]);
      await pool.query('UPDATE hub_folder SET deleted_at = now() WHERE id = $1', [id]);
      return { movedTo: parentId };
    },

    async listFiles() {
      const r = await pool.query('SELECT id, name, mime, size, folder_id, source, created_at FROM hub_file WHERE deleted_at IS NULL ORDER BY created_at DESC');
      return r.rows.map(function (f) { return Object.assign({}, f, { size: Number(f.size) }); });
    },
    async createFile(input) {
      const r = await pool.query(
        'INSERT INTO hub_file (id, name, mime, size, data, folder_id, source) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, name, mime, size, folder_id, source, created_at',
        [crypto.randomUUID(), input.name, input.mime, input.size, input.data, input.folderId || null, input.source || null]
      );
      return Object.assign({}, r.rows[0], { size: Number(r.rows[0].size) });
    },
    async updateFile(id, patch) {
      const current = await pool.query('SELECT folder_id, source FROM hub_file WHERE id = $1', [id]);
      if (!current.rows[0]) return null;
      const folderId = patch.folderId !== undefined ? (patch.folderId || null) : current.rows[0].folder_id;
      const source = patch.source !== undefined ? (patch.source || null) : current.rows[0].source;
      const r = await pool.query(
        'UPDATE hub_file SET name = COALESCE($2, name), folder_id = $3, source = $4 WHERE id = $1 RETURNING id, name, mime, size, folder_id, source, created_at',
        [id, typeof patch.name === 'string' ? patch.name : null, folderId, source]
      );
      return Object.assign({}, r.rows[0], { size: Number(r.rows[0].size) });
    },
    async getFile(id) {
      const r = await pool.query('SELECT id, name, mime, data FROM hub_file WHERE id = $1', [id]);
      const f = r.rows[0];
      if (!f) return null;
      return { id: f.id, name: f.name, mime: f.mime, data: f.data };
    },
    async deleteFile(id) {
      await pool.query('UPDATE hub_file SET deleted_at = now() WHERE id = $1', [id]);
    },
    async listTrash() {
      const notes = await pool.query("SELECT id, title, body, deleted_at FROM hub_note WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC");
      const links = await pool.query("SELECT id, title, url, deleted_at FROM hub_link WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC");
      const files = await pool.query("SELECT id, name, mime, size, deleted_at FROM hub_file WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC");
      const folders = await pool.query("SELECT id, name, deleted_at FROM hub_folder WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC");
      return {
        notes: notes.rows,
        links: links.rows,
        files: files.rows.map(function (f) { return Object.assign({}, f, { size: Number(f.size) }); }),
        folders: folders.rows,
      };
    },
    async restoreItem(type, id) {
      const table = { note: 'hub_note', link: 'hub_link', file: 'hub_file', folder: 'hub_folder' }[type];
      if (!table) return null;
      const r = await pool.query('UPDATE ' + table + ' SET deleted_at = NULL WHERE id = $1 RETURNING id', [id]);
      return r.rows[0] || null;
    },
    async purgeItem(type, id) {
      const table = { note: 'hub_note', link: 'hub_link', file: 'hub_file', folder: 'hub_folder' }[type];
      if (!table) return null;
      const r = await pool.query('DELETE FROM ' + table + ' WHERE id = $1 RETURNING id', [id]);
      return r.rows[0] || null;
    },
  };
}

module.exports = { createPgStore: createPgStore };
