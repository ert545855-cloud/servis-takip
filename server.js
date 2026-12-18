'use strict';
/*
 * Sayım — kamerayla barkod okutarak stok sayımı, lokasyonlar, arıza ve talep takibi.
 * Ümraniye Şampiyonları altyapısı üzerine: Node.js + Express, veritabanı SQLite (node:sqlite, ek kurulum gerekmez).
 * Aynı sayımda aynı barkod ikinci kez okutulursa yeni satır açılmaz, miktar mevcut satırın üstüne eklenir.
 */
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { DatabaseSync } = require('node:sqlite');
const XLSX = require('xlsx');
let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch { /* isteğe bağlı */ }

const APP_NAME_DEFAULT = 'Yiğit Operasyon · Sayım';
const PORT = process.env.PORT || 3000;
const APP_URL = (process.env.APP_URL || '').replace(/\/+$/, '');
const SESSION_DAYS = 30;
const MAX_FILE = 8 * 1024 * 1024;
const IMG_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf']);

/* ---------------- veritabanı ---------------- */
function pickDataDir() {
  const want = [process.env.DATA_DIR, path.join(os.homedir(), 'sayim-data'), path.join(__dirname, 'data')].filter(Boolean);
  for (const d of want) {
    try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); return d; } catch { /* sonrakini dene */ }
  }
  throw new Error('Yazılabilir veri klasörü bulunamadı');
}
const DATA_DIR = pickDataDir();
const DB_FILE = path.join(DATA_DIR, 'sayim.db');
const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
console.log('Veritabanı:', DB_FILE);

const STMT = new Map();
const prep = sql => { let s = STMT.get(sql); if (!s) { s = db.prepare(sql); STMT.set(sql, s); } return s; };
const clean = p => p.map(v => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));
const all = (sql, ...p) => prep(sql).all(...clean(p));
const one = (sql, ...p) => prep(sql).get(...clean(p)) || null;
const run = (sql, ...p) => prep(sql).run(...clean(p));
function tx(fn) { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch { /* */ } throw e; } }

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL, email TEXT,
  role TEXT NOT NULL DEFAULT 'user', pass TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS locations (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT, kind TEXT NOT NULL DEFAULT 'depo', address TEXT, note TEXT,
  active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, created_by TEXT);
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY, barcode TEXT NOT NULL UNIQUE, code TEXT, name TEXT NOT NULL DEFAULT '', unit TEXT NOT NULL DEFAULT 'Adet',
  category TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS counts (
  id TEXT PRIMARY KEY, no INTEGER NOT NULL, name TEXT NOT NULL, location_id TEXT REFERENCES locations(id), status TEXT NOT NULL DEFAULT 'acik',
  note TEXT, created_by TEXT, created_at INTEGER NOT NULL, closed_at INTEGER, closed_by TEXT, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS count_items (
  id TEXT PRIMARY KEY, count_id TEXT NOT NULL REFERENCES counts(id) ON DELETE CASCADE, barcode TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
  code TEXT, unit TEXT, qty REAL NOT NULL DEFAULT 0, scans INTEGER NOT NULL DEFAULT 0, first_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  last_by TEXT, UNIQUE(count_id, barcode));
CREATE INDEX IF NOT EXISTS ix_items_count ON count_items(count_id, updated_at);
CREATE TABLE IF NOT EXISTS count_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, count_id TEXT NOT NULL REFERENCES counts(id) ON DELETE CASCADE, barcode TEXT NOT NULL,
  delta REAL NOT NULL, kind TEXT NOT NULL DEFAULT 'scan', user_id TEXT, at INTEGER NOT NULL, cid TEXT, undone INTEGER NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX IF NOT EXISTS ux_log_cid ON count_log(count_id, cid) WHERE cid IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_log_count ON count_log(count_id, id);
CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY, no INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, description TEXT, location_id TEXT REFERENCES locations(id),
  barcode TEXT, product_name TEXT, qty REAL, priority TEXT NOT NULL DEFAULT 'normal', status TEXT NOT NULL DEFAULT 'acik',
  created_by TEXT, assigned_to TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER);
CREATE TABLE IF NOT EXISTS ticket_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE, user_id TEXT,
  kind TEXT NOT NULL, text TEXT, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY, ticket_id TEXT REFERENCES tickets(id) ON DELETE CASCADE, mime TEXT NOT NULL, name TEXT, size INTEGER NOT NULL,
  data BLOB NOT NULL, created_at INTEGER NOT NULL, created_by TEXT);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS mail_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, recipients TEXT, subject TEXT, ok INTEGER NOT NULL, info TEXT);
`);

/* şema geçişleri */
function addCol(t, c, def) { if (!db.prepare(`PRAGMA table_info(${t})`).all().some(r => r.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`); }
addCol('users', 'status', "TEXT NOT NULL DEFAULT 'active'");
addCol('users', 'phone', 'TEXT');
addCol('users', 'approved_by', 'TEXT');
addCol('users', 'approved_at', 'INTEGER');
addCol('users', 'note', 'TEXT');
addCol('users', 'location_id', 'TEXT');
addCol('users', 'theme', 'TEXT');
db.exec(`CREATE TABLE IF NOT EXISTS tokens (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS ux_users_email ON users(lower(email)) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_products_code ON products(code);
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY, no INTEGER NOT NULL, cid TEXT UNIQUE, location_id TEXT REFERENCES locations(id), customer TEXT, phone TEXT, note TEXT,
  status TEXT NOT NULL DEFAULT 'tamam', user_id TEXT, at INTEGER NOT NULL, synced_at INTEGER NOT NULL, offline INTEGER NOT NULL DEFAULT 0,
  cancelled_by TEXT, cancelled_at INTEGER);
CREATE INDEX IF NOT EXISTS ix_deliv_at ON deliveries(at);
CREATE TABLE IF NOT EXISTS delivery_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE, barcode TEXT NOT NULL, code TEXT, name TEXT, qty REAL NOT NULL);
CREATE INDEX IF NOT EXISTS ix_ditems ON delivery_items(delivery_id);
CREATE TABLE IF NOT EXISTS stock_moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT, location_id TEXT NOT NULL, barcode TEXT NOT NULL, qty REAL NOT NULL, kind TEXT NOT NULL, ref_id TEXT, user_id TEXT, at INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_moves_loc ON stock_moves(location_id, at);
CREATE TABLE IF NOT EXISTS day_closes (day TEXT PRIMARY KEY, at INTEGER NOT NULL, summary TEXT, mailed INTEGER NOT NULL DEFAULT 0);`);
addCol('delivery_items', 'location_id', 'TEXT');

/* ---------------- yardımcılar ---------------- */
const now = () => Date.now();
const newId = (n = 16) => { const a = 'abcdefghijklmnopqrstuvwxyz0123456789'; return [...crypto.randomBytes(n)].map(b => a[b % 36]).join(''); };
function hashPass(pw) { const salt = crypto.randomBytes(16).toString('hex'); return `scrypt$${salt}$${crypto.scryptSync(String(pw), salt, 64).toString('hex')}`; }
function checkPass(pw, stored) {
  try { const [, salt, h] = String(stored).split('$'); const a = Buffer.from(h, 'hex'); const b = crypto.scryptSync(String(pw), salt, 64); return a.length === b.length && crypto.timingSafeEqual(a, b); } catch { return false; }
}
function parseCookies(req) { const out = {}; (req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }); return out; }
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const validEmail = s => typeof s === 'string' && /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/.test(s);
const validId = s => typeof s === 'string' && /^[a-z0-9]{6,40}$/.test(s);
const normCode = s => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
const num = (v, d = 0) => { if (v === undefined || v === null || v === '') return d; const n = Number(String(v).replace(',', '.')); return Number.isFinite(n) ? n : d; };
const round3 = n => Math.round(n * 1000) / 1000;
const trUpper = s => String(s || '').toLocaleUpperCase('tr-TR');
/* madde kodu: tek harf (K, Ş, E, Z, R, B, M…) ve 5–9 rakam, örn. M0046369 */
const isItemCode = s => /^[A-Za-zÇĞİÖŞÜçğıöşü]{1,3}\d{5,9}$/.test(String(s || ''));
const pub = u => u && ({ id: u.id, username: u.username, name: u.name, email: u.email || '', phone: u.phone || '', role: u.role, active: !!u.active, status: u.status || (u.active ? 'active' : 'disabled'), note: u.note || '', location_id: u.location_id || '', theme: u.theme || '', created_at: u.created_at });
/* yönetici e-postası: bu adresle kayıt olan hesap onay beklemeden yönetici olur */
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || 'basemirhan28@gmail.com').trim().toLowerCase();
function trTime(ms) {
  if (!ms) return '';
  return new Intl.DateTimeFormat('tr-TR', { timeZone: 'Europe/Istanbul', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
}
function fileDay(ms) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul' }).format(new Date(ms || Date.now())); }
const slug = s => String(s || '').toLocaleLowerCase('tr-TR').replace(/[çğıöşü]/g, c => ({ ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u' }[c])).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'sayim';

/* ayarlar */
const SETTING_DEFAULTS = { appName: APP_NAME_DEFAULT, notifyEmails: '', mailOnTicket: '1', mailOnTicketStatus: '1', mailOnCountClose: '1', dailyReport: '1', dailyReportHour: '0', lastDailyReport: '' };
function getSettings() { const s = { ...SETTING_DEFAULTS }; for (const r of all('SELECT key, value FROM settings')) s[r.key] = r.value; return s; }
function setSetting(k, v) { run('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, String(v ?? '')); }
const appName = () => getSettings().appName || APP_NAME_DEFAULT;
const notifyList = () => [...new Set(String(getSettings().notifyEmails || '').split(/[\s,;]+/).map(s => s.trim().toLowerCase()).filter(validEmail))];

/* ---------------- e-posta (SMTP veya Bird) ---------------- */
const SMTP_HOST = process.env.SMTP_HOST || '';
const BIRD_KEY = process.env.BIRD_API_KEY || '';
const MAIL_FROM = process.env.MAIL_FROM || process.env.SMTP_USER || 'onboarding@messagebird.dev';
let smtp = null;
if (SMTP_HOST && nodemailer) {
  const port = Number(process.env.SMTP_PORT || 465);
  smtp = nodemailer.createTransport({ host: SMTP_HOST, port, secure: port === 465, auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' } : undefined });
}
const mailEnabled = () => !!(smtp || BIRD_KEY);
const mailMode = () => (smtp ? 'SMTP (' + SMTP_HOST + ')' : BIRD_KEY ? 'Bird' : '');
async function sendMail({ to, subject, html, text, attachments }) {
  const list = [...new Set((Array.isArray(to) ? to : [to]).map(s => String(s || '').trim().toLowerCase()).filter(validEmail))];
  if (!list.length) return { ok: false, reason: 'no_recipient' };
  if (!mailEnabled()) return { ok: false, reason: 'no_mail' };
  const log = (ok, info) => { try { run('INSERT INTO mail_log(at, recipients, subject, ok, info) VALUES(?,?,?,?,?)', now(), list.join(', '), subject, ok ? 1 : 0, String(info || '').slice(0, 300)); run('DELETE FROM mail_log WHERE id < (SELECT MAX(id) - 300 FROM mail_log)'); } catch { /* */ } };
  try {
    if (smtp) {
      await smtp.sendMail({ from: { name: appName(), address: MAIL_FROM }, to: list.join(', '), subject, html, text,
        attachments: (attachments || []).map(a => ({ filename: a.filename, content: a.content, contentType: a.contentType })) });
    } else {
      const region = (BIRD_KEY.match(/^bk_([a-z]{2}\d+)_/) || [])[1] || 'us1';
      for (const addr of list) {
        const r = await fetch(`https://${region}.platform.bird.com/v1/email/messages`, {
          method: 'POST', headers: { Authorization: `Bearer ${BIRD_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: { email: MAIL_FROM, name: appName() }, to: [addr], subject, html, text, category: 'transactional', track_opens: false, track_clicks: false,
            ...(attachments && attachments.length ? { attachments: attachments.map(a => ({ filename: a.filename, content: Buffer.from(a.content).toString('base64'), content_type: a.contentType })) } : {}) }),
        });
        if (!r.ok) { const b = await r.text().catch(() => ''); throw new Error(`Bird ${r.status} ${b.slice(0, 160)}`); }
      }
    }
    log(true, mailMode()); console.log('E-posta gönderildi:', list.join(', '), '·', subject);
    return { ok: true, to: list };
  } catch (e) { log(false, e.message); console.warn('E-posta gönderilemedi:', e.message); return { ok: false, reason: 'error', error: e.message }; }
}
function mailLayout(title, bodyHtml, cta) {
  return `<!doctype html><html><body style="margin:0;background:#EEF2F1;font-family:Segoe UI,Arial,sans-serif;color:#15201E">
  <div style="max-width:600px;margin:0 auto;padding:24px 16px">
    <div style="background:#0F2E2C;color:#fff;border-radius:14px 14px 0 0;padding:18px 22px;font-weight:800;font-size:18px">▦ ${esc(appName())}</div>
    <div style="background:#fff;border:1px solid #D3DDDB;border-top:0;border-radius:0 0 14px 14px;padding:22px">
      <h1 style="font-size:19px;margin:0 0 12px">${esc(title)}</h1>
      <div style="font-size:15px;line-height:1.55">${bodyHtml}</div>
      ${cta ? `<p style="margin:22px 0 6px"><a href="${esc(cta.url)}" style="background:#0D6B68;color:#fff;text-decoration:none;padding:11px 18px;border-radius:9px;font-weight:700;display:inline-block">${esc(cta.label)}</a></p>` : ''}
    </div>
    <p style="font-size:12px;color:#6b7b78;text-align:center;margin-top:14px">Bu e-posta ${esc(appName())} sistemi tarafından otomatik gönderildi.</p>
  </div></body></html>`;
}
const kv = rows => `<table style="border-collapse:collapse;width:100%;font-size:14px">${rows.filter(r => r[1] !== '' && r[1] != null).map(([k, v]) => `<tr><td style="padding:6px 10px 6px 0;color:#5A6B68;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:6px 0;font-weight:600">${esc(v)}</td></tr>`).join('')}</table>`;
let BASE = APP_URL;
const baseUrl = () => BASE || '';

/* ---------------- canlı olaylar (SSE) ---------------- */
const clients = new Set();
function broadcast(evt) {
  const msg = `data: ${JSON.stringify(evt)}\n\n`;
  for (const c of clients) { if (evt.adminOnly && c.role !== 'admin') continue; try { c.res.write(msg); } catch { clients.delete(c); } }
}
setInterval(() => { const m = `data: {"type":"ping","at":${Date.now()}}\n\n`; for (const c of clients) { try { c.res.write(m); } catch { clients.delete(c); } } }, 15000).unref();

/* ---------------- uygulama ---------------- */
const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=()');
  if (!APP_URL && req.headers.host && !/localhost|127\.0\.0\.1/.test(req.headers.host)) BASE = `https://${req.headers.host}`;
  next();
});
const wrap = fn => (req, res, next) => { try { const r = fn(req, res, next); if (r && r.catch) r.catch(next); } catch (e) { next(e); } };
const json = (limit = '200kb') => express.json({ limit });

const SESS = new Map();
function auth(req, res, next) {
  const tok = parseCookies(req).sid;
  if (!tok) return res.status(401).json({ error: 'Giriş gerekli' });
  const c = SESS.get(tok);
  if (c && now() - c.at < 15000) { req.user = c.user; return next(); }
  const u = one('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ? AND u.active = 1', tok, now());
  if (!u) { SESS.delete(tok); return res.status(401).json({ error: 'Oturum süresi doldu, yeniden giriş yapın' }); }
  if (SESS.size > 3000) SESS.clear();
  SESS.set(tok, { user: u, at: now() });
  req.user = u; next();
}
const isAdmin = (req, res, next) => (req.user.role !== 'admin' ? res.status(403).json({ error: 'Bu işlem için yönetici olmalısınız' }) : next());
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const o = req.headers.origin;
  if (o) { try { if (new URL(o).host !== req.headers.host) return res.status(403).json({ error: 'Geçersiz kaynak' }); } catch { return res.status(403).json({ error: 'Geçersiz kaynak' }); } }
  next();
});
const HITS = new Map();
function limited(key, max, windowMs) {
  const t = now(); const h = (HITS.get(key) || []).filter(x => t - x < windowMs); h.push(t); HITS.set(key, h);
  if (HITS.size > 5000) HITS.clear();
  return h.length > max;
}
function setSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  run('INSERT INTO sessions(token, user_id, expires_at) VALUES(?,?,?)', token, userId, now() + SESSION_DAYS * 864e5);
  run('DELETE FROM sessions WHERE expires_at < ?', now());
  res.setHeader('Set-Cookie', `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${req.secure ? '; Secure' : ''}`);
}

app.get('/healthz', (req, res) => res.send('ok'));

/* ---- hesap: kayıt, giriş, yönetici onayı, şifre sıfırlama ---- */
// yönetici e-postasıyla açılmış hesap her açılışta yönetici ve etkin tutulur
try { const a = one('SELECT * FROM users WHERE lower(email) = ?', ADMIN_EMAIL); if (a && (a.role !== 'admin' || a.status !== 'active')) run("UPDATE users SET role = 'admin', status = 'active', active = 1 WHERE id = ?", a.id); } catch (e) { console.warn(e.message); }
function adminEmails() { return [...new Set([ADMIN_EMAIL, ...all("SELECT email FROM users WHERE role = 'admin' AND status = 'active' AND email IS NOT NULL").map(r => r.email.toLowerCase())].filter(validEmail))]; }
function uniqueUsername(email) {
  const base = (String(email).split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '') || 'kullanici').slice(0, 30).padEnd(3, '0');
  let u = base; let i = 1; while (one('SELECT 1 x FROM users WHERE username = ?', u)) u = `${base}${++i}`;
  return u;
}
const pendingCount = () => one("SELECT COUNT(*) n FROM users WHERE status = 'pending'").n;
app.get('/api/public', (req, res) => res.json({ appName: appName(), mail: mailEnabled() }));
app.post('/api/register', json('10kb'), wrap(async (req, res) => {
  if (limited('reg:' + req.ip, 8, 60 * 60e3)) return res.status(429).json({ error: 'Çok fazla deneme. Bir süre sonra tekrar deneyin.' });
  const name = str(req.body.name, 80); const email = str(req.body.email, 190).toLowerCase(); const phone = str(req.body.phone, 30); const note = str(req.body.note, 300);
  if (name.length < 3) return res.status(400).json({ error: 'Adınızı ve soyadınızı yazın' });
  if (!validEmail(email)) return res.status(400).json({ error: 'Geçerli bir e-posta adresi yazın' });
  if (String(req.body.password || '').length < 6) return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı' });
  const ex = one('SELECT * FROM users WHERE lower(email) = ?', email);
  if (ex) return res.status(409).json({ error: ex.status === 'pending' ? 'Bu e-postayla bir başvuru zaten var; yönetici onayı bekleniyor.' : 'Bu e-postayla kayıtlı bir hesap var. Giriş yapın ya da şifrenizi sıfırlayın.' });
  const isAdminMail = email === ADMIN_EMAIL;
  const id = newId(); const status = isAdminMail ? 'active' : 'pending';
  run('INSERT INTO users(id, username, name, email, phone, note, role, pass, active, status, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    id, uniqueUsername(email), name, email, phone || null, note || null, isAdminMail ? 'admin' : 'user', hashPass(req.body.password), isAdminMail ? 1 : 0, status, now());
  const u = one('SELECT * FROM users WHERE id = ?', id);
  broadcast({ type: 'user', user: pub(u), adminOnly: !isAdminMail });
  if (isAdminMail) {
    if (!getSettings().notifyEmails) setSetting('notifyEmails', email);
    setSession(req, res, id); return res.json({ ok: true, active: true });
  }
  res.json({ ok: true, pending: true });
  // yöneticilere haber ver, başvuru sahibine bilgi geç
  sendMail({ to: adminEmails(), subject: `Yeni hesap başvurusu: ${name}`, text: `${name} (${email}) hesap açmak istiyor. Onaylamak için uygulamada Ayarlar → Kullanıcılar bölümüne gidin.`,
    html: mailLayout('Yeni hesap başvurusu', `<p><b>${esc(name)}</b> ${esc(appName())} için hesap açmak istiyor.</p>${kv([['Ad soyad', name], ['E-posta', email], ['Telefon', phone], ['Not', note], ['Tarih', trTime(now())]])}<p>Onaylarsanız hesap açılır ve kişiye e-posta gider.</p>`, baseUrl() ? { url: `${baseUrl()}/#/ayarlar`, label: 'Başvuruyu incele' } : null) });
  sendMail({ to: email, subject: `${appName()} · başvurunuz alındı`, text: 'Hesap başvurunuz alındı. Yönetici onayladığında e-posta ile bilgilendirileceksiniz.',
    html: mailLayout('Başvurunuz alındı', `<p>Merhaba ${esc(name)},</p><p>Hesap başvurunuz yöneticiye iletildi. Onaylandığında bu adrese e-posta gelecek ve e-postanız ile şifrenizle giriş yapabileceksiniz.</p>`) });
}));
app.post('/api/login', json('10kb'), wrap((req, res) => {
  if (limited('login:' + req.ip, 12, 10 * 60e3)) return res.status(429).json({ error: 'Çok fazla deneme. Birkaç dakika sonra tekrar deneyin.' });
  const id = str(req.body.username || req.body.email, 190);
  const u = one('SELECT * FROM users WHERE username = ? OR (email IS NOT NULL AND lower(email) = ?)', id.toLowerCase(), id.toLowerCase());
  if (!u || !checkPass(req.body.password, u.pass)) return res.status(401).json({ error: 'E-posta veya şifre hatalı' });
  if (u.status === 'pending') return res.status(403).json({ error: 'Hesabınız yönetici onayı bekliyor. Onaylanınca e-posta ile bilgilendirileceksiniz.', pending: true });
  if (u.status === 'rejected') return res.status(403).json({ error: 'Hesap başvurunuz onaylanmadı. Yöneticinize başvurun.' });
  if (!u.active || u.status !== 'active') return res.status(403).json({ error: 'Hesabınız devre dışı. Yöneticinize başvurun.' });
  setSession(req, res, u.id);
  res.json({ ok: true });
}));
app.post('/api/forgot', json('10kb'), wrap(async (req, res) => {
  if (limited('forgot:' + req.ip, 6, 60 * 60e3)) return res.status(429).json({ error: 'Çok fazla deneme. Bir süre sonra tekrar deneyin.' });
  if (!mailEnabled()) return res.status(400).json({ error: 'E-posta gönderimi henüz ayarlanmadı. Şifrenizi yöneticiniz sıfırlayabilir.' });
  const email = str(req.body.email, 190).toLowerCase();
  const u = validEmail(email) && one("SELECT * FROM users WHERE lower(email) = ? AND status = 'active'", email);
  if (u) {
    const token = crypto.randomBytes(24).toString('hex');
    run("DELETE FROM tokens WHERE user_id = ? AND kind = 'reset'", u.id);
    run('INSERT INTO tokens(token, user_id, kind, expires_at) VALUES(?,?,?,?)', token, u.id, 'reset', now() + 60 * 60e3);
    const url = `${baseUrl() || `https://${req.headers.host}`}/#/sifre/${token}`;
    await sendMail({ to: u.email, subject: `${appName()} · şifre sıfırlama`, text: `Şifrenizi sıfırlamak için: ${url} (1 saat geçerli)`,
      html: mailLayout('Şifre sıfırlama', `<p>Merhaba ${esc(u.name)},</p><p>Şifrenizi sıfırlamak için aşağıdaki düğmeye basın. Bağlantı 1 saat geçerlidir. Bu isteği siz yapmadıysanız e-postayı yok sayın.</p>`, { url, label: 'Yeni şifre belirle' }) });
  }
  res.json({ ok: true }); // adres kayıtlı olsun olmasın aynı yanıt
}));
app.post('/api/reset', json('10kb'), wrap((req, res) => {
  const t = one("SELECT * FROM tokens WHERE token = ? AND kind = 'reset' AND expires_at > ?", str(req.body.token, 100), now());
  if (!t) return res.status(400).json({ error: 'Bağlantının süresi dolmuş ya da geçersiz. Yeniden şifre sıfırlama isteyin.' });
  if (String(req.body.password || '').length < 6) return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı' });
  run('UPDATE users SET pass = ? WHERE id = ?', hashPass(req.body.password), t.user_id);
  run("DELETE FROM tokens WHERE user_id = ? AND kind = 'reset'", t.user_id); run('DELETE FROM sessions WHERE user_id = ?', t.user_id); SESS.clear();
  const u = one('SELECT * FROM users WHERE id = ?', t.user_id);
  if (u && u.status === 'active') setSession(req, res, u.id);
  res.json({ ok: true });
}));
app.post('/api/logout', (req, res) => {
  const tok = parseCookies(req).sid; if (tok) { run('DELETE FROM sessions WHERE token = ?', tok); SESS.delete(tok); }
  res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'); res.json({ ok: true });
});
app.post('/api/me/password', json('10kb'), wrap(auth), wrap((req, res) => {
  if (!checkPass(req.body.current, req.user.pass)) return res.status(400).json({ error: 'Mevcut şifre hatalı' });
  if (String(req.body.password || '').length < 6) return res.status(400).json({ error: 'Yeni şifre en az 6 karakter olmalı' });
  run('UPDATE users SET pass = ? WHERE id = ?', hashPass(req.body.password), req.user.id);
  run('DELETE FROM sessions WHERE user_id = ? AND token <> ?', req.user.id, parseCookies(req).sid); SESS.clear();
  res.json({ ok: true });
}));
app.patch('/api/me', json('10kb'), wrap(auth), wrap((req, res) => {
  if (req.body.name === undefined && req.body.theme !== undefined) { run('UPDATE users SET theme = ? WHERE id = ?', str(req.body.theme, 400) || null, req.user.id); SESS.clear(); return res.json({ me: pub(one('SELECT * FROM users WHERE id = ?', req.user.id)) }); }
  const name = str(req.body.name, 80); const email = str(req.body.email, 190).toLowerCase();
  if (!name) return res.status(400).json({ error: 'Ad boş olamaz' });
  if (email && !validEmail(email)) return res.status(400).json({ error: 'E-posta adresi geçersiz' });
  run('UPDATE users SET name = ?, email = ? WHERE id = ?', name, email || null, req.user.id);
  if (req.body.theme !== undefined) run('UPDATE users SET theme = ? WHERE id = ?', str(req.body.theme, 400) || null, req.user.id);
  if (req.body.location_id !== undefined) run('UPDATE users SET location_id = ? WHERE id = ?', req.body.location_id && one('SELECT 1 x FROM locations WHERE id = ?', req.body.location_id) ? req.body.location_id : null, req.user.id);
  SESS.clear();
  const u = one('SELECT * FROM users WHERE id = ?', req.user.id); broadcast({ type: 'user', user: pub(u) });
  res.json({ me: pub(u) });
}));

/* ---- açılış verisi ---- */
function countSummary(where = '', ...p) {
  return all(`SELECT c.*, l.name location_name, u.name created_by_name,
    (SELECT COUNT(*) FROM count_items i WHERE i.count_id = c.id AND i.qty <> 0) lines,
    (SELECT COALESCE(SUM(qty),0) FROM count_items i WHERE i.count_id = c.id) total
    FROM counts c LEFT JOIN locations l ON l.id = c.location_id LEFT JOIN users u ON u.id = c.created_by ${where} ORDER BY c.created_at DESC`, ...p);
}
function locationRows() {
  return all(`SELECT l.*, (SELECT COUNT(*) FROM counts c WHERE c.location_id = l.id) counts,
    (SELECT COUNT(*) FROM counts c WHERE c.location_id = l.id AND c.status = 'acik') open_counts,
    (SELECT MAX(created_at) FROM counts c WHERE c.location_id = l.id) last_count,
    (SELECT COUNT(*) FROM tickets t WHERE t.location_id = l.id AND t.status IN ('acik','islemde','beklemede')) open_tickets
    FROM locations l ORDER BY l.active DESC, l.name COLLATE NOCASE`);
}
app.get('/api/bootstrap', wrap(auth), wrap((req, res) => {
  const s = getSettings();
  res.json({
    me: pub(req.user), appName: s.appName,
    users: (req.user.role === 'admin' ? all('SELECT * FROM users ORDER BY name COLLATE NOCASE') : all("SELECT * FROM users WHERE status = 'active' ORDER BY name COLLATE NOCASE")).map(u => (req.user.role === 'admin' || u.id === req.user.id ? pub(u) : { ...pub(u), email: '', phone: '' })),
    locations: locationRows(),
    productCount: one('SELECT COUNT(*) n FROM products').n, pending: req.user.role === 'admin' ? pendingCount() : 0,
    mail: { enabled: mailEnabled(), mode: mailMode() },
  });
}));
app.get('/api/dashboard', wrap(auth), wrap((req, res) => {
  const day0 = Date.parse(fileDay() + 'T00:00:00+03:00');
  res.json({
    openCounts: countSummary("WHERE c.status = 'acik'"),
    recentCounts: countSummary("WHERE c.status = 'tamamlandi' AND c.closed_at > ?", now() - 14 * 864e5).slice(0, 6),
    scansToday: one('SELECT COUNT(*) n, COALESCE(SUM(delta),0) q FROM count_log WHERE at >= ? AND undone = 0 AND kind = \'scan\'', day0),
    deliveriesToday: one("SELECT COUNT(*) n, COALESCE((SELECT SUM(qty) FROM delivery_items i JOIN deliveries d2 ON d2.id = i.delivery_id WHERE d2.at >= ? AND d2.status = 'tamam'),0) q FROM deliveries WHERE at >= ? AND status = 'tamam'", day0, day0),
    tickets: all("SELECT kind, status, COUNT(*) n FROM tickets GROUP BY kind, status"),
    recentTickets: ticketRows("WHERE t.status IN ('acik','islemde','beklemede')").slice(0, 8),
    productCount: one('SELECT COUNT(*) n FROM products').n,
  });
}));

/* canlı olay akışı */
app.get('/api/events', wrap(auth), (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  res.write(`data: ${JSON.stringify({ type: 'hello', at: now() })}\n\n`);
  const c = { res, user: req.user.id, role: req.user.role }; clients.add(c);
  req.on('close', () => clients.delete(c));
});

/* ---- kullanıcılar (yönetici) ---- */
app.post('/api/users', json('10kb'), wrap(auth), isAdmin, wrap((req, res) => {
  const username = str(req.body.username, 40).toLowerCase(); const name = str(req.body.name, 80); const email = str(req.body.email, 190).toLowerCase();
  const role = req.body.role === 'admin' ? 'admin' : 'user';
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) return res.status(400).json({ error: 'Kullanıcı adı 3–40 karakter olmalı (harf, rakam, . _ -)' });
  if (!name) return res.status(400).json({ error: 'Ad soyad gerekli' });
  if (email && !validEmail(email)) return res.status(400).json({ error: 'E-posta adresi geçersiz' });
  if (String(req.body.password || '').length < 6) return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı' });
  if (one('SELECT 1 x FROM users WHERE username = ?', username)) return res.status(409).json({ error: 'Bu kullanıcı adı kullanılıyor' });
  const id = newId();
  if (email && one('SELECT 1 x FROM users WHERE lower(email) = ?', email)) return res.status(409).json({ error: 'Bu e-posta başka bir hesapta kayıtlı' });
  run("INSERT INTO users(id, username, name, email, role, pass, active, status, created_at) VALUES(?,?,?,?,?,?,1,'active',?)", id, username, name, email || null, role, hashPass(req.body.password), now());
  const u = pub(one('SELECT * FROM users WHERE id = ?', id)); broadcast({ type: 'user', user: u });
  if (email && mailEnabled() && req.body.sendMail) {
    sendMail({ to: email, subject: `${appName()} hesabınız açıldı`, text: `Kullanıcı adınız: ${username}`,
      html: mailLayout('Hesabınız açıldı', `<p>Merhaba ${esc(name)},</p><p>${esc(appName())} sistemine giriş yapabilirsiniz.</p>${kv([['Kullanıcı adı', username]])}<p style="color:#5A6B68;font-size:13px">Şifrenizi yöneticinizden alın; girişten sonra Ayarlar → Hesabım bölümünden değiştirebilirsiniz.</p>`, baseUrl() ? { url: baseUrl(), label: 'Giriş yap' } : null) });
  }
  res.json({ user: u });
}));
app.patch('/api/users/:id', json('10kb'), wrap(auth), isAdmin, wrap((req, res) => {
  const u = one('SELECT * FROM users WHERE id = ?', req.params.id); if (!u) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  const b = req.body; const upd = {};
  if (b.name !== undefined) { upd.name = str(b.name, 80); if (!upd.name) return res.status(400).json({ error: 'Ad boş olamaz' }); }
  if (b.email !== undefined) { const e = str(b.email, 190).toLowerCase(); if (e && !validEmail(e)) return res.status(400).json({ error: 'E-posta adresi geçersiz' }); upd.email = e || null; }
  if (b.role !== undefined) upd.role = b.role === 'admin' ? 'admin' : 'user';
  if (b.location_id !== undefined) upd.location_id = b.location_id && one('SELECT 1 x FROM locations WHERE id = ?', b.location_id) ? b.location_id : null;
  if (b.active !== undefined) { upd.active = b.active ? 1 : 0; upd.status = b.active ? 'active' : 'disabled'; }
  if (b.password) { if (String(b.password).length < 6) return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı' }); upd.pass = hashPass(b.password); }
  if ((u.id === req.user.id || (u.email || '').toLowerCase() === ADMIN_EMAIL) && (upd.role === 'user' || upd.active === 0)) return res.status(400).json({ error: 'Bu hesabın yönetici yetkisi kaldırılamaz' });
  const keys = Object.keys(upd); if (keys.length) run(`UPDATE users SET ${keys.map(k => k + ' = ?').join(', ')} WHERE id = ?`, ...keys.map(k => upd[k]), u.id);
  if (upd.active === 0 || upd.pass) run('DELETE FROM sessions WHERE user_id = ?', u.id);
  SESS.clear();
  const nu = pub(one('SELECT * FROM users WHERE id = ?', u.id)); broadcast({ type: 'user', user: nu }); res.json({ user: nu });
}));

app.post('/api/users/:id/approve', json('10kb'), wrap(auth), isAdmin, wrap((req, res) => {
  const u = one('SELECT * FROM users WHERE id = ?', req.params.id); if (!u) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  const role = req.body.role === 'admin' ? 'admin' : 'user';
  run("UPDATE users SET status = 'active', active = 1, role = ?, approved_by = ?, approved_at = ? WHERE id = ?", role, req.user.id, now(), u.id); SESS.clear();
  const nu = one('SELECT * FROM users WHERE id = ?', u.id); broadcast({ type: 'user', user: pub(nu) }); res.json({ user: pub(nu) });
  if (nu.email) sendMail({ to: nu.email, subject: `${appName()} · hesabınız onaylandı`, text: 'Hesabınız onaylandı. E-postanız ve şifrenizle giriş yapabilirsiniz.',
    html: mailLayout('Hesabınız onaylandı 🎉', `<p>Merhaba ${esc(nu.name)},</p><p>Hesabınız <b>${esc(req.user.name)}</b> tarafından onaylandı. E-posta adresiniz ve kayıt olurken belirlediğiniz şifreyle giriş yapabilirsiniz.</p>${kv([['E-posta', nu.email], ['Yetki', role === 'admin' ? 'Yönetici' : 'Kullanıcı']])}`, baseUrl() ? { url: baseUrl(), label: 'Giriş yap' } : null) });
}));
app.post('/api/users/:id/reject', wrap(auth), isAdmin, wrap((req, res) => {
  const u = one('SELECT * FROM users WHERE id = ?', req.params.id); if (!u) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (u.id === req.user.id || (u.email || '').toLowerCase() === ADMIN_EMAIL) return res.status(400).json({ error: 'Bu hesap reddedilemez' });
  run("UPDATE users SET status = 'rejected', active = 0 WHERE id = ?", u.id); run('DELETE FROM sessions WHERE user_id = ?', u.id); SESS.clear();
  const nu = one('SELECT * FROM users WHERE id = ?', u.id); broadcast({ type: 'user', user: pub(nu), adminOnly: true }); res.json({ user: pub(nu) });
}));
app.delete('/api/users/:id', wrap(auth), isAdmin, wrap((req, res) => {
  const u = one('SELECT * FROM users WHERE id = ?', req.params.id); if (!u) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (u.status === 'active') return res.status(400).json({ error: 'Etkin hesap silinemez; önce devre dışı bırakın.' });
  if (u.id === req.user.id) return res.status(400).json({ error: 'Kendi hesabınızı silemezsiniz' });
  run('DELETE FROM users WHERE id = ?', u.id); broadcast({ type: 'user-removed', id: u.id, adminOnly: true }); res.json({ ok: true });
}));

/* ---- lokasyonlar ---- */
const LOC_KINDS = new Set(['depo', 'magaza', 'raf', 'bolge', 'arac', 'diger']);
app.get('/api/locations', wrap(auth), (req, res) => res.json({ locations: locationRows() }));
app.post('/api/locations', json('20kb'), wrap(auth), wrap((req, res) => {
  const name = str(req.body.name, 100); if (!name) return res.status(400).json({ error: 'Lokasyon adı gerekli' });
  if (one('SELECT 1 x FROM locations WHERE lower(name) = lower(?)', name)) return res.status(409).json({ error: 'Bu adla bir lokasyon zaten var' });
  const id = newId();
  run('INSERT INTO locations(id, name, code, kind, address, note, active, created_at, created_by) VALUES(?,?,?,?,?,?,1,?,?)', id, name, str(req.body.code, 40) || null,
    LOC_KINDS.has(req.body.kind) ? req.body.kind : 'depo', str(req.body.address, 300) || null, str(req.body.note, 1000) || null, now(), req.user.id);
  broadcast({ type: 'locations' }); res.json({ id });
}));
app.patch('/api/locations/:id', json('20kb'), wrap(auth), wrap((req, res) => {
  const l = one('SELECT * FROM locations WHERE id = ?', req.params.id); if (!l) return res.status(404).json({ error: 'Lokasyon bulunamadı' });
  const b = req.body; const upd = {};
  if (b.name !== undefined) { upd.name = str(b.name, 100); if (!upd.name) return res.status(400).json({ error: 'Lokasyon adı gerekli' }); if (one('SELECT 1 x FROM locations WHERE lower(name) = lower(?) AND id <> ?', upd.name, l.id)) return res.status(409).json({ error: 'Bu adla bir lokasyon zaten var' }); }
  if (b.code !== undefined) upd.code = str(b.code, 40) || null;
  if (b.kind !== undefined) upd.kind = LOC_KINDS.has(b.kind) ? b.kind : 'depo';
  if (b.address !== undefined) upd.address = str(b.address, 300) || null;
  if (b.note !== undefined) upd.note = str(b.note, 1000) || null;
  if (b.active !== undefined) upd.active = b.active ? 1 : 0;
  const keys = Object.keys(upd); if (keys.length) run(`UPDATE locations SET ${keys.map(k => k + ' = ?').join(', ')} WHERE id = ?`, ...keys.map(k => upd[k]), l.id);
  broadcast({ type: 'locations' }); res.json({ ok: true });
}));
app.delete('/api/locations/:id', wrap(auth), isAdmin, wrap((req, res) => {
  const used = one('SELECT (SELECT COUNT(*) FROM counts WHERE location_id = ?) + (SELECT COUNT(*) FROM tickets WHERE location_id = ?) n', req.params.id, req.params.id).n;
  if (used) return res.status(409).json({ error: 'Bu lokasyonda sayım veya kayıt var; silmek yerine pasife alın.' });
  run('DELETE FROM locations WHERE id = ?', req.params.id); broadcast({ type: 'locations' }); res.json({ ok: true });
}));

/* ---- ürün kataloğu ---- */
const prodOut = p => p && ({ id: p.id, barcode: p.barcode, code: p.code || '', name: p.name || '', unit: p.unit || 'Adet', category: p.category || '', updated_at: p.updated_at });
app.get('/api/products', wrap(auth), wrap((req, res) => {
  const q = str(req.query.q, 100); const lim = Math.min(200, Math.max(1, num(req.query.limit, 100))); const off = Math.max(0, num(req.query.offset, 0));
  const like = `%${q}%`;
  const rows = q ? all('SELECT * FROM products WHERE barcode LIKE ? OR name LIKE ? OR code LIKE ? ORDER BY name COLLATE NOCASE LIMIT ? OFFSET ?', like, like, like, lim, off)
    : all('SELECT * FROM products ORDER BY updated_at DESC LIMIT ? OFFSET ?', lim, off);
  const total = q ? one('SELECT COUNT(*) n FROM products WHERE barcode LIKE ? OR name LIKE ? OR code LIKE ?', like, like, like).n : one('SELECT COUNT(*) n FROM products').n;
  res.json({ products: rows.map(prodOut), total });
}));
app.get('/api/products/barcode/:code', wrap(auth), (req, res) => { const c = normCode(req.params.code); res.json({ product: prodOut(one('SELECT * FROM products WHERE barcode = ?', c) || (isItemCode(c) ? one('SELECT * FROM products WHERE upper(code) = ? ORDER BY updated_at DESC', trUpper(c)) : null)) }); });
/* sayım ekranı için katalog özeti: [barkod, madde kodu, ad] */
app.get('/api/products/all', wrap(auth), (req, res) => res.json({ rows: all('SELECT barcode, code, name FROM products').map(p => [p.barcode, p.code || '', p.name || '']), at: now() }));
function upsertProduct({ barcode, name, code, unit, category }, overwrite = true) {
  barcode = normCode(barcode); if (!barcode) return null;
  const ex = one('SELECT * FROM products WHERE barcode = ?', barcode); const t = now();
  if (ex) {
    const n = { name: str(name, 200), code: trUpper(str(code, 60)), unit: str(unit, 20), category: str(category, 80) };
    const pick = (k) => (n[k] && (overwrite || !ex[k]) ? n[k] : ex[k]);
    run('UPDATE products SET name = ?, code = ?, unit = ?, category = ?, updated_at = ? WHERE id = ?', pick('name') || '', pick('code') || null, pick('unit') || 'Adet', pick('category') || null, t, ex.id);
    return one('SELECT * FROM products WHERE id = ?', ex.id);
  }
  const id = newId();
  run('INSERT INTO products(id, barcode, code, name, unit, category, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)', id, barcode, trUpper(str(code, 60)) || null, str(name, 200), str(unit, 20) || 'Adet', str(category, 80) || null, t, t);
  return one('SELECT * FROM products WHERE id = ?', id);
}
app.post('/api/products', json('20kb'), wrap(auth), wrap((req, res) => {
  if (!normCode(req.body.barcode)) return res.status(400).json({ error: 'Barkod gerekli' });
  const p = upsertProduct(req.body, true);
  // açık sayımlarda adı boş kalan satırları da güncelle
  if (p.name) { const r = run("UPDATE count_items SET name = ?, code = COALESCE(code, ?), unit = ? WHERE barcode = ? AND (name = '' OR name IS NULL) AND count_id IN (SELECT id FROM counts WHERE status = 'acik')", p.name, p.code, p.unit, p.barcode); if (r.changes) broadcast({ type: 'product', product: prodOut(p) }); }
  res.json({ product: prodOut(p) });
}));
app.delete('/api/products/:id', wrap(auth), isAdmin, wrap((req, res) => { run('DELETE FROM products WHERE id = ?', req.params.id); res.json({ ok: true }); }));
/* Excel'den ürün içe aktarma: sütun adları esnek okunur */
const HEAD = {
  barcode: /^(barkod|barcode|ean|gtin|barkod ?no|barkod numarası)$/,
  name: /^(ürün|ürün adı|urun|urun adi|ad|adı|name|ürün ismi|malzeme|malzeme adı|açıklama|stok adı)$/,
  code: /^(kod|ürün kodu|urun kodu|stok kodu|code|sku|madde kodu|malzeme kodu)$/,
  unit: /^(birim|unit|ölçü birimi)$/,
  category: /^(kategori|category|grup|ürün grubu)$/,
};
app.post('/api/products/import', wrap(auth), express.raw({ type: () => true, limit: '15mb' }), wrap((req, res) => {
  let rows;
  try { const wb = XLSX.read(req.body, { type: 'buffer' }); rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' }); }
  catch { return res.status(400).json({ error: 'Dosya okunamadı. Excel (.xlsx, .xls) veya CSV yükleyin.' }); }
  let hi = rows.findIndex(r => r.some(c => HEAD.barcode.test(String(c).trim().toLocaleLowerCase('tr-TR'))));
  if (hi < 0) return res.status(400).json({ error: 'Başlık satırında "Barkod" sütunu bulunamadı.' });
  const map = {}; rows[hi].forEach((c, i) => { const h = String(c).trim().toLocaleLowerCase('tr-TR'); for (const k in HEAD) if (map[k] === undefined && HEAD[k].test(h)) map[k] = i; });
  let added = 0, updated = 0, skipped = 0;
  tx(() => {
    for (const r of rows.slice(hi + 1)) {
      const bc = normCode(r[map.barcode]); if (!bc) { skipped++; continue; }
      const ex = one('SELECT 1 x FROM products WHERE barcode = ?', bc);
      upsertProduct({ barcode: bc, name: r[map.name], code: r[map.code], unit: r[map.unit], category: r[map.category] }, true);
      ex ? updated++ : added++;
    }
  });
  broadcast({ type: 'products' });
  res.json({ added, updated, skipped });
}));

/* ---- sayımlar ---- */
const itemOut = i => ({ id: i.id, barcode: i.barcode, name: i.name || '', code: i.code || '', unit: i.unit || 'Adet', qty: round3(i.qty), scans: i.scans, first_at: i.first_at, updated_at: i.updated_at, last_by: i.last_by });
function countOut(id) { return countSummary('WHERE c.id = ?', id)[0] || null; }
function touchCount(id) { run('UPDATE counts SET updated_at = ? WHERE id = ?', now(), id); }
app.get('/api/counts', wrap(auth), wrap((req, res) => {
  const st = req.query.status; const loc = req.query.location;
  const w = []; const p = [];
  if (st === 'acik' || st === 'tamamlandi') { w.push('c.status = ?'); p.push(st); }
  if (loc && validId(loc)) { w.push('c.location_id = ?'); p.push(loc); }
  res.json({ counts: countSummary(w.length ? 'WHERE ' + w.join(' AND ') : '', ...p) });
}));
app.post('/api/counts', json('20kb'), wrap(auth), wrap((req, res) => {
  const loc = req.body.location_id ? one('SELECT * FROM locations WHERE id = ?', req.body.location_id) : null;
  if (!loc) return res.status(400).json({ error: 'Lokasyon seçin' });
  const no = one('SELECT COALESCE(MAX(no), 0) + 1 n FROM counts').n;
  const name = str(req.body.name, 120) || `${loc.name} sayımı · ${new Intl.DateTimeFormat('tr-TR', { timeZone: 'Europe/Istanbul', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date())}`;
  const id = newId(); const t = now();
  run('INSERT INTO counts(id, no, name, location_id, status, note, created_by, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)', id, no, name, loc.id, 'acik', str(req.body.note, 1000) || null, req.user.id, t, t);
  const c = countOut(id); broadcast({ type: 'count', count: c }); res.json({ count: c });
}));
app.get('/api/counts/:id', wrap(auth), wrap((req, res) => {
  const c = countOut(req.params.id); if (!c) return res.status(404).json({ error: 'Sayım bulunamadı' });
  res.json({ count: c, items: all('SELECT * FROM count_items WHERE count_id = ? ORDER BY updated_at DESC', c.id).map(itemOut), at: now() });
}));
/* değişenleri getir (canlı akış çalışmazsa yedek yoklama) */
app.get('/api/counts/:id/changes', wrap(auth), wrap((req, res) => {
  const since = num(req.query.since, 0); const c = countOut(req.params.id); if (!c) return res.status(404).json({ error: 'Sayım bulunamadı' });
  const t = now();
  res.json({ count: c, items: all('SELECT * FROM count_items WHERE count_id = ? AND updated_at >= ?', c.id, since - 2000).map(itemOut), ids: all('SELECT id FROM count_items WHERE count_id = ?', c.id).map(r => r.id), at: t });
}));
function openCountOr(res, id) {
  const c = one('SELECT * FROM counts WHERE id = ?', id);
  if (!c) { res.status(404).json({ error: 'Sayım bulunamadı' }); return null; }
  if (c.status !== 'acik') { res.status(409).json({ error: 'Bu sayım kapatılmış. Değişiklik için önce yeniden açılmalı.' }); return null; }
  return c;
}
/* okutma: aynı barkod varsa miktar üstüne eklenir */
function applyScan(c, user, { barcode, qty, cid, name, code }) {
  barcode = normCode(barcode); if (!barcode) throw Object.assign(new Error('Barkod boş'), { status: 400 });
  if (isItemCode(barcode) && !one('SELECT 1 x FROM products WHERE barcode = ?', barcode)) { const byCode = one('SELECT barcode FROM products WHERE upper(code) = ? ORDER BY updated_at DESC', trUpper(barcode)); if (byCode) barcode = byCode.barcode; }
  const d = round3(num(qty, 1)); if (!d || Math.abs(d) > 1e6) throw Object.assign(new Error('Miktar geçersiz'), { status: 400 });
  cid = cid ? str(cid, 60) : null;
  return tx(() => {
    if (cid) { const dup = one('SELECT 1 x FROM count_log WHERE count_id = ? AND cid = ?', c.id, cid); if (dup) return { dup: true, item: itemOut(one('SELECT * FROM count_items WHERE count_id = ? AND barcode = ?', c.id, barcode) || { qty: 0 }) }; }
    let p = one('SELECT * FROM products WHERE barcode = ?', barcode);
    if ((name || code) && (!p || !p.name || !p.code)) p = upsertProduct({ barcode, name, code: code ? trUpper(code) : '' }, false);
    const t = now();
    run(`INSERT INTO count_items(id, count_id, barcode, name, code, unit, qty, scans, first_at, updated_at, last_by) VALUES(?,?,?,?,?,?,?,1,?,?,?)
         ON CONFLICT(count_id, barcode) DO UPDATE SET qty = qty + excluded.qty, scans = scans + 1, updated_at = excluded.updated_at, last_by = excluded.last_by,
         name = CASE WHEN count_items.name = '' THEN excluded.name ELSE count_items.name END, code = COALESCE(count_items.code, excluded.code)`,
      newId(), c.id, barcode, (p && p.name) || '', (p && p.code) || null, (p && p.unit) || 'Adet', d, t, t, user.name);
    run('INSERT INTO count_log(count_id, barcode, delta, kind, user_id, at, cid) VALUES(?,?,?,?,?,?,?)', c.id, barcode, d, 'scan', user.id, t, cid);
    touchCount(c.id);
    const it = one('SELECT * FROM count_items WHERE count_id = ? AND barcode = ?', c.id, barcode);
    return { item: itemOut(it), known: !!(p && p.name), product: prodOut(p) };
  });
}
app.post('/api/counts/:id/scan', json('20kb'), wrap(auth), wrap((req, res) => {
  const c = openCountOr(res, req.params.id); if (!c) return;
  try {
    const r = applyScan(c, req.user, req.body);
    if (!r.dup) broadcast({ type: 'count-item', countId: c.id, item: r.item, by: req.user.id });
    res.json(r);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
/* çevrimdışı biriken okutmaları toplu gönder */
app.post('/api/counts/:id/scan-batch', json('500kb'), wrap(auth), wrap((req, res) => {
  const c = openCountOr(res, req.params.id); if (!c) return;
  const list = Array.isArray(req.body.scans) ? req.body.scans.slice(0, 2000) : [];
  const out = [];
  for (const s of list) { try { const r = applyScan(c, req.user, s); out.push({ cid: s.cid, ok: true, item: r.item }); if (!r.dup) broadcast({ type: 'count-item', countId: c.id, item: r.item, by: req.user.id }); } catch (e) { out.push({ cid: s.cid, ok: false, error: e.message }); } }
  res.json({ results: out });
}));
/* satır miktarını elle değiştir */
app.patch('/api/counts/:id/items/:itemId', json('10kb'), wrap(auth), wrap((req, res) => {
  const c = openCountOr(res, req.params.id); if (!c) return;
  const it = one('SELECT * FROM count_items WHERE id = ? AND count_id = ?', req.params.itemId, c.id); if (!it) return res.status(404).json({ error: 'Satır bulunamadı' });
  const t = now();
  tx(() => {
    if (req.body.qty !== undefined) {
      const q = round3(num(req.body.qty, NaN)); if (!Number.isFinite(q) || q < 0 || q > 1e7) throw Object.assign(new Error('Miktar geçersiz'), { status: 400 });
      if (q !== it.qty) { run('INSERT INTO count_log(count_id, barcode, delta, kind, user_id, at) VALUES(?,?,?,?,?,?)', c.id, it.barcode, round3(q - it.qty), 'edit', req.user.id, t); run('UPDATE count_items SET qty = ?, updated_at = ?, last_by = ? WHERE id = ?', q, t, req.user.name, it.id); }
    }
    if (req.body.name !== undefined) { const n = str(req.body.name, 200); run('UPDATE count_items SET name = ?, updated_at = ? WHERE id = ?', n, t, it.id); if (n) upsertProduct({ barcode: it.barcode, name: n }, true); }
    touchCount(c.id);
  });
  const ni = itemOut(one('SELECT * FROM count_items WHERE id = ?', it.id));
  broadcast({ type: 'count-item', countId: c.id, item: ni, by: req.user.id }); res.json({ item: ni });
}));
app.delete('/api/counts/:id/items/:itemId', wrap(auth), wrap((req, res) => {
  const c = openCountOr(res, req.params.id); if (!c) return;
  const it = one('SELECT * FROM count_items WHERE id = ? AND count_id = ?', req.params.itemId, c.id); if (!it) return res.status(404).json({ error: 'Satır bulunamadı' });
  tx(() => { run('INSERT INTO count_log(count_id, barcode, delta, kind, user_id, at) VALUES(?,?,?,?,?,?)', c.id, it.barcode, -it.qty, 'delete', req.user.id, now()); run('DELETE FROM count_items WHERE id = ?', it.id); touchCount(c.id); });
  broadcast({ type: 'count-item-removed', countId: c.id, itemId: it.id }); res.json({ ok: true });
}));
/* son okutmamı geri al */
app.post('/api/counts/:id/undo', wrap(auth), wrap((req, res) => {
  const c = openCountOr(res, req.params.id); if (!c) return;
  const l = one("SELECT * FROM count_log WHERE count_id = ? AND user_id = ? AND kind = 'scan' AND undone = 0 ORDER BY id DESC LIMIT 1", c.id, req.user.id);
  if (!l) return res.status(404).json({ error: 'Geri alınacak okutma yok' });
  let out;
  tx(() => {
    run('UPDATE count_log SET undone = 1 WHERE id = ?', l.id);
    const it = one('SELECT * FROM count_items WHERE count_id = ? AND barcode = ?', c.id, l.barcode);
    if (it) {
      const q = round3(it.qty - l.delta);
      if (q <= 0 && it.scans <= 1) { run('DELETE FROM count_items WHERE id = ?', it.id); out = { removed: it.id }; }
      else { run('UPDATE count_items SET qty = ?, scans = MAX(scans - 1, 0), updated_at = ? WHERE id = ?', Math.max(q, 0), now(), it.id); out = { item: itemOut(one('SELECT * FROM count_items WHERE id = ?', it.id)) }; }
    }
    touchCount(c.id);
  });
  if (out && out.removed) broadcast({ type: 'count-item-removed', countId: c.id, itemId: out.removed });
  else if (out && out.item) broadcast({ type: 'count-item', countId: c.id, item: out.item, by: req.user.id });
  res.json({ ok: true, barcode: l.barcode, delta: l.delta, ...out });
}));
app.patch('/api/counts/:id', json('20kb'), wrap(auth), wrap((req, res) => {
  const c = one('SELECT * FROM counts WHERE id = ?', req.params.id); if (!c) return res.status(404).json({ error: 'Sayım bulunamadı' });
  const upd = {};
  if (req.body.name !== undefined) { upd.name = str(req.body.name, 120); if (!upd.name) return res.status(400).json({ error: 'Ad boş olamaz' }); }
  if (req.body.note !== undefined) upd.note = str(req.body.note, 1000) || null;
  const keys = Object.keys(upd); if (keys.length) run(`UPDATE counts SET ${keys.map(k => k + ' = ?').join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map(k => upd[k]), now(), c.id);
  const co = countOut(c.id); broadcast({ type: 'count', count: co }); res.json({ count: co });
}));
app.post('/api/counts/:id/close', json('10kb'), wrap(auth), wrap(async (req, res) => {
  const c = openCountOr(res, req.params.id); if (!c) return;
  if (c.created_by !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: 'Sayımı yalnızca başlatan kişi veya yönetici kapatabilir' });
  run("UPDATE counts SET status = 'tamamlandi', closed_at = ?, closed_by = ?, updated_at = ? WHERE id = ?", now(), req.user.id, now(), c.id);
  const co = countOut(c.id); broadcast({ type: 'count', count: co });
  let mail = null;
  if (getSettings().mailOnCountClose === '1' && notifyList().length) mail = await mailCount(c.id, notifyList(), req.user);
  res.json({ count: co, mail });
}));
app.post('/api/counts/:id/reopen', wrap(auth), isAdmin, wrap((req, res) => {
  const c = one('SELECT * FROM counts WHERE id = ?', req.params.id); if (!c) return res.status(404).json({ error: 'Sayım bulunamadı' });
  run("UPDATE counts SET status = 'acik', closed_at = NULL, closed_by = NULL, updated_at = ? WHERE id = ?", now(), c.id);
  const co = countOut(c.id); broadcast({ type: 'count', count: co }); res.json({ count: co });
}));
app.delete('/api/counts/:id', wrap(auth), isAdmin, wrap((req, res) => {
  run('DELETE FROM counts WHERE id = ?', req.params.id); broadcast({ type: 'count-removed', countId: req.params.id }); res.json({ ok: true });
}));

/* ---- Excel ---- */
function sheet(aoa, widths) { const ws = XLSX.utils.aoa_to_sheet(aoa); if (widths) ws['!cols'] = widths.map(w => ({ wch: w })); return ws; }
function countWorkbook(id) {
  const c = countOut(id); if (!c) return null;
  const items = all('SELECT * FROM count_items WHERE count_id = ? AND qty <> 0 ORDER BY name COLLATE NOCASE, barcode', id);
  const userName = uid => (one('SELECT name FROM users WHERE id = ?', uid) || {}).name || '';
  const wb = XLSX.utils.book_new();
  const head = [
    [appName() + ' · Sayım Raporu'], [],
    ['Sayım No', c.no], ['Sayım', c.name], ['Lokasyon', c.location_name || ''], ['Durum', c.status === 'acik' ? 'Devam ediyor' : 'Tamamlandı'],
    ['Başlatan', c.created_by_name || ''], ['Başlangıç', trTime(c.created_at)], ['Bitiş', c.closed_at ? trTime(c.closed_at) : ''], ['Kapatan', c.closed_by ? userName(c.closed_by) : ''],
    ['Ürün çeşidi', items.length], ['Toplam miktar', round3(items.reduce((a, i) => a + i.qty, 0))], ...(c.note ? [['Not', c.note]] : []), [],
    ['Sıra', 'Barkod', 'Ürün Kodu', 'Ürün Adı', 'Birim', 'Miktar', 'Okutma Sayısı', 'Son Okutan', 'Son Okutma'],
  ];
  items.forEach((i, n) => head.push([n + 1, i.barcode, i.code || '', i.name || '(Tanımsız ürün)', i.unit || 'Adet', round3(i.qty), i.scans, i.last_by || '', trTime(i.updated_at)]));
  XLSX.utils.book_append_sheet(wb, sheet(head, [8, 18, 14, 42, 8, 10, 13, 18, 18]), 'Sayım');
  const logs = all(`SELECT l.*, u.name uname, COALESCE(i.name, p.name, '') pname FROM count_log l LEFT JOIN users u ON u.id = l.user_id
    LEFT JOIN count_items i ON i.count_id = l.count_id AND i.barcode = l.barcode LEFT JOIN products p ON p.barcode = l.barcode WHERE l.count_id = ? ORDER BY l.id`, id);
  const KIND = { scan: 'Okutma', edit: 'Elle düzeltme', delete: 'Satır silme' };
  XLSX.utils.book_append_sheet(wb, sheet([['Zaman', 'Barkod', 'Ürün', 'Miktar', 'İşlem', 'Kullanıcı'], ...logs.map(l => [trTime(l.at), l.barcode, l.pname, round3(l.delta), (KIND[l.kind] || l.kind) + (l.undone ? ' (geri alındı)' : ''), l.uname || ''])], [18, 18, 40, 10, 22, 18]), 'Hareketler');
  return { c, items, buf: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), filename: `sayim-${c.no}-${slug(c.location_name || c.name)}-${fileDay(c.closed_at || c.created_at)}.xlsx` };
}
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
function sendXlsx(res, buf, filename) {
  res.setHeader('Content-Type', XLSX_MIME);
  res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/[^\w.-]/g, '_')}"`);
  res.setHeader('Cache-Control', 'no-store'); res.end(buf);
}
app.get('/api/counts/:id/excel', wrap(auth), wrap((req, res) => { const w = countWorkbook(req.params.id); if (!w) return res.status(404).json({ error: 'Sayım bulunamadı' }); sendXlsx(res, w.buf, w.filename); }));
async function mailCount(id, to, user) {
  const w = countWorkbook(id); if (!w) return { ok: false };
  const c = w.c; const total = round3(w.items.reduce((a, i) => a + i.qty, 0));
  const top = w.items.slice().sort((a, b) => b.qty - a.qty).slice(0, 10);
  const html = mailLayout(`Sayım ${c.status === 'acik' ? 'raporu' : 'tamamlandı'}: ${c.name}`,
    kv([['Sayım No', '#' + c.no], ['Lokasyon', c.location_name || ''], ['Durum', c.status === 'acik' ? 'Devam ediyor' : 'Tamamlandı'], ['Başlangıç', trTime(c.created_at)], ['Bitiş', c.closed_at ? trTime(c.closed_at) : ''], ['Ürün çeşidi', w.items.length], ['Toplam miktar', total], ['Gönderen', user ? user.name : '']])
    + (top.length ? `<p style="margin:18px 0 6px;font-weight:700">En çok sayılan ürünler</p><table style="border-collapse:collapse;width:100%;font-size:13px">${top.map(i => `<tr><td style="padding:5px 0;border-bottom:1px solid #E3EAE8">${esc(i.name || '(Tanımsız)')}<br><span style="color:#8A9997;font-family:monospace">${esc(i.barcode)}</span></td><td style="padding:5px 0;border-bottom:1px solid #E3EAE8;text-align:right;font-weight:700">${round3(i.qty)}</td></tr>`).join('')}</table>` : '')
    + '<p style="color:#5A6B68;font-size:13px;margin-top:16px">Tüm satırlar ve okutma hareketleri ekteki Excel dosyasındadır.</p>',
    baseUrl() ? { url: `${baseUrl()}/#/sayim/${c.id}`, label: 'Sayımı aç' } : null);
  return sendMail({ to, subject: `Sayım #${c.no} · ${c.location_name || ''} · ${w.items.length} çeşit / ${total} adet`, html, text: `${c.name}: ${w.items.length} çeşit, toplam ${total}. Excel ektedir.`, attachments: [{ filename: w.filename, content: w.buf, contentType: XLSX_MIME }] });
}
app.post('/api/counts/:id/mail', json('10kb'), wrap(auth), wrap(async (req, res) => {
  if (!mailEnabled()) return res.status(400).json({ error: 'E-posta gönderimi ayarlanmamış (sunucuda SMTP veya Bird ayarı yok).' });
  const extra = String(req.body.to || '').split(/[\s,;]+/).map(s => s.trim()).filter(validEmail);
  const to = extra.length ? extra : notifyList();
  if (!to.length) return res.status(400).json({ error: 'Alıcı yok. Adres yazın ya da Ayarlar’dan bildirim adreslerini girin.' });
  const r = await mailCount(req.params.id, to, req.user);
  if (!r.ok) return res.status(502).json({ error: 'E-posta gönderilemedi: ' + (r.error || r.reason) });
  res.json({ ok: true, to: r.to });
}));
app.get('/api/excel/counts', wrap(auth), wrap((req, res) => {
  const counts = countSummary(); const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet([['No', 'Sayım', 'Lokasyon', 'Durum', 'Başlatan', 'Başlangıç', 'Bitiş', 'Ürün Çeşidi', 'Toplam Miktar'],
    ...counts.map(c => [c.no, c.name, c.location_name || '', c.status === 'acik' ? 'Devam ediyor' : 'Tamamlandı', c.created_by_name || '', trTime(c.created_at), trTime(c.closed_at), c.lines, round3(c.total)])], [6, 36, 22, 14, 18, 18, 18, 12, 14]), 'Sayımlar');
  const rows = all(`SELECT c.no, c.name cname, l.name lname, i.* FROM count_items i JOIN counts c ON c.id = i.count_id LEFT JOIN locations l ON l.id = c.location_id WHERE i.qty <> 0 ORDER BY c.no DESC, i.name COLLATE NOCASE`);
  XLSX.utils.book_append_sheet(wb, sheet([['Sayım No', 'Sayım', 'Lokasyon', 'Barkod', 'Ürün Kodu', 'Ürün Adı', 'Birim', 'Miktar', 'Son Okutma'], ...rows.map(r => [r.no, r.cname, r.lname || '', r.barcode, r.code || '', r.name || '', r.unit || '', round3(r.qty), trTime(r.updated_at)])], [9, 30, 20, 18, 14, 40, 8, 10, 18]), 'Tüm Satırlar');
  // lokasyon bazında son tamamlanan sayımların toplamı
  const last = all(`SELECT l.name lname, i.barcode, MAX(i.name) name, MAX(i.code) code, SUM(i.qty) qty FROM count_items i JOIN counts c ON c.id = i.count_id JOIN locations l ON l.id = c.location_id
    WHERE c.id IN (SELECT id FROM counts c2 WHERE c2.status = 'tamamlandi' AND c2.closed_at = (SELECT MAX(closed_at) FROM counts c3 WHERE c3.location_id = c2.location_id AND c3.status = 'tamamlandi'))
    GROUP BY l.name, i.barcode HAVING SUM(i.qty) <> 0 ORDER BY l.name, name`);
  XLSX.utils.book_append_sheet(wb, sheet([['Lokasyon', 'Barkod', 'Ürün Kodu', 'Ürün Adı', 'Son Sayılan Miktar'], ...last.map(r => [r.lname, r.barcode, r.code || '', r.name || '', round3(r.qty)])], [22, 18, 14, 40, 16]), 'Lokasyon Stok');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `sayimlar-${fileDay()}.xlsx`);
}));
app.get('/api/excel/products', wrap(auth), wrap((req, res) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet([['Barkod', 'Ürün Kodu', 'Ürün Adı', 'Birim', 'Kategori'], ...all('SELECT * FROM products ORDER BY name COLLATE NOCASE').map(p => [p.barcode, p.code || '', p.name || '', p.unit || '', p.category || ''])], [18, 14, 44, 8, 18]), 'Ürünler');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `urunler-${fileDay()}.xlsx`);
}));
app.get('/api/excel/products-template', wrap(auth), (req, res) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet([['Barkod', 'Ürün Kodu', 'Ürün Adı', 'Birim', 'Kategori'], ['8690000000001', 'STK-001', 'Örnek ürün', 'Adet', 'Genel']], [18, 14, 44, 8, 18]), 'Ürünler');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), 'urun-sablonu.xlsx');
});

/* ---- arıza ve talep ---- */
const T_KIND = { ariza: 'Arıza', talep: 'Talep' };
const T_STATUS = { acik: 'Açık', islemde: 'İşlemde', beklemede: 'Beklemede', tamamlandi: 'Tamamlandı', iptal: 'İptal' };
const T_PRIO = { dusuk: 'Düşük', normal: 'Normal', yuksek: 'Yüksek', acil: 'Acil' };
function ticketRows(where = '', ...p) {
  return all(`SELECT t.*, l.name location_name, cu.name created_by_name, au.name assigned_name,
    (SELECT COUNT(*) FROM files f WHERE f.ticket_id = t.id) files, (SELECT COUNT(*) FROM ticket_events e WHERE e.ticket_id = t.id AND e.kind = 'comment') comments
    FROM tickets t LEFT JOIN locations l ON l.id = t.location_id LEFT JOIN users cu ON cu.id = t.created_by LEFT JOIN users au ON au.id = t.assigned_to ${where}
    ORDER BY CASE t.status WHEN 'acik' THEN 0 WHEN 'islemde' THEN 1 WHEN 'beklemede' THEN 2 ELSE 3 END, CASE t.priority WHEN 'acil' THEN 0 WHEN 'yuksek' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, t.created_at DESC`, ...p);
}
const ticketOut = id => ticketRows('WHERE t.id = ?', id)[0] || null;
const tLabel = t => `${T_KIND[t.kind]} #${t.no}`;
function ticketMailRows(t) {
  return kv([['Kayıt', tLabel(t)], ['Başlık', t.title], ['Durum', T_STATUS[t.status]], ['Öncelik', T_PRIO[t.priority]], ['Lokasyon', t.location_name || ''],
    ['Ürün', [t.product_name, t.barcode].filter(Boolean).join(' · ')], ['Miktar', t.qty ?? ''], ['Açan', t.created_by_name || ''], ['Sorumlu', t.assigned_name || ''], ['Tarih', trTime(t.created_at)]])
    + (t.description ? `<p style="margin:14px 0 0;padding:12px;background:#F5F8F7;border-radius:8px;white-space:pre-wrap">${esc(t.description)}</p>` : '');
}
const ticketCta = t => (baseUrl() ? { url: `${baseUrl()}/#/kayit/${t.id}`, label: 'Kaydı aç' } : null);
function userEmail(id) { const u = id && one('SELECT email, active FROM users WHERE id = ?', id); return u && u.active && u.email ? u.email : null; }
app.get('/api/tickets', wrap(auth), wrap((req, res) => {
  const w = []; const p = [];
  if (T_KIND[req.query.kind]) { w.push('t.kind = ?'); p.push(req.query.kind); }
  if (req.query.status === 'aktif') w.push("t.status IN ('acik','islemde','beklemede')");
  else if (req.query.status === 'kapali') w.push("t.status IN ('tamamlandi','iptal')");
  if (req.query.location && validId(req.query.location)) { w.push('t.location_id = ?'); p.push(req.query.location); }
  if (req.query.mine === '1') { w.push('(t.created_by = ? OR t.assigned_to = ?)'); p.push(req.user.id, req.user.id); }
  res.json({ tickets: ticketRows(w.length ? 'WHERE ' + w.join(' AND ') : '', ...p) });
}));
app.post('/api/tickets', json('50kb'), wrap(auth), wrap(async (req, res) => {
  const b = req.body; const kind = T_KIND[b.kind] ? b.kind : null; if (!kind) return res.status(400).json({ error: 'Kayıt türü seçin (arıza / talep)' });
  const title = str(b.title, 160); if (!title) return res.status(400).json({ error: 'Başlık gerekli' });
  const loc = b.location_id ? one('SELECT id FROM locations WHERE id = ?', b.location_id) : null;
  const assignee = b.assigned_to ? one('SELECT id FROM users WHERE id = ? AND active = 1', b.assigned_to) : null;
  const id = newId(); const t = now(); const no = one('SELECT COALESCE(MAX(no), 0) + 1 n FROM tickets WHERE kind = ?', kind).n;
  let pname = str(b.product_name, 200); const bc = normCode(b.barcode);
  if (bc && !pname) { const p = one('SELECT name FROM products WHERE barcode = ?', bc); if (p) pname = p.name; }
  run(`INSERT INTO tickets(id, no, kind, title, description, location_id, barcode, product_name, qty, priority, status, created_by, assigned_to, created_at, updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, no, kind, title, str(b.description, 5000) || null, loc ? loc.id : null, bc || null, pname || null,
  b.qty !== undefined && b.qty !== '' && b.qty !== null ? num(b.qty, null) : null, T_PRIO[b.priority] ? b.priority : 'normal', 'acik', req.user.id, assignee ? assignee.id : null, t, t);
  run('INSERT INTO ticket_events(ticket_id, user_id, kind, text, at) VALUES(?,?,?,?,?)', id, req.user.id, 'create', null, t);
  const tk = ticketOut(id); broadcast({ type: 'ticket', ticket: tk });
  res.json({ ticket: tk });
  if (getSettings().mailOnTicket === '1') {
    const to = [...notifyList(), userEmail(tk.assigned_to)].filter(Boolean);
    if (to.length) sendMail({ to, subject: `Yeni ${T_KIND[kind].toLocaleLowerCase('tr-TR')} kaydı #${no}: ${title}${tk.location_name ? ' · ' + tk.location_name : ''}`, html: mailLayout(`Yeni ${T_KIND[kind].toLocaleLowerCase('tr-TR')} kaydı`, ticketMailRows(tk), ticketCta(tk)), text: `${tLabel(tk)}: ${title}` });
  }
}));
app.get('/api/tickets/:id', wrap(auth), wrap((req, res) => {
  const t = ticketOut(req.params.id); if (!t) return res.status(404).json({ error: 'Kayıt bulunamadı' });
  res.json({ ticket: t,
    events: all('SELECT e.*, u.name user_name FROM ticket_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.ticket_id = ? ORDER BY e.id', t.id),
    files: all('SELECT id, mime, name, size, created_at FROM files WHERE ticket_id = ? ORDER BY created_at', t.id) });
}));
app.patch('/api/tickets/:id', json('50kb'), wrap(auth), wrap(async (req, res) => {
  const old = one('SELECT * FROM tickets WHERE id = ?', req.params.id); if (!old) return res.status(404).json({ error: 'Kayıt bulunamadı' });
  const b = req.body; const upd = {}; const evs = [];
  if (b.status !== undefined && T_STATUS[b.status] && b.status !== old.status) { upd.status = b.status; upd.closed_at = ['tamamlandi', 'iptal'].includes(b.status) ? now() : null; evs.push(['status', `${T_STATUS[old.status]} → ${T_STATUS[b.status]}`]); }
  if (b.priority !== undefined && T_PRIO[b.priority] && b.priority !== old.priority) { upd.priority = b.priority; evs.push(['change', `Öncelik: ${T_PRIO[b.priority]}`]); }
  if (b.assigned_to !== undefined && (b.assigned_to || null) !== old.assigned_to) {
    const a = b.assigned_to ? one('SELECT * FROM users WHERE id = ? AND active = 1', b.assigned_to) : null; upd.assigned_to = a ? a.id : null; evs.push(['change', a ? `Sorumlu: ${a.name}` : 'Sorumlu kaldırıldı']);
  }
  for (const k of ['title', 'description', 'product_name']) if (b[k] !== undefined) { const v = str(b[k], k === 'description' ? 5000 : 200); if (k === 'title' && !v) return res.status(400).json({ error: 'Başlık boş olamaz' }); if ((v || null) !== old[k]) { upd[k] = v || null; } }
  if (b.barcode !== undefined) upd.barcode = normCode(b.barcode) || null;
  if (b.qty !== undefined) upd.qty = b.qty === '' || b.qty === null ? null : num(b.qty, null);
  if (b.location_id !== undefined) { const l = b.location_id ? one('SELECT id, name FROM locations WHERE id = ?', b.location_id) : null; if ((l ? l.id : null) !== old.location_id) { upd.location_id = l ? l.id : null; evs.push(['change', l ? `Lokasyon: ${l.name}` : 'Lokasyon kaldırıldı']); } }
  const keys = Object.keys(upd);
  if (!keys.length) return res.json({ ticket: ticketOut(old.id) });
  const t = now();
  tx(() => {
    run(`UPDATE tickets SET ${keys.map(k => k + ' = ?').join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map(k => upd[k]), t, old.id);
    for (const [k, text] of evs) run('INSERT INTO ticket_events(ticket_id, user_id, kind, text, at) VALUES(?,?,?,?,?)', old.id, req.user.id, k, text, t);
    if (!evs.length) run('INSERT INTO ticket_events(ticket_id, user_id, kind, text, at) VALUES(?,?,?,?,?)', old.id, req.user.id, 'change', 'Kayıt bilgileri düzenlendi', t);
  });
  const tk = ticketOut(old.id); broadcast({ type: 'ticket', ticket: tk }); res.json({ ticket: tk });
  const s = getSettings();
  if (upd.status && s.mailOnTicketStatus === '1') {
    const to = [userEmail(tk.created_by), userEmail(tk.assigned_to), ...notifyList()].filter(e => e && e !== (req.user.email || '').toLowerCase());
    if (to.length) sendMail({ to, subject: `${tLabel(tk)} ${T_STATUS[tk.status].toLocaleLowerCase('tr-TR')}: ${tk.title}`, html: mailLayout(`${tLabel(tk)} durumu: ${T_STATUS[tk.status]}`, `<p><b>${esc(req.user.name)}</b> durumu <b>${esc(T_STATUS[old.status])} → ${esc(T_STATUS[tk.status])}</b> olarak değiştirdi.</p>` + ticketMailRows(tk), ticketCta(tk)), text: `${tLabel(tk)}: ${T_STATUS[tk.status]}` });
  } else if (upd.assigned_to && s.mailOnTicket === '1') {
    const to = userEmail(upd.assigned_to);
    if (to && upd.assigned_to !== req.user.id) sendMail({ to, subject: `${tLabel(tk)} size atandı: ${tk.title}`, html: mailLayout(`${tLabel(tk)} size atandı`, ticketMailRows(tk), ticketCta(tk)), text: `${tLabel(tk)} size atandı` });
  }
}));
app.post('/api/tickets/:id/comments', json('20kb'), wrap(auth), wrap((req, res) => {
  const t = one('SELECT * FROM tickets WHERE id = ?', req.params.id); if (!t) return res.status(404).json({ error: 'Kayıt bulunamadı' });
  const text = str(req.body.text, 3000); if (!text) return res.status(400).json({ error: 'Yorum boş' });
  run('INSERT INTO ticket_events(ticket_id, user_id, kind, text, at) VALUES(?,?,?,?,?)', t.id, req.user.id, 'comment', text, now());
  run('UPDATE tickets SET updated_at = ? WHERE id = ?', now(), t.id);
  const tk = ticketOut(t.id); broadcast({ type: 'ticket', ticket: tk, comment: true }); res.json({ ok: true });
  const to = [userEmail(t.created_by), userEmail(t.assigned_to)].filter(e => e && e !== (req.user.email || '').toLowerCase());
  if (to.length && getSettings().mailOnTicketStatus === '1') sendMail({ to, subject: `${tLabel(tk)} yeni yorum: ${tk.title}`, html: mailLayout(`${tLabel(tk)} · yeni yorum`, `<p><b>${esc(req.user.name)}</b> yazdı:</p><p style="padding:12px;background:#F5F8F7;border-radius:8px;white-space:pre-wrap">${esc(text)}</p>` + ticketMailRows(tk), ticketCta(tk)), text });
}));
app.delete('/api/tickets/:id', wrap(auth), isAdmin, wrap((req, res) => { run('DELETE FROM tickets WHERE id = ?', req.params.id); broadcast({ type: 'ticket-removed', ticketId: req.params.id }); res.json({ ok: true }); }));
app.post('/api/tickets/:id/files', wrap(auth), express.raw({ type: () => true, limit: MAX_FILE }), wrap((req, res) => {
  const t = one('SELECT id FROM tickets WHERE id = ?', req.params.id); if (!t) return res.status(404).json({ error: 'Kayıt bulunamadı' });
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim();
  if (!IMG_TYPES.has(mime)) return res.status(400).json({ error: 'Yalnızca fotoğraf veya PDF eklenebilir' });
  if (!req.body || !req.body.length) return res.status(400).json({ error: 'Dosya boş' });
  if (one('SELECT COUNT(*) n FROM files WHERE ticket_id = ?', t.id).n >= 12) return res.status(400).json({ error: 'Bir kayda en fazla 12 dosya eklenebilir' });
  const id = newId(); const name = str(decodeURIComponent(String(req.headers['x-file-name'] || '')), 120) || 'dosya';
  run('INSERT INTO files(id, ticket_id, mime, name, size, data, created_at, created_by) VALUES(?,?,?,?,?,?,?,?)', id, t.id, mime, name, req.body.length, req.body, now(), req.user.id);
  run('INSERT INTO ticket_events(ticket_id, user_id, kind, text, at) VALUES(?,?,?,?,?)', t.id, req.user.id, 'file', name, now());
  run('UPDATE tickets SET updated_at = ? WHERE id = ?', now(), t.id);
  broadcast({ type: 'ticket', ticket: ticketOut(t.id) }); res.json({ id });
}));
app.get('/api/files/:id', wrap(auth), wrap((req, res) => {
  const f = one('SELECT * FROM files WHERE id = ?', req.params.id); if (!f) return res.status(404).end();
  res.setHeader('Content-Type', f.mime); res.setHeader('Cache-Control', 'private, max-age=86400');
  res.setHeader('Content-Disposition', `inline; filename="${String(f.name).replace(/[^\w.-]/g, '_')}"`); res.end(Buffer.from(f.data));
}));
app.delete('/api/files/:id', wrap(auth), wrap((req, res) => {
  const f = one('SELECT id, ticket_id, created_by FROM files WHERE id = ?', req.params.id); if (!f) return res.status(404).json({ error: 'Dosya bulunamadı' });
  if (f.created_by !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: 'Yalnızca ekleyen kişi veya yönetici silebilir' });
  run('DELETE FROM files WHERE id = ?', f.id); broadcast({ type: 'ticket', ticket: ticketOut(f.ticket_id) }); res.json({ ok: true });
}));
app.get('/api/excel/tickets', wrap(auth), wrap((req, res) => {
  const rows = ticketRows(T_KIND[req.query.kind] ? 'WHERE t.kind = ?' : '', ...(T_KIND[req.query.kind] ? [req.query.kind] : []));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet([['Tür', 'No', 'Başlık', 'Durum', 'Öncelik', 'Lokasyon', 'Ürün', 'Barkod', 'Miktar', 'Açıklama', 'Açan', 'Sorumlu', 'Açılış', 'Kapanış', 'Son Güncelleme'],
    ...rows.map(t => [T_KIND[t.kind], t.no, t.title, T_STATUS[t.status], T_PRIO[t.priority], t.location_name || '', t.product_name || '', t.barcode || '', t.qty ?? '', t.description || '', t.created_by_name || '', t.assigned_name || '', trTime(t.created_at), trTime(t.closed_at), trTime(t.updated_at)])],
  [8, 6, 36, 12, 9, 20, 28, 16, 8, 50, 16, 16, 17, 17, 17]), 'Arıza ve Talepler');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `ariza-talep-${fileDay()}.xlsx`);
}));

/* ---- stok ve elden teslim ----
   Stok = lokasyonun son tamamlanan sayımındaki miktar + o sayımdan sonraki hareketler (elden teslim eksi, iptal artı). */
function stockRows(locId) {
  const base = one("SELECT id, closed_at FROM counts WHERE location_id = ? AND status = 'tamamlandi' ORDER BY closed_at DESC LIMIT 1", locId);
  const since = base ? base.closed_at : 0;
  const m = new Map();
  const get = bc => { let r = m.get(bc); if (!r) { r = { barcode: bc, counted: 0, out: 0, inn: 0 }; m.set(bc, r); } return r; };
  if (base) for (const i of all('SELECT barcode, qty, name, code FROM count_items WHERE count_id = ?', base.id)) { const r = get(i.barcode); r.counted = round3(i.qty); r.name = i.name; r.code = i.code; }
  for (const mv of all('SELECT barcode, SUM(CASE WHEN qty < 0 THEN -qty ELSE 0 END) o, SUM(CASE WHEN qty > 0 THEN qty ELSE 0 END) i FROM stock_moves WHERE location_id = ? AND at > ? GROUP BY barcode', locId, since)) { const r = get(mv.barcode); r.out = round3(mv.o); r.inn = round3(mv.i); }
  const rows = [...m.values()].map(r => { const p = one('SELECT name, code FROM products WHERE barcode = ?', r.barcode) || {}; return { ...r, name: p.name || r.name || '', code: p.code || r.code || '', qty: round3(r.counted - r.out + r.inn) }; });
  rows.sort((a, b) => (a.name || '~').localeCompare(b.name || '~', 'tr'));
  return { rows, base: base ? { id: base.id, closed_at: base.closed_at, ...(one('SELECT no, name FROM counts WHERE id = ?', base.id) || {}) } : null };
}
function stockOfIn(locId, bc) {
  const base = one("SELECT id, closed_at FROM counts WHERE location_id = ? AND status = 'tamamlandi' ORDER BY closed_at DESC LIMIT 1", locId);
  const counted = base ? ((one('SELECT qty FROM count_items WHERE count_id = ? AND barcode = ?', base.id, bc) || {}).qty || 0) : 0;
  const mv = one('SELECT COALESCE(SUM(qty),0) q FROM stock_moves WHERE location_id = ? AND barcode = ? AND at > ?', locId, bc, base ? base.closed_at : 0).q;
  return { counted: !!base, qty: round3(counted + mv) };
}
/* teslimde lokasyon seçilmez: kullanıcının lokasyonu, tek lokasyon varsa o, yoksa ürünün en çok bulunduğu lokasyon */
function resolveLoc(user, bc) {
  if (user.location_id && one('SELECT 1 x FROM locations WHERE id = ? AND active = 1', user.location_id)) return user.location_id;
  const locs = all('SELECT id FROM locations WHERE active = 1 ORDER BY created_at');
  if (!locs.length) return null; if (locs.length === 1) return locs[0].id;
  let best = null;
  for (const l of locs) { const s = stockOfIn(l.id, bc); if (s.counted && (!best || s.qty > best.qty)) best = { id: l.id, qty: s.qty }; }
  return best ? best.id : locs[0].id;
}
app.post('/api/stock/lookup', json('100kb'), wrap(auth), wrap((req, res) => {
  const out = [];
  for (const raw of (Array.isArray(req.body.barcodes) ? req.body.barcodes.slice(0, 300) : [])) {
    let bc = normCode(raw); if (!bc) continue;
    if (isItemCode(bc) && !one('SELECT 1 x FROM products WHERE barcode = ?', bc)) { const p = one('SELECT barcode FROM products WHERE upper(code) = ?', trUpper(bc)); if (p) bc = p.barcode; }
    const loc = resolveLoc(req.user, bc); if (!loc) { out.push({ barcode: raw, qty: null }); continue; }
    const st = stockOfIn(loc, bc); const l = one('SELECT name FROM locations WHERE id = ?', loc);
    out.push({ barcode: raw, resolved: bc, location_id: loc, location_name: l ? l.name : '', qty: st.qty });
  }
  res.json({ rows: out });
}));
app.get('/api/stock', wrap(auth), wrap((req, res) => {
  const loc = one('SELECT * FROM locations WHERE id = ?', String(req.query.location || '')); if (!loc) return res.status(400).json({ error: 'Lokasyon seçin' });
  res.json({ location: { id: loc.id, name: loc.name }, ...stockRows(loc.id), at: now() });
}));
function deliveryRows(where = '', ...p) {
  return all(`SELECT d.*, l.name location_name, u.name user_name, (SELECT COUNT(*) FROM delivery_items i WHERE i.delivery_id = d.id) lines,
    (SELECT COALESCE(SUM(qty),0) FROM delivery_items i WHERE i.delivery_id = d.id) total FROM deliveries d LEFT JOIN locations l ON l.id = d.location_id LEFT JOIN users u ON u.id = d.user_id ${where} ORDER BY d.at DESC`, ...p);
}
const deliveryOut = id => { const d = deliveryRows('WHERE d.id = ?', id)[0]; if (!d) return null; d.items = all('SELECT i.barcode, i.code, i.name, i.qty, l.name location_name FROM delivery_items i LEFT JOIN locations l ON l.id = i.location_id WHERE i.delivery_id = ? ORDER BY i.id', id); return d; };
/* elden teslim: aynı cid ikinci kez gelirse (çevrimdışı tekrar gönderim) yeni kayıt açılmaz */
function createDelivery(user, b) {
  const cid = str(b.cid, 60) || newId();
  const ex = one('SELECT id FROM deliveries WHERE cid = ?', cid); if (ex) return { dup: true, delivery: deliveryOut(ex.id) };
  if (!one('SELECT 1 x FROM locations WHERE active = 1')) throw Object.assign(new Error('Önce bir lokasyon oluşturun'), { status: 400 });
  const merged = new Map();
  for (const it of Array.isArray(b.items) ? b.items.slice(0, 500) : []) {
    let bc = normCode(it.barcode); if (!bc) continue;
    if (isItemCode(bc) && !one('SELECT 1 x FROM products WHERE barcode = ?', bc)) { const p = one('SELECT barcode FROM products WHERE upper(code) = ?', trUpper(bc)); if (p) bc = p.barcode; }
    const q = round3(num(it.qty, 1)); if (!(q > 0) || q > 1e6) continue;
    const cur = merged.get(bc) || { barcode: bc, qty: 0, name: str(it.name, 200), code: str(it.code, 60) }; cur.qty = round3(cur.qty + q); merged.set(bc, cur);
  }
  if (!merged.size) throw Object.assign(new Error('Teslim edilecek ürün yok'), { status: 400 });
  const t = now(); let at = Math.round(num(b.at, t));
  if (!(at > t - 30 * 864e5 && at < t + 5 * 60e3)) at = t; // cihaz saati makul değilse sunucu saati
  const offline = at < t - 2 * 60e3 ? 1 : 0; // 2 dakikadan eski: telefonda bekleyip sonradan aktarılmış
  return tx(() => {
    const id = newId(); const no = one('SELECT COALESCE(MAX(no), 0) + 1 n FROM deliveries').n;
    for (const it of merged.values()) it.loc = resolveLoc(user, it.barcode);
    const locs = [...new Set([...merged.values()].map(it => it.loc))];
    run('INSERT INTO deliveries(id, no, cid, location_id, customer, phone, note, status, user_id, at, synced_at, offline) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      id, no, cid, locs.length === 1 ? locs[0] : null, str(b.customer, 120) || null, str(b.phone, 30) || null, str(b.note, 500) || null, 'tamam', user.id, at, t, offline);
    for (const it of merged.values()) {
      const p = one('SELECT name, code FROM products WHERE barcode = ?', it.barcode) || {};
      if (!p.name && it.name) upsertProduct({ barcode: it.barcode, name: it.name, code: it.code }, false);
      run('INSERT INTO delivery_items(delivery_id, barcode, code, name, qty, location_id) VALUES(?,?,?,?,?,?)', id, it.barcode, p.code || it.code || null, p.name || it.name || '', it.qty, it.loc);
      // elden teslim stoğu yalnızca azaltır
      run('INSERT INTO stock_moves(location_id, barcode, qty, kind, ref_id, user_id, at, created_at) VALUES(?,?,?,?,?,?,?,?)', it.loc, it.barcode, -it.qty, 'elden_teslim', id, user.id, at, t);
    }
    return { delivery: deliveryOut(id) };
  });
}
app.post('/api/deliveries', json('300kb'), wrap(auth), wrap((req, res) => {
  try { const r = createDelivery(req.user, req.body); if (!r.dup) broadcast({ type: 'delivery', delivery: r.delivery }); res.json(r); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
/* çevrimdışı biriken teslimler toplu */
app.post('/api/deliveries/batch', json('2mb'), wrap(auth), wrap((req, res) => {
  const out = [];
  for (const b of Array.isArray(req.body.deliveries) ? req.body.deliveries.slice(0, 300) : []) {
    try { const r = createDelivery(req.user, b); out.push({ cid: b.cid, ok: true, id: r.delivery.id, no: r.delivery.no }); if (!r.dup) broadcast({ type: 'delivery', delivery: r.delivery }); }
    catch (e) { out.push({ cid: b.cid, ok: false, error: e.message }); }
  }
  res.json({ results: out });
}));
function deliveryFilter(req) {
  const w = []; const p = [];
  const uid = req.user.role === 'admin' ? (validId(req.query.user || '') ? req.query.user : '') : req.user.id; // kullanıcı yalnız kendi teslimlerini görür
  if (uid) { w.push('d.user_id = ?'); p.push(uid); }
  const from = num(req.query.from, 0), to = num(req.query.to, 0);
  if (from) { w.push('d.at >= ?'); p.push(from); } if (to) { w.push('d.at < ?'); p.push(to); }
  const q = str(req.query.q, 80);
  if (q) { w.push('d.id IN (SELECT delivery_id FROM delivery_items WHERE barcode LIKE ? OR name LIKE ? OR code LIKE ?)'); p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  return [w.length ? 'WHERE ' + w.join(' AND ') : '', p];
}
const withItems = d => ({ ...d, items: all('SELECT i.barcode, i.code, i.name, i.qty, l.name location_name FROM delivery_items i LEFT JOIN locations l ON l.id = i.location_id WHERE i.delivery_id = ? ORDER BY i.id', d.id) });
app.get('/api/deliveries', wrap(auth), wrap((req, res) => {
  const [w, p] = deliveryFilter(req);
  res.json({ deliveries: deliveryRows(w, ...p).slice(0, 500).map(withItems) });
}));
/* kişi bazında: kim hangi üründen ne kadar teslim etti */
function deliverySummary(w, p) {
  return all(`SELECT u.id user_id, u.name user_name, i.barcode, MAX(i.code) code, MAX(i.name) name, SUM(i.qty) qty, COUNT(DISTINCT d.id) deliveries
    FROM delivery_items i JOIN deliveries d ON d.id = i.delivery_id LEFT JOIN users u ON u.id = d.user_id ${w ? w + " AND d.status = 'tamam'" : "WHERE d.status = 'tamam'"}
    GROUP BY u.id, i.barcode ORDER BY u.name COLLATE NOCASE, qty DESC`, ...p).map(r => ({ ...r, qty: round3(r.qty) }));
}
app.get('/api/deliveries/summary', wrap(auth), wrap((req, res) => { const [w, p] = deliveryFilter(req); res.json({ rows: deliverySummary(w, p) }); }));
app.get('/api/deliveries/:id', wrap(auth), wrap((req, res) => { const d = deliveryOut(req.params.id); if (!d || (req.user.role !== 'admin' && d.user_id !== req.user.id)) return res.status(404).json({ error: 'Teslim bulunamadı' }); res.json({ delivery: d }); }));
function deliveriesSheet(rows) {
  const lines = [['Teslim No', 'Tarih', 'Teslim Eden', 'Madde Kodu', 'Ürün', 'Barkod', 'Miktar', 'Düşülen Lokasyon', 'Müşteri', 'Telefon', 'Not', 'Aktarım']];
  for (const d of rows) for (const i of all('SELECT i.*, l.name lname FROM delivery_items i LEFT JOIN locations l ON l.id = COALESCE(i.location_id, ?) WHERE i.delivery_id = ? ORDER BY i.id', d.location_id, d.id))
    lines.push([d.no, trTime(d.at), d.user_name || '', i.code || '', i.name || '', i.barcode, round3(i.qty), i.lname || '', d.customer || '', d.phone || '', d.note || '', d.offline ? `Çevrimdışı · ${trTime(d.synced_at)}` : 'Anında']);
  return sheet(lines, [9, 17, 18, 12, 40, 16, 8, 20, 20, 14, 24, 24]);
}
function summarySheet(rows) {
  return sheet([['Teslim Eden', 'Madde Kodu', 'Ürün', 'Barkod', 'Toplam Miktar', 'Teslim Sayısı'], ...rows.map(r => [r.user_name || '', r.code || '', r.name || '', r.barcode, r.qty, r.deliveries])], [18, 12, 40, 16, 12, 12]);
}
app.get('/api/excel/deliveries', wrap(auth), wrap((req, res) => {
  const [w, p] = deliveryFilter(req);
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, deliveriesSheet(deliveryRows(w, ...p)), 'Elden Teslim');
  XLSX.utils.book_append_sheet(wb, summarySheet(deliverySummary(w, p)), 'Kişi Bazında');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `elden-teslim-${fileDay()}.xlsx`);
}));
function stockSheet(locIds) {
  const lines = [['Lokasyon', 'Barkod', 'Madde Kodu', 'Ürün', 'Son Sayım', 'Elden Teslim', 'İade/İptal', 'Mevcut Stok']];
  for (const l of locIds.map(id => one('SELECT id, name FROM locations WHERE id = ?', id)).filter(Boolean))
    for (const r of stockRows(l.id).rows) lines.push([l.name, r.barcode, r.code, r.name, r.counted, r.out, r.inn, r.qty]);
  return sheet(lines, [20, 16, 12, 40, 10, 12, 10, 12]);
}
app.get('/api/excel/stock', wrap(auth), wrap((req, res) => {
  const ids = req.query.location && validId(req.query.location) ? [req.query.location] : all('SELECT id FROM locations WHERE active = 1 ORDER BY name').map(r => r.id);
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, stockSheet(ids), 'Stok');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `stok-${fileDay()}.xlsx`);
}));
app.get('/api/day-closes', wrap(auth), (req, res) => res.json({ days: all('SELECT day, at, summary, mailed FROM day_closes ORDER BY day DESC LIMIT 30').map(d => ({ ...d, summary: JSON.parse(d.summary || '{}') })) }));

/* ---- ayarlar ---- */
app.get('/api/settings', wrap(auth), isAdmin, wrap((req, res) => {
  const s = getSettings();
  res.json({ settings: s, mail: { enabled: mailEnabled(), mode: mailMode(), from: MAIL_FROM }, mailLog: all('SELECT * FROM mail_log ORDER BY id DESC LIMIT 30'), dataDir: DATA_DIR });
}));
app.put('/api/settings', json('20kb'), wrap(auth), isAdmin, wrap((req, res) => {
  const b = req.body;
  if (b.appName !== undefined) setSetting('appName', str(b.appName, 80) || APP_NAME_DEFAULT);
  if (b.notifyEmails !== undefined) {
    const list = String(b.notifyEmails).split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
    const bad = list.filter(e => !validEmail(e)); if (bad.length) return res.status(400).json({ error: 'Geçersiz adres: ' + bad.join(', ') });
    setSetting('notifyEmails', list.join(', '));
  }
  for (const k of ['mailOnTicket', 'mailOnTicketStatus', 'mailOnCountClose', 'dailyReport']) if (b[k] !== undefined) setSetting(k, b[k] ? '1' : '0');
  if (b.dailyReportHour !== undefined) setSetting('dailyReportHour', String(Math.min(23, Math.max(0, Math.round(num(b.dailyReportHour, 18))))));
  broadcast({ type: 'settings', appName: appName() }); res.json({ settings: getSettings() });
}));
app.post('/api/mail/test', json('10kb'), wrap(auth), isAdmin, wrap(async (req, res) => {
  const to = validEmail(String(req.body.to || '')) ? req.body.to : req.user.email;
  if (!to) return res.status(400).json({ error: 'Deneme için bir e-posta adresi yazın' });
  const r = await sendMail({ to, subject: `${appName()} · deneme e-postası`, html: mailLayout('E-posta ayarı çalışıyor', `<p>Bu deneme e-postası ${esc(req.user.name)} tarafından gönderildi.</p>`), text: 'E-posta ayarı çalışıyor.' });
  if (!r.ok) return res.status(502).json({ error: r.reason === 'no_mail' ? 'Sunucuda e-posta ayarı yok (SMTP_HOST veya BIRD_API_KEY).' : 'Gönderilemedi: ' + (r.error || r.reason) });
  res.json({ ok: true });
}));
/* tüm verinin yedeği (Excel) */
app.get('/api/backup/excel', wrap(auth), isAdmin, wrap((req, res) => {
  const wb = XLSX.utils.book_new();
  for (const [t, name] of [['locations', 'Lokasyonlar'], ['products', 'Ürünler'], ['counts', 'Sayımlar'], ['count_items', 'Sayım Satırları'], ['count_log', 'Sayım Hareketleri'], ['tickets', 'Arıza-Talep'], ['ticket_events', 'Kayıt Hareketleri']]) {
    const rows = all(`SELECT * FROM ${t}`); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows.length ? rows : [{}]), name);
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(all('SELECT id, username, name, email, role, active, created_at FROM users')), 'Kullanıcılar');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `sayim-yedek-${fileDay()}.xlsx`);
}));
app.post('/api/report/send', wrap(auth), isAdmin, wrap(async (req, res) => { const r = await dailyReport(true); if (!r || !r.ok) return res.status(502).json({ error: 'Rapor gönderilemedi: ' + ((r && (r.error || r.reason)) || 'alıcı yok') }); res.json({ ok: true }); }));

/* günlük özet e-postası */
/* ---- gün sonu: her gece 00:00'dan sonra biten günün özeti kaydedilir ve e-postayla (Excel ekli) gönderilir ----
   Telefonlar 00:00'da bekleyen işlemleri aktarır; rapor, bu aktarımlar gelsin diye 00:30'da hazırlanır. Sonradan gelen eski tarihli işlemler ertesi günün raporunda "geç aktarılan" olarak ayrıca listelenir. */
const dayStart = d => Date.parse(d + 'T00:00:00+03:00');
const prevDay = d => fileDay(dayStart(d) - 12 * 3600e3);
function buildDayClose(day) {
  const d0 = dayStart(day), d1 = d0 + 864e5;
  const dels = deliveryRows("WHERE d.at >= ? AND d.at < ?", d0, d1);
  const late = deliveryRows("WHERE d.at < ? AND d.synced_at >= ? AND d.synced_at < ?", d0, d0, d1);
  const ok = dels.filter(d => d.status === 'tamam');
  const closed = countSummary("WHERE c.closed_at >= ? AND c.closed_at < ?", d0, d1);
  const scans = one("SELECT COUNT(*) n FROM count_log WHERE at >= ? AND at < ? AND kind = 'scan' AND undone = 0", d0, d1).n;
  const newT = ticketRows('WHERE t.created_at >= ? AND t.created_at < ?', d0, d1); const act = ticketRows("WHERE t.status IN ('acik','islemde','beklemede')");
  const summary = { deliveries: ok.length, deliveredQty: round3(ok.reduce((a, d) => a + d.total, 0)), cancelled: dels.length - ok.length, offline: dels.filter(d => d.offline).length, late: late.length, counts: closed.length, scans, newTickets: newT.length, openTickets: act.length };
  return { day, d0, dels, late, closed, newT, act, summary };
}
async function runDayClose(day, { force } = {}) {
  const r = buildDayClose(day);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, deliveriesSheet(r.dels), 'Elden Teslim');
  XLSX.utils.book_append_sheet(wb, summarySheet(deliverySummary('WHERE d.at >= ? AND d.at < ?', [r.d0, r.d0 + 864e5])), 'Kişi Bazında');
  if (r.late.length) XLSX.utils.book_append_sheet(wb, deliveriesSheet(r.late), 'Geç Aktarılan');
  XLSX.utils.book_append_sheet(wb, sheet([['No', 'Sayım', 'Lokasyon', 'Bitiş', 'Çeşit', 'Toplam'], ...r.closed.map(c => [c.no, c.name, c.location_name || '', trTime(c.closed_at), c.lines, round3(c.total)])], [6, 36, 20, 17, 8, 10]), 'Biten Sayımlar');
  XLSX.utils.book_append_sheet(wb, stockSheet(all('SELECT id FROM locations WHERE active = 1 ORDER BY name').map(x => x.id)), 'Güncel Stok');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const trDay = day.split('-').reverse().join('.'); const S2 = r.summary;
  const list = (title, rows, fmt) => rows.length ? `<p style="margin:16px 0 6px;font-weight:700">${esc(title)} (${rows.length})</p><ul style="margin:0;padding-left:18px">${rows.slice(0, 30).map(x => `<li style="margin:3px 0">${fmt(x)}</li>`).join('')}</ul>` : '';
  const html = mailLayout(`Gün sonu · ${trDay}`,
    kv([['Elden teslim', `${S2.deliveries} teslim · ${S2.deliveredQty} adet`], ['İptal edilen teslim', S2.cancelled || ''], ['Çevrimdışı yapılıp aktarılan', S2.offline || ''], ['Geç aktarılan (önceki günler)', S2.late || ''], ['Okutma', S2.scans], ['Biten sayım', S2.counts], ['Açılan arıza / talep', S2.newTickets], ['Açık arıza / talep', S2.openTickets]])
    + list('Kişi bazında elden teslim', deliverySummary('WHERE d.at >= ? AND d.at < ?', [r.d0, r.d0 + 864e5]), x => `<b>${esc(x.user_name || '')}</b> · ${esc(x.code || '')} ${esc(x.name || x.barcode)} — <b>${x.qty}</b> adet`)
    + list('Geç aktarılanlar', r.late, d => `#${d.no} · ${trTime(d.at)} · ${esc(d.user_name || '')}`)
    + list('Biten sayımlar', r.closed, c => `#${c.no} ${esc(c.name)} — ${c.lines} çeşit / ${round3(c.total)}`)
    + '<p style="color:#5A6B68;font-size:13px;margin-top:14px">Ayrıntılar ve güncel stok ekteki Excel dosyasındadır.</p>', baseUrl() ? { url: baseUrl(), label: 'Uygulamayı aç' } : null);
  let mailed = 0;
  if (getSettings().dailyReport === '1' && notifyList().length && mailEnabled()) {
    const m = await sendMail({ to: notifyList(), subject: `${appName()} · gün sonu ${trDay} · ${S2.deliveries} teslim, ${S2.counts} sayım`, html, text: `Gün sonu ${trDay}: ${S2.deliveries} elden teslim, ${S2.counts} sayım.`, attachments: [{ filename: `gun-sonu-${day}.xlsx`, content: buf, contentType: XLSX_MIME }] });
    mailed = m.ok ? 1 : 0;
  }
  if (!force) { // elle gönderilen ara rapor gün sonu kaydı sayılmaz
    run('INSERT INTO day_closes(day, at, summary, mailed) VALUES(?,?,?,?) ON CONFLICT(day) DO UPDATE SET at = excluded.at, summary = excluded.summary, mailed = excluded.mailed', day, now(), JSON.stringify(S2), mailed);
    broadcast({ type: 'day-close', day });
  }
  return { ok: true, mailed, summary: S2, buf };
}
async function dailyReport() { const r = await runDayClose(fileDay(), { force: true }); return r.mailed ? { ok: true } : { ok: false, reason: mailEnabled() ? 'no_recipient' : 'no_mail' }; }
app.get('/api/excel/day/:day', wrap(auth), wrap(async (req, res) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(req.params.day)) return res.status(400).json({ error: 'Tarih geçersiz' });
  const r = buildDayClose(req.params.day); const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, deliveriesSheet(r.dels), 'Elden Teslim'); XLSX.utils.book_append_sheet(wb, summarySheet(deliverySummary('WHERE d.at >= ? AND d.at < ?', [r.d0, r.d0 + 864e5])), 'Kişi Bazında'); if (r.late.length) XLSX.utils.book_append_sheet(wb, deliveriesSheet(r.late), 'Geç Aktarılan');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `gun-sonu-${req.params.day}.xlsx`);
}));
let dayCloseBusy = false;
setInterval(async () => {
  if (dayCloseBusy) return;
  try {
    const t = new Date(); const hm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Istanbul', hour: '2-digit', minute: '2-digit', hour12: false }).format(t).split(':').map(Number);
    const mins = (hm[0] % 24) * 60 + hm[1]; if (mins < 30) return; // 00:30'u bekle
    const day = prevDay(fileDay()); if (one('SELECT 1 x FROM day_closes WHERE day = ?', day)) return;
    dayCloseBusy = true; await runDayClose(day); console.log('Gün sonu hazırlandı:', day);
  } catch (e) { console.warn('Gün sonu', e.message); } finally { dayCloseBusy = false; }
}, 60e3).unref();

/* ---------------- statik dosyalar ---------------- */
app.use('/api', (req, res) => res.status(404).json({ error: 'Bulunamadı' }));
const PUB = path.join(__dirname, 'public');
app.use(express.static(PUB, { index: false, setHeaders(res, p) { if (/index\.html$|\.webmanifest$|sw\.js$/.test(p)) res.setHeader('Cache-Control', 'no-cache'); else if (p.includes(`${path.sep}vendor${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=604800'); } }));
app.get('*', (req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(PUB, 'index.html')); });
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Dosya çok büyük' });
  console.error(err); if (!res.headersSent) res.status(err.status || 500).json({ error: err.status ? err.message : 'Sunucu hatası' });
});
app.listen(PORT, () => console.log(`${appName()} çalışıyor: port ${PORT} · e-posta: ${mailMode() || 'kapalı'}`));
