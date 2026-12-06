'use strict';

const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { createStore } = require('./lib/store');
const { createZip } = require('./lib/zip');
const { readZip } = require('./lib/unzip');
const QRCode = require('qrcode');
const qrTerminal = require('qrcode-terminal');
const { lanUrls, primaryLanUrl, isLocalMode } = require('./lib/lan');

// A plain .env file next to server.js, so a non-developer can keep DATABASE_URL
// or the port in one place instead of typing it on every start. Real environment
// variables always win, so hosting platforms keep working the same way.
function loadEnvFile() {
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return; }
  text.split(/\r?\n/).forEach(function (line) {
    if (/^\s*#/.test(line)) return;
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) return;
    let value = m[2].trim();
    if ((value.charAt(0) === '"' && value.charAt(value.length - 1) === '"') ||
        (value.charAt(0) === "'" && value.charAt(value.length - 1) === "'")) {
      value = value.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  });
}
loadEnvFile();

const SESSION_COOKIE = 'hub_session';
const SESSION_MS = 400 * 24 * 60 * 60 * 1000; // 400 days (browser max cookie lifetime)

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return 'scrypt$' + salt + '$' + hash;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const calc = crypto.scryptSync(String(password), parts[1], 64);
  const expected = Buffer.from(parts[2], 'hex');
  return calc.length === expected.length && crypto.timingSafeEqual(calc, expected);
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach(function (part) {
    const i = part.indexOf('=');
    if (i < 0) return;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function randomToken() {
  const mix = crypto.randomBytes(32);
  const secret = String(process.env.SESSION_SECRET || '');
  // SESSION_SECRET keys the session tokens; without it the token is still 256 random bits.
  return secret ? crypto.createHmac('sha256', secret).update(mix).digest('hex') : mix.toString('hex');
}


// Browsers send the multipart filename as raw UTF-8 bytes; some parsers hand it back
// latin1-decoded. Only re-decode when every char fits in a byte, so we never double-decode.
function decodeFilename(raw) {
  const value = String(raw || '');
  if (!value) return 'file';
  if (!/[^\x00-\xff]/.test(value)) {
    const fixed = Buffer.from(value, 'latin1').toString('utf8');
    if (fixed.indexOf('\uFFFD') === -1) return fixed;
  }
  return value;
}

// Where an item came from: the phone or the laptop. Anything else is "not set".
function pickSource(value) {
  return value === 'phone' || value === 'laptop' ? value : null;
}

async function createApp() {
  const store = await createStore();
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json({ limit: '4mb' }));

  app.use(function (req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; " +
      "style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; " +
      "frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    );
    next();
  });

  app.use(function (req, res, next) {
    if (['POST', 'PATCH', 'PUT', 'DELETE'].indexOf(req.method) === -1) return next();
    const origin = req.headers.origin;
    if (!origin) return next();
    try {
      if (new URL(origin).host === req.headers.host) return next();
    } catch (e) {}
    return res.status(403).json({ error: 'bad_origin' });
  });

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 60 * 1024 * 1024, files: 1 },
  });

  const failures = new Map(); // ip -> {count, first}

  async function currentSession(req) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!token) return null;
    const session = await store.getSession(token);
    if (!session) return null;
    if (new Date(session.expires_at).getTime() < Date.now()) {
      await store.deleteSession(token);
      return null;
    }
    return { token: token, session: session };
  }

  function setSessionCookie(req, res, token) {
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    const parts = [
      SESSION_COOKIE + '=' + token,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=' + Math.floor(SESSION_MS / 1000),
    ];
    if (secure) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function clearSessionCookie(res) {
    res.setHeader('Set-Cookie', SESSION_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  }

  // The one account is seeded from the environment on first boot, then lives in the store.
  async function ensureAccount() {
    const existing = await store.getUser();
    if (existing) return existing;
    const email = String(process.env.HUB_EMAIL || '').trim();
    const password = String(process.env.HUB_PASSWORD || '');
    if (!email || !password) return null;
    return store.createUser({ email: email, passHash: hashPassword(password) });
  }

  async function startSession(req, res) {
    const token = randomToken();
    const expiresAt = new Date(Date.now() + SESSION_MS).toISOString();
    await store.createSession(token, expiresAt);
    setSessionCookie(req, res, token);
  }

  function tooManyFailures(ip) {
    const rec = failures.get(ip);
    if (!rec) return false;
    if (Date.now() - rec.first > 15 * 60 * 1000) {
      failures.delete(ip);
      return false;
    }
    return rec.count >= 12;
  }

  function noteFailure(ip) {
    const rec = failures.get(ip);
    if (!rec || Date.now() - rec.first > 15 * 60 * 1000) failures.set(ip, { count: 1, first: Date.now() });
    else rec.count += 1;
  }

  function requireAuth(req, res, next) {
    currentSession(req).then(function (s) {
      if (!s) return res.status(401).json({ error: 'unauthorized' });
      req.session = s.session;
      req.sessionToken = s.token;
      next();
    }).catch(next);
  }

  // ---- auth -------------------------------------------------------------
  app.get('/api/state', async function (req, res, next) {
    try {
      const user = await store.getUser();
      const session = user ? await currentSession(req) : null;
      const settings = await store.getSettings();
      res.json({ needsSetup: !user, authed: !!session, appName: settings.appName });
    } catch (e) { next(e); }
  });

  // One account only: there is no self-registration.
  app.post('/api/setup', function (req, res) {
    res.status(403).json({ error: 'registration_disabled' });
  });

  app.post('/api/login', async function (req, res, next) {
    try {
      const ip = req.ip || 'unknown';
      if (tooManyFailures(ip)) return res.status(429).json({ error: 'too_many_attempts' });
      const user = await store.getUser();
      if (!user) return res.status(503).json({ error: 'not_configured' });
      const email = String((req.body && req.body.email) || '').trim().toLowerCase();
      const password = String((req.body && req.body.password) || '');
      const emailOk = !!email && String(user.email || '').toLowerCase() === email;
      const passOk = verifyPassword(password, user.pass_hash);
      if (!emailOk || !passOk) {
        noteFailure(ip);
        return res.status(401).json({ error: 'invalid_credentials' });
      }
      failures.delete(ip);
      await startSession(req, res);
      res.json({ ok: true });
    } catch (e) { next(e); }
  });

  app.post('/api/logout', async function (req, res, next) {
    try {
      const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
      if (token) await store.deleteSession(token);
      clearSessionCookie(res);
      res.json({ ok: true });
    } catch (e) { next(e); }
  });

  // ---- notes ------------------------------------------------------------
  app.get('/api/notes', requireAuth, async function (req, res, next) {
    try { res.json({ notes: await store.listNotes() }); } catch (e) { next(e); }
  });

  app.post('/api/notes', requireAuth, async function (req, res, next) {
    try {
      const body = req.body || {};
      const note = await store.createNote({ title: String(body.title || '').slice(0, 200), body: String(body.body || ''), folderId: body.folderId || null, source: pickSource(body.source) });
      res.json({ note: note });
    } catch (e) { next(e); }
  });

  app.patch('/api/notes/:id', requireAuth, async function (req, res, next) {
    try {
      const body = req.body || {};
      const patch = {};
      if (typeof body.title === 'string') patch.title = body.title.slice(0, 200);
      if (typeof body.body === 'string') patch.body = body.body;
      if (body.folderId !== undefined) patch.folderId = body.folderId || null;
      if (typeof body.pinned === 'boolean') patch.pinned = body.pinned;
      if (body.source !== undefined && (pickSource(body.source) || body.source === null || body.source === '')) patch.source = pickSource(body.source);
      const note = await store.updateNote(req.params.id, patch);
      if (!note) return res.status(404).json({ error: 'not_found' });
      res.json({ note: note });
    } catch (e) { next(e); }
  });

  app.delete('/api/notes/:id', requireAuth, async function (req, res, next) {
    try { await store.deleteNote(req.params.id); res.json({ ok: true }); } catch (e) { next(e); }
  });

  // ---- links ------------------------------------------------------------
  app.get('/api/links', requireAuth, async function (req, res, next) {
    try { res.json({ links: await store.listLinks() }); } catch (e) { next(e); }
  });

  app.post('/api/links', requireAuth, async function (req, res, next) {
    try {
      const body = req.body || {};
      let url = String(body.url || '').trim();
      if (!url) return res.status(400).json({ error: 'missing_url' });
      if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) url = 'https://' + url;
      const link = await store.createLink({ url: url.slice(0, 2000), title: String(body.title || '').slice(0, 200), folderId: body.folderId || null, source: pickSource(body.source) });
      res.json({ link: link });
    } catch (e) { next(e); }
  });

  app.patch('/api/links/:id', requireAuth, async function (req, res, next) {
    try {
      const body = req.body || {};
      const patch = {};
      if (typeof body.url === 'string') {
        let url = body.url.trim();
        if (!url) return res.status(400).json({ error: 'missing_url' });
        if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) url = 'https://' + url;
        patch.url = url.slice(0, 2000);
      }
      if (typeof body.title === 'string') patch.title = body.title.slice(0, 200);
      if (body.folderId !== undefined) patch.folderId = body.folderId || null;
      if (typeof body.pinned === 'boolean') patch.pinned = body.pinned;
      if (body.source !== undefined && (pickSource(body.source) || body.source === null || body.source === '')) patch.source = pickSource(body.source);
      const link = await store.updateLink(req.params.id, patch);
      if (!link) return res.status(404).json({ error: 'not_found' });
      res.json({ link: link });
    } catch (e) { next(e); }
  });

  app.delete('/api/links/:id', requireAuth, async function (req, res, next) {
    try { await store.deleteLink(req.params.id); res.json({ ok: true }); } catch (e) { next(e); }
  });

  // ---- folders ----------------------------------------------------------
  app.get('/api/folders', requireAuth, async function (req, res, next) {
    try {
      const kind = ['file', 'note', 'link'].indexOf(req.query.kind) > -1 ? req.query.kind : null;
      res.json({ folders: await store.listFolders(kind) });
    } catch (e) { next(e); }
  });

  async function folderWouldCycle(folderId, parentId) {
    let cursor = parentId;
    const guard = new Set();
    while (cursor) {
      if (cursor === folderId) return true;
      if (guard.has(cursor)) return true;
      guard.add(cursor);
      const folder = (await store.listFolders()).find(function (f) { return f.id === cursor; });
      cursor = folder ? folder.parent_id : null;
    }
    return false;
  }

  app.post('/api/folders', requireAuth, async function (req, res, next) {
    try {
      const body = req.body || {};
      const name = String(body.name || '').trim().slice(0, 80);
      if (!name) return res.status(400).json({ error: 'bad_name' });
      const kind = ['file', 'note', 'link'].indexOf(body.kind) > -1 ? body.kind : 'file';
      const folder = await store.createFolder({ name: name, parentId: body.parentId || null, kind: kind });
      res.json({ folder: folder });
    } catch (e) { next(e); }
  });

  app.patch('/api/folders/:id', requireAuth, async function (req, res, next) {
    try {
      const body = req.body || {};
      const patch = {};
      if (typeof body.name === 'string') {
        const name = body.name.trim().slice(0, 80);
        if (!name) return res.status(400).json({ error: 'bad_name' });
        patch.name = name;
      }
      if (body.parentId !== undefined) {
        if (await folderWouldCycle(req.params.id, body.parentId || null)) {
          return res.status(400).json({ error: 'bad_parent' });
        }
        patch.parentId = body.parentId || null;
      }
      if (typeof body.pinned === 'boolean') patch.pinned = body.pinned;
      const folder = await store.updateFolder(req.params.id, patch);
      if (!folder) return res.status(404).json({ error: 'not_found' });
      res.json({ folder: folder });
    } catch (e) { next(e); }
  });

  app.delete('/api/folders/:id', requireAuth, async function (req, res, next) {
    try {
      const result = await store.deleteFolder(req.params.id);
      if (!result) return res.status(404).json({ error: 'not_found' });
      res.json({ ok: true, movedTo: result.movedTo });
    } catch (e) { next(e); }
  });

  // ---- files ------------------------------------------------------------
  app.get('/api/files', requireAuth, async function (req, res, next) {
    try { res.json({ files: await store.listFiles() }); } catch (e) { next(e); }
  });

  app.post('/api/files', requireAuth, upload.single('file'), async function (req, res, next) {
    try {
      if (!req.file) return res.status(400).json({ error: 'no_file' });
      const name = decodeFilename(req.file.originalname).slice(0, 255) || 'file';
      const file = await store.createFile({
        name: name,
        mime: req.file.mimetype || 'application/octet-stream',
        size: req.file.size,
        data: req.file.buffer,
        folderId: (req.body && req.body.folderId) || null,
        source: pickSource(req.body && req.body.source),
      });
      res.json({ file: file });
    } catch (e) { next(e); }
  });

  app.get('/api/files/:id/download', requireAuth, async function (req, res, next) {
    try {
      const file = await store.getFile(req.params.id);
      if (!file) return res.status(404).send('not found');
      const type = String(file.mime || '');
      const previewable = (/^image\//.test(type) && !/svg/.test(type)) || /^video\//.test(type);
      const inline = req.query.inline === '1' && previewable;
      const safeName = encodeURIComponent(file.name);
      res.setHeader('Content-Type', file.mime || 'application/octet-stream');
      res.setHeader('Content-Length', file.data.length);
      res.setHeader('Content-Disposition', (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + safeName);
      res.setHeader('Cache-Control', 'private, max-age=0, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(file.data);
    } catch (e) { next(e); }
  });

  app.patch('/api/files/:id', requireAuth, async function (req, res, next) {
    try {
      const body = req.body || {};
      const patch = {};
      if (typeof body.name === 'string') {
        const name = body.name.trim().slice(0, 255);
        if (!name) return res.status(400).json({ error: 'bad_name' });
        patch.name = name;
      }
      if (body.folderId !== undefined) patch.folderId = body.folderId || null;
      if (typeof body.pinned === 'boolean') patch.pinned = body.pinned;
      if (body.source !== undefined && (pickSource(body.source) || body.source === null || body.source === '')) patch.source = pickSource(body.source);
      const file = await store.updateFile(req.params.id, patch);
      if (!file) return res.status(404).json({ error: 'not_found' });
      res.json({ file: file });
    } catch (e) { next(e); }
  });

  app.delete('/api/files/:id', requireAuth, async function (req, res, next) {
    try { await store.deleteFile(req.params.id); res.json({ ok: true }); } catch (e) { next(e); }
  });

  app.get('/healthz', function (req, res) { res.json({ ok: true, store: store.mode }); });

  // ---- settings / account ------------------------------------------------
  async function currentAccount() {
    const user = await store.getUser();
    const settings = await store.getSettings();
    return { email: (user && user.email) || '', appName: settings.appName };
  }

  app.get('/api/settings', requireAuth, async function (req, res, next) {
    try { res.json(await currentAccount()); } catch (e) { next(e); }
  });

  app.patch('/api/settings', requireAuth, async function (req, res, next) {
    try {
      const body = req.body || {};
      const patch = {};
      if (typeof body.appName === 'string') {
        const name = body.appName.trim().slice(0, 40);
        if (!name) return res.status(400).json({ error: 'bad_name' });
        patch.appName = name;
      }
      if (typeof body.email === 'string') {
        const email = body.email.trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'bad_email' });
        await store.updateUser({ email: email });
      }
      if (Object.keys(patch).length) await store.updateSettings(patch);
      res.json(await currentAccount());
    } catch (e) { next(e); }
  });

  app.post('/api/account/password', requireAuth, async function (req, res, next) {
    try {
      const body = req.body || {};
      const user = await store.getUser();
      if (!verifyPassword(String(body.currentPassword || ''), user.pass_hash)) {
        return res.status(400).json({ error: 'invalid_password' });
      }
      const next_ = String(body.newPassword || '');
      if (next_.length < 6) return res.status(400).json({ error: 'short_password' });
      await store.updateUser({ passHash: hashPassword(next_) });
      res.json({ ok: true });
    } catch (e) { next(e); }
  });

  // a clean source archive: code and config only, never data or secrets
  // The source archive is built fresh from the files on disk on every request,
  // and carries a build stamp so the downloaded copy can be identified.
  function collectSource(prepared) {
    const root = __dirname;
    const skip = /(^|[\\/])(node_modules|data|test|\.git|\.env)([\\/]|$)|\.(db|sqlite|log)$/i;
    const entries = [];

    function addFile(abs, rel) {
      if (skip.test(rel)) return;
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return;
      entries.push({ name: 'personal-hub/' + rel.split(path.sep).join('/'), data: fs.readFileSync(abs), mtime: stat.mtime });
    }

    function addDir(dir, prefix) {
      fs.readdirSync(dir).forEach(function (name) {
        const abs = path.join(dir, name);
        const rel = prefix ? prefix + '/' + name : name;
        if (skip.test(rel)) return;
        const stat = fs.statSync(abs);
        if (stat.isDirectory()) addDir(abs, rel);
        else addFile(abs, rel);
      });
    }

    ['server.js', 'package.json', 'package-lock.json', 'vercel.json', 'README.md'].forEach(function (f) {
      const abs = path.join(root, f);
      if (fs.existsSync(abs)) addFile(abs, f);
    });
    ['lib', 'api', 'public'].forEach(function (d) {
      const abs = path.join(root, d);
      if (fs.existsSync(abs)) addDir(abs, d);
    });

    if (prepared) {
      // The prepared copy ships a .env wired to this instance's database so a fresh
      // extraction runs with no setup. It carries the database password: never share it.
      const envLines = [
        '# Personal hub - prepared copy',
        '# This file holds your real database password. Never share this folder or this zip.',
        'DATABASE_URL=' + String(process.env.DATABASE_URL || ''),
        'SESSION_SECRET=' + String(process.env.SESSION_SECRET || ''),
        'HUB_EMAIL=' + String(process.env.HUB_EMAIL || ''),
        '',
      ];
      entries.push({ name: 'personal-hub/.env', data: Buffer.from(envLines.join('\n'), 'utf8'), mtime: new Date() });
    }

    entries.sort(function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; });

    const hash = crypto.createHash('sha256');
    entries.forEach(function (e) { hash.update(e.name); hash.update('\u0000'); hash.update(e.data); });
    const sha = hash.digest('hex');
    const now = new Date();
    const build = {
      version: sha.slice(0, 12),
      sha256: sha,
      files: entries.length,
      generatedAt: now.toISOString(),
      generatedAtCairo: now.toLocaleString('en-GB', { timeZone: 'Africa/Cairo' }),
    };

    const stamp = [
      'personal-hub - build stamp',
      'version: ' + build.version,
      'sha256: ' + build.sha256,
      'files: ' + build.files,
      'generated_at_utc: ' + build.generatedAt,
      'generated_at_cairo: ' + build.generatedAtCairo,
      'kind: ' + (prepared ? 'prepared (includes .env with the database password)' : 'clean (no data, no secrets)'),
      'note: this archive is generated from the running source on every download.',
      '',
    ].join('\n');
    entries.push({ name: 'personal-hub/BUILD.txt', data: Buffer.from(stamp, 'utf8'), mtime: now });

    return { entries: entries, build: build };
  }

  // how the phone reaches this machine when it is running at home
  app.get('/api/local', requireAuth, async function (req, res, next) {
    try {
      const port = Number(process.env.PORT || 3000);
      const local = isLocalMode();
      const urls = local ? lanUrls(port) : [];
      const primary = urls.length ? urls[0].url : null;
      let qr = null;
      if (primary) {
        try {
          qr = await QRCode.toDataURL(primary, { margin: 1, width: 320, color: { dark: '#0b0d12', light: '#ffffff' } });
        } catch (e) { qr = null; }
      }
      res.json({ local: local, mode: store.mode, urls: urls, primary: primary, qr: qr });
    } catch (e) { next(e); }
  });

  app.get('/api/build', requireAuth, function (req, res) {
    try {
      const clean = collectSource();
      const ready = collectSource(true);
      res.json(Object.assign({}, clean.build, { preparedVersion: ready.build.version, preparedFiles: ready.build.files }));
    } catch (e) { res.status(500).json({ error: 'build_failed' }); }
  });

  app.get('/api/source-ready.zip', requireAuth, function (req, res, next) {
    try {
      const built = collectSource(true);
      const zip = createZip(built.entries);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', "attachment; filename=\"personal-hub-ready.zip\"");
      res.setHeader('Content-Length', zip.length);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Hub-Build', built.build.version);
      res.end(zip);
    } catch (e) { next(e); }
  });

  app.get('/api/source.zip', requireAuth, function (req, res, next) {
    try {
      const built = collectSource();
      const zip = createZip(built.entries);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', "attachment; filename=\"personal-hub-source.zip\"");
      res.setHeader('Content-Length', zip.length);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Hub-Build', built.build.version);
      res.end(zip);
    } catch (e) { next(e); }
  });

  // ---- trash ------------------------------------------------------------
  app.get('/api/trash', requireAuth, async function (req, res, next) {
    try { res.json(await store.listTrash()); } catch (e) { next(e); }
  });

  app.post('/api/trash/:type/:id/restore', requireAuth, async function (req, res, next) {
    try {
      const item = await store.restoreItem(req.params.type, req.params.id);
      if (!item) return res.status(404).json({ error: 'not_found' });
      res.json({ ok: true });
    } catch (e) { next(e); }
  });

  app.delete('/api/trash/:type/:id', requireAuth, async function (req, res, next) {
    try {
      const item = await store.purgeItem(req.params.type, req.params.id);
      if (!item) return res.status(404).json({ error: 'not_found' });
      res.json({ ok: true });
    } catch (e) { next(e); }
  });

  // ---- search -----------------------------------------------------------
  app.get('/api/search', requireAuth, async function (req, res, next) {
    try {
      const q = String(req.query.q || '').trim().toLowerCase();
      if (!q) return res.json({ notes: [], links: [], files: [], folders: [] });
      const hit = function (value) { return String(value || '').toLowerCase().indexOf(q) !== -1; };
      const notes = (await store.listNotes()).filter(function (n) { return hit(n.title) || hit(n.body); }).slice(0, 8);
      const links = (await store.listLinks()).filter(function (l) { return hit(l.title) || hit(l.url); }).slice(0, 8);
      const files = (await store.listFiles()).filter(function (f) { return hit(f.name); }).slice(0, 8);
      const folders = (await store.listFolders()).filter(function (f) { return hit(f.name); }).slice(0, 8);
      res.json({ notes: notes, links: links, files: files, folders: folders });
    } catch (e) { next(e); }
  });

  // ---- ordering ---------------------------------------------------------
  app.post('/api/reorder', requireAuth, async function (req, res, next) {
    try {
      const body = req.body || {};
      const type = ['note', 'link', 'file', 'folder'].indexOf(body.type) > -1 ? body.type : null;
      if (!type) return res.status(400).json({ error: 'bad_type' });
      const ids = Array.isArray(body.ids) ? body.ids.filter(function (x) { return typeof x === 'string'; }).slice(0, 2000) : null;
      if (!ids) return res.status(400).json({ error: 'bad_ids' });
      const result = await store.reorder(type, ids);
      res.json({ ok: true, updated: result ? result.updated : 0 });
    } catch (e) { next(e); }
  });

  // ---- restore from a backup zip ---------------------------------------
  app.post('/api/restore', requireAuth, upload.single('file'), async function (req, res, next) {
    try {
      if (!req.file || !req.file.buffer) return res.status(400).json({ error: 'missing_file' });
      let entries;
      try { entries = readZip(req.file.buffer); }
      catch (e) { return res.status(400).json({ error: 'not_a_zip' }); }
      const manifestEntry = entries.find(function (e) { return /(^|\/)manifest\.json$/.test(e.name); });
      if (!manifestEntry) return res.status(400).json({ error: 'missing_manifest' });
      let manifest;
      try { manifest = JSON.parse(manifestEntry.data.toString('utf8')); }
      catch (e) { return res.status(400).json({ error: 'bad_manifest' }); }
      const byName = {};
      entries.forEach(function (e) { byName[e.name] = e.data; });
      const base = manifestEntry.name.replace(/manifest\.json$/, '');
      const files = [];
      (manifest.files || []).forEach(function (meta) {
        const candidates = [];
        if (meta.path) candidates.push(meta.path);
        const safe = String(meta.name || 'file').replace(/[\\/\u0000-\u001f]/g, '_');
        candidates.push(base + 'files/' + safe);
        let found = null;
        for (const c of candidates) {
          const key = Object.keys(byName).find(function (k) { return k === c || k.endsWith('/' + c); });
          if (key) { found = byName[key]; break; }
        }
        if (!found) return;
        files.push({
          meta: { id: meta.id, name: meta.name, mime: meta.mime || 'application/octet-stream', size: found.length, folder_id: meta.folder_id || null, source: pickSource(meta.source), pinned: !!meta.pinned, sort_order: meta.sort_order == null ? null : meta.sort_order, created_at: meta.created_at || new Date().toISOString() },
          data: found,
        });
      });
      const counts = await store.replaceAll({
        notes: manifest.notes || [],
        links: manifest.links || [],
        folders: manifest.folders || [],
        files: files,
      });
      res.json({ ok: true, restored: counts });
    } catch (e) { next(e); }
  });

  // ---- backup -----------------------------------------------------------
  app.get('/api/backup.zip', requireAuth, async function (req, res, next) {
    try {
      const notes = await store.listNotes();
      const links = await store.listLinks();
      const folders = await store.listFolders();
      const files = await store.listFiles();
      const entries = [];
      const used = new Set();
      const pathForFile = {};

      for (const file of files) {
        const blob = await store.getFile(file.id);
        if (!blob) continue;
        const safeName = String(file.name || 'file').replace(/[\\/\u0000-\u001f]/g, '_');
        let name = 'files/' + safeName;
        let i = 2;
        while (used.has(name)) { name = 'files/' + i + '-' + safeName; i++; }
        used.add(name);
        entries.push({ name: 'hub-backup/' + name, data: blob.data });
        pathForFile[file.id] = 'hub-backup/' + name;
      }

      entries.unshift({
        name: 'hub-backup/manifest.json',
        data: JSON.stringify({
          app: 'personal hub',
          exportedAt: new Date().toISOString(),
          notes: notes,
          links: links,
          folders: folders,
          files: files.map(function (f) {
            return { id: f.id, name: f.name, mime: f.mime, size: f.size, folder_id: f.folder_id, source: f.source || null, pinned: !!f.pinned, sort_order: f.sort_order == null ? null : f.sort_order, created_at: f.created_at, path: pathForFile[f.id] || null };
          }),
        }, null, 2),
      });

      const zip = createZip(entries);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="hub-backup.zip"');
      res.setHeader('Content-Length', zip.length);
      res.setHeader('Cache-Control', 'no-store');
      res.end(zip);
    } catch (e) { next(e); }
  });

  // the installed app's name follows the settings, so this manifest is generated
  app.get('/manifest.webmanifest', async function (req, res, next) {
    try {
      const settings = await store.getSettings();
      const name = settings.appName || 'مركزك';
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.json({
        name: name,
        short_name: name,
        description: 'مركزك الشخصي: كتابة، ملفات، روابط - متزامن بين الموبايل واللاب.',
        lang: 'ar',
        dir: 'rtl',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'any',
        background_color: '#0b0d12',
        theme_color: '#0b0d12',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      });
    } catch (e) { next(e); }
  });

  // ---- static -----------------------------------------------------------
  // app code must never be served stale: a fix has to reach the device on the next load.
  app.use(express.static(path.join(__dirname, 'public'), {
    index: false,
    etag: true,
    setHeaders: function (res, filePath) {
      if (/\.(png|ico|svg|woff2?|jpg|jpeg|webp)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'public, max-age=86400');
      } else {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      }
    },
  }));
  app.get('*', function (req, res, next) {
    if (req.path.indexOf('/api/') === 0) return next();
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  app.use(function (err, req, res, next) {
    console.error('error', err && err.message);
    if (res.headersSent) return next(err);
    const code = err && err.code === 'LIMIT_FILE_SIZE' ? 413 : 500;
    res.status(code).json({ error: code === 413 ? 'file_too_large' : 'server_error' });
  });

  await ensureAccount();

  return app;
}

module.exports = { createApp: createApp };

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  createApp().then(function (app) {
    app.listen(port, '0.0.0.0', function () {
      const line = '='.repeat(58);
      const urls = lanUrls(port);
      console.log('');
      console.log(line);
      console.log('  مركزك شغال');
      console.log('');
      console.log('  على اللاب نفسه:   http://localhost:' + port);
      if (urls.length) {
        console.log('  من الموبايل (نفس الواي فاي):');
        urls.forEach(function (u, i) {
          console.log('    ' + u.url + (i === 0 ? '   <-- استخدم ده' : ''));
        });
        console.log('');
        console.log('  صوّر الكود ده بكاميرا الموبايل:');
        console.log('');
        qrTerminal.generate(urls[0].url, { small: true }, function (qr) { console.log(qr); });
      } else {
        console.log('  مفيش شبكة متصلة بالجهاز، فمفيش لينك للموبايل دلوقتي.');
        console.log('  وصّل اللاب بالواي فاي وشغّل الأمر تاني.');
      }
      console.log('  التثبيت كتطبيق محتاج HTTPS، فاللينك المحلي بيفتح في المتصفح بس.');
      console.log(line);
      console.log('');
      if (!process.env.DATABASE_URL) {
        console.log('  البيانات محفوظة في: ' + path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'db.json'));
        console.log('  لو شغّلت نسخة تانية في مكان تاني، دي بتبقى بيانات منفصلة.');
        console.log('');
      }
    });
  }).catch(function (e) {
    console.error('failed to start', e);
    process.exit(1);
  });
}
