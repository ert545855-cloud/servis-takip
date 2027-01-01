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
const XLSX = require('xlsx');
let nodemailer = null;
try { nodemailer = require('nodemailer'); } catch { /* isteğe bağlı */ }

const APP_NAME_DEFAULT = 'Yiğit Operasyon · Sayım';
const PORT = process.env.PORT || 3000;
const APP_URL = (process.env.APP_URL || '').replace(/\/+$/, '');
const SESSION_DAYS = 30;
const MAX_FILE = 8 * 1024 * 1024;
const IMG_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf']);

/* ---------------- veritabanı ----------------
   db.js: Hostinger MySQL (MYSQL_* ortam değişkenleri) ya da SQLite dosyası. Tüm sorgular async. */
const DB = require('./db');
const { all, one, run, tx } = DB;
const DATA_DIR = DB.DATA_DIR;
let DB_INFO = { kind: DB.kind() };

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
/* yetkiler: yönetici hepsine sahip. perms hiç ayarlanmamışsa (eski hesaplar) raporlar dışında hepsi açık
   (eskiden olduğu gibi: herkes yalnız kendi teslim/kabul/performansını görür); '' = hiçbiri */
const PERMS = ['sayim', 'sayim_yonet', 'teslim', 'malkabul', 'katalog', 'rapor', 'ariza'];
const PERMS_DEFAULT = PERMS.filter(p => p !== 'rapor');
const permsOf = u => !u ? [] : u.role === 'admin' ? PERMS.slice() : u.perms == null ? PERMS_DEFAULT.slice() : String(u.perms).split(',').filter(p => PERMS.includes(p));
const can = (u, p) => permsOf(u).includes(p);
const need = (...ps) => (req, res, next) => (ps.some(p => can(req.user, p)) ? next() : res.status(403).json({ error: 'Bu işlem için yetkiniz yok. Yöneticinizden yetki isteyin.' }));
const permsIn = v => { if (v === undefined) return undefined; if (v === null) return null; if (v === 'all') return PERMS.join(','); const a = (Array.isArray(v) ? v : String(v).split(',')).map(x => String(x).trim()).filter(p => PERMS.includes(p)); return PERMS.filter(p => a.includes(p)).join(','); };
const pub = u => u && ({ perms: permsOf(u), permsAll: permsOf(u).length === PERMS.length, id: u.id, username: u.username, name: u.name, email: u.email || '', phone: u.phone || '', role: u.role, active: !!u.active, status: u.status || (u.active ? 'active' : 'disabled'), note: u.note || '', location_id: u.location_id || '', theme: u.theme || '', created_at: u.created_at });
/* yönetici e-postası: bu adresle kayıt olan hesap onay beklemeden yönetici olur */
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || 'basemirhan28@gmail.com').trim().toLowerCase();
function trTime(ms) {
  if (!ms) return '';
  return new Intl.DateTimeFormat('tr-TR', { timeZone: 'Europe/Istanbul', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
}
function fileDay(ms) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Istanbul' }).format(new Date(ms || Date.now())); }
const slug = s => String(s || '').toLocaleLowerCase('tr-TR').replace(/[çğıöşü]/g, c => ({ ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u' }[c])).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'sayim';

/* ayarlar */
const SETTING_DEFAULTS = { appName: APP_NAME_DEFAULT, notifyEmails: '', mailOnTicket: '1', mailOnTicketStatus: '1', mailOnCountClose: '1', dailyReport: '1', dailyReportHour: '0', lastDailyReport: '', mailWeeklyTickets: '1' };
let SETTINGS_CACHE = { ...SETTING_DEFAULTS };
async function loadSettings() { const s = { ...SETTING_DEFAULTS }; for (const r of await all('SELECT `key`, value FROM settings')) s[r.key] = r.value; SETTINGS_CACHE = s; return s; }
function getSettings() { return { ...SETTINGS_CACHE }; }
async function setSetting(k, v) { await run('INSERT INTO settings(`key`, value) VALUES(?, ?) ON CONFLICT(`key`) DO UPDATE SET value = excluded.value', k, String(v ?? '')); SETTINGS_CACHE[k] = String(v ?? ''); }
const appName = () => getSettings().appName || APP_NAME_DEFAULT;
const notifyList = () => [...new Set(String(getSettings().notifyEmails || '').split(/[\s,;]+/).map(s => s.trim().toLowerCase()).filter(validEmail))];

/* ---------------- e-posta (SMTP veya Bird) ---------------- */
const SMTP_HOST = process.env.SMTP_HOST || '';
const BIRD_KEY = process.env.BIRD_API_KEY || '';
// Bird'de gönderen adres doğrulanmış alan adından olmalı: mail.yigitoperasyon.store (Bird'de doğrulandı)
const BIRD_DOMAIN = process.env.MAIL_DOMAIN || 'mail.yigitoperasyon.store';
const MAIL_FROM = process.env.MAIL_FROM
  || (process.env.SMTP_USER && process.env.SMTP_USER.includes('@') ? process.env.SMTP_USER : '')
  || 'sayim@' + BIRD_DOMAIN;
let smtp = null;
if (SMTP_HOST && nodemailer) {
  const port = Number(process.env.SMTP_PORT || 465);
  const birdSmtp = /smtp\.bird\.com$/i.test(SMTP_HOST);
  const user = process.env.SMTP_USER || (birdSmtp ? 'bird' : '');
  const pass = process.env.SMTP_PASS || (birdSmtp ? BIRD_KEY : '');
  smtp = nodemailer.createTransport({ host: SMTP_HOST, port, secure: port === 465, auth: user ? { user, pass } : undefined });
}
const mailEnabled = () => !!(smtp || BIRD_KEY);
const mailMode = () => (smtp ? 'SMTP (' + SMTP_HOST + ')' : BIRD_KEY ? 'Bird' : '');
async function sendMail({ to, subject, html, text, attachments }) {
  const list = [...new Set((Array.isArray(to) ? to : [to]).map(s => String(s || '').trim().toLowerCase()).filter(validEmail))];
  if (!list.length) return { ok: false, reason: 'no_recipient' };
  if (!mailEnabled()) return { ok: false, reason: 'no_mail' };
  const log = async (ok, info) => { try { const r = await run('INSERT INTO mail_log(at, recipients, subject, ok, info) VALUES(?,?,?,?,?)', now(), list.join(', '), subject, ok ? 1 : 0, String(info || '').slice(0, 300)); if (r.lastId > 300) await run('DELETE FROM mail_log WHERE id < ?', r.lastId - 300); } catch { /* */ } };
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
    await log(true, mailMode()); console.log('E-posta gönderildi:', list.join(', '), '·', subject);
    return { ok: true, to: list };
  } catch (e) { await log(false, e.message); console.warn('E-posta gönderilemedi:', e.message); return { ok: false, reason: 'error', error: e.message }; }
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
let DB_READY = false;
app.use((req, res, next) => (DB_READY || req.path === '/healthz' ? next() : res.status(503).json({ error: 'Sunucu başlıyor, birkaç saniye sonra tekrar deneyin.' })));
const wrap = fn => (req, res, next) => { try { const r = fn(req, res, next); if (r && r.catch) r.catch(next); } catch (e) { next(e); } };
const json = (limit = '200kb') => express.json({ limit });

const SESS = new Map();
async function auth(req, res, next) {
  const tok = parseCookies(req).sid;
  if (!tok) return res.status(401).json({ error: 'Giriş gerekli' });
  const c = SESS.get(tok);
  if (c && now() - c.at < 15000) { req.user = c.user; return next(); }
  const u = await one('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ? AND u.active = 1', tok, now());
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
async function setSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await run('INSERT INTO sessions(token, user_id, expires_at) VALUES(?,?,?)', token, userId, now() + SESSION_DAYS * 864e5);
  await run('DELETE FROM sessions WHERE expires_at < ?', now());
  res.setHeader('Set-Cookie', `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${req.secure ? '; Secure' : ''}`);
}

app.get('/healthz', (req, res) => res.send('ok'));

/* ---- hesap: kayıt, giriş, yönetici onayı, şifre sıfırlama ---- */
// yönetici e-postasıyla açılmış hesap her açılışta yönetici ve etkin tutulur
async function ensureAdmin() { try { const a = await one('SELECT * FROM users WHERE lower(email) = ?', ADMIN_EMAIL); if (a && (a.role !== 'admin' || a.status !== 'active')) await run("UPDATE users SET role = 'admin', status = 'active', active = 1 WHERE id = ?", a.id); } catch (e) { console.warn(e.message); } }
async function adminEmails() { return [...new Set([ADMIN_EMAIL, ...(await all("SELECT email FROM users WHERE role = 'admin' AND status = 'active' AND email IS NOT NULL")).map(r => r.email.toLowerCase())].filter(validEmail))]; }
async function uniqueUsername(email) {
  const base = (String(email).split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '') || 'kullanici').slice(0, 30).padEnd(3, '0');
  let u = base; let i = 1; while (await one('SELECT 1 x FROM users WHERE username = ?', u)) u = `${base}${++i}`;
  return u;
}
const pendingCount = async () => (await one("SELECT COUNT(*) n FROM users WHERE status = 'pending'")).n;
app.get('/api/public', (req, res) => res.json({ appName: appName(), mail: mailEnabled() }));
app.post('/api/register', json('10kb'), wrap(async (req, res) => {
  if (limited('reg:' + req.ip, 8, 60 * 60e3)) return res.status(429).json({ error: 'Çok fazla deneme. Bir süre sonra tekrar deneyin.' });
  const name = str(req.body.name, 80); const email = str(req.body.email, 190).toLowerCase(); const phone = str(req.body.phone, 30); const note = str(req.body.note, 300);
  if (name.length < 3) return res.status(400).json({ error: 'Adınızı ve soyadınızı yazın' });
  if (!validEmail(email)) return res.status(400).json({ error: 'Geçerli bir e-posta adresi yazın' });
  if (String(req.body.password || '').length < 6) return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı' });
  const ex = await one('SELECT * FROM users WHERE lower(email) = ?', email);
  if (ex) return res.status(409).json({ error: ex.status === 'pending' ? 'Bu e-postayla bir başvuru zaten var; yönetici onayı bekleniyor.' : 'Bu e-postayla kayıtlı bir hesap var. Giriş yapın ya da şifrenizi sıfırlayın.' });
  const isAdminMail = email === ADMIN_EMAIL;
  const id = newId(); const status = isAdminMail ? 'active' : 'pending';
  await run('INSERT INTO users(id, username, name, email, phone, note, role, pass, active, status, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    id, await uniqueUsername(email), name, email, phone || null, note || null, isAdminMail ? 'admin' : 'user', hashPass(req.body.password), isAdminMail ? 1 : 0, status, now());
  const u = await one('SELECT * FROM users WHERE id = ?', id);
  broadcast({ type: 'user', user: pub(u), adminOnly: !isAdminMail });
  if (isAdminMail) {
    if (!getSettings().notifyEmails) await setSetting('notifyEmails', email);
    await setSession(req, res, id); return res.json({ ok: true, active: true });
  }
  res.json({ ok: true, pending: true });
  // yöneticilere haber ver, başvuru sahibine bilgi geç
  sendMail({ to: await adminEmails(), subject: `Yeni hesap başvurusu: ${name}`, text: `${name} (${email}) hesap açmak istiyor. Onaylamak için uygulamada Ayarlar → Kullanıcılar bölümüne gidin.`,
    html: mailLayout('Yeni hesap başvurusu', `<p><b>${esc(name)}</b> ${esc(appName())} için hesap açmak istiyor.</p>${kv([['Ad soyad', name], ['E-posta', email], ['Telefon', phone], ['Not', note], ['Tarih', trTime(now())]])}<p>Onaylarsanız hesap açılır ve kişiye e-posta gider.</p>`, baseUrl() ? { url: `${baseUrl()}/#/ayarlar`, label: 'Başvuruyu incele' } : null) });
  sendMail({ to: email, subject: `${appName()} · başvurunuz alındı`, text: 'Hesap başvurunuz alındı. Yönetici onayladığında e-posta ile bilgilendirileceksiniz.',
    html: mailLayout('Başvurunuz alındı', `<p>Merhaba ${esc(name)},</p><p>Hesap başvurunuz yöneticiye iletildi. Onaylandığında bu adrese e-posta gelecek ve e-postanız ile şifrenizle giriş yapabileceksiniz.</p>`) });
}));
app.post('/api/login', json('10kb'), wrap(async (req, res) => {
  if (limited('login:' + req.ip, 12, 10 * 60e3)) return res.status(429).json({ error: 'Çok fazla deneme. Birkaç dakika sonra tekrar deneyin.' });
  const id = str(req.body.username || req.body.email, 190);
  const u = await one('SELECT * FROM users WHERE username = ? OR (email IS NOT NULL AND lower(email) = ?)', id.toLowerCase(), id.toLowerCase());
  if (!u || !checkPass(req.body.password, u.pass)) return res.status(401).json({ error: 'E-posta veya şifre hatalı' });
  if (u.status === 'pending') return res.status(403).json({ error: 'Hesabınız yönetici onayı bekliyor. Onaylanınca e-posta ile bilgilendirileceksiniz.', pending: true });
  if (u.status === 'rejected') return res.status(403).json({ error: 'Hesap başvurunuz onaylanmadı. Yöneticinize başvurun.' });
  if (!u.active || u.status !== 'active') return res.status(403).json({ error: 'Hesabınız devre dışı. Yöneticinize başvurun.' });
  await setSession(req, res, u.id);
  res.json({ ok: true });
}));
app.post('/api/forgot', json('10kb'), wrap(async (req, res) => {
  if (limited('forgot:' + req.ip, 6, 60 * 60e3)) return res.status(429).json({ error: 'Çok fazla deneme. Bir süre sonra tekrar deneyin.' });
  if (!mailEnabled()) return res.status(400).json({ error: 'E-posta gönderimi henüz ayarlanmadı. Şifrenizi yöneticiniz sıfırlayabilir.' });
  const email = str(req.body.email, 190).toLowerCase();
  const u = validEmail(email) && await one("SELECT * FROM users WHERE lower(email) = ? AND status = 'active'", email);
  if (u) {
    const token = crypto.randomBytes(24).toString('hex');
    await run("DELETE FROM tokens WHERE user_id = ? AND kind = 'reset'", u.id);
    await run('INSERT INTO tokens(token, user_id, kind, expires_at) VALUES(?,?,?,?)', token, u.id, 'reset', now() + 60 * 60e3);
    const url = `${baseUrl() || `https://${req.headers.host}`}/#/sifre/${token}`;
    await sendMail({ to: u.email, subject: `${appName()} · şifre sıfırlama`, text: `Şifrenizi sıfırlamak için: ${url} (1 saat geçerli)`,
      html: mailLayout('Şifre sıfırlama', `<p>Merhaba ${esc(u.name)},</p><p>Şifrenizi sıfırlamak için aşağıdaki düğmeye basın. Bağlantı 1 saat geçerlidir. Bu isteği siz yapmadıysanız e-postayı yok sayın.</p>`, { url, label: 'Yeni şifre belirle' }) });
  }
  res.json({ ok: true }); // adres kayıtlı olsun olmasın aynı yanıt
}));
app.post('/api/reset', json('10kb'), wrap(async (req, res) => {
  const t = await one("SELECT * FROM tokens WHERE token = ? AND kind = 'reset' AND expires_at > ?", str(req.body.token, 100), now());
  if (!t) return res.status(400).json({ error: 'Bağlantının süresi dolmuş ya da geçersiz. Yeniden şifre sıfırlama isteyin.' });
  if (String(req.body.password || '').length < 6) return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı' });
  await run('UPDATE users SET pass = ? WHERE id = ?', hashPass(req.body.password), t.user_id);
  await run("DELETE FROM tokens WHERE user_id = ? AND kind = 'reset'", t.user_id); await run('DELETE FROM sessions WHERE user_id = ?', t.user_id); SESS.clear();
  const u = await one('SELECT * FROM users WHERE id = ?', t.user_id);
  if (u && u.status === 'active') await setSession(req, res, u.id);
  res.json({ ok: true });
}));
app.post('/api/logout', wrap(async (req, res) => {
  const tok = parseCookies(req).sid; if (tok) { await run('DELETE FROM sessions WHERE token = ?', tok); SESS.delete(tok); }
  res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'); res.json({ ok: true });
}));
app.post('/api/me/password', json('10kb'), wrap(auth), wrap(async (req, res) => {
  if (!checkPass(req.body.current, req.user.pass)) return res.status(400).json({ error: 'Mevcut şifre hatalı' });
  if (String(req.body.password || '').length < 6) return res.status(400).json({ error: 'Yeni şifre en az 6 karakter olmalı' });
  await run('UPDATE users SET pass = ? WHERE id = ?', hashPass(req.body.password), req.user.id);
  await run('DELETE FROM sessions WHERE user_id = ? AND token <> ?', req.user.id, parseCookies(req).sid); SESS.clear();
  res.json({ ok: true });
}));
app.patch('/api/me', json('10kb'), wrap(auth), wrap(async (req, res) => {
  if (req.body.name === undefined && req.body.theme !== undefined) { await run('UPDATE users SET theme = ? WHERE id = ?', str(req.body.theme, 400) || null, req.user.id); SESS.clear(); return res.json({ me: pub(await one('SELECT * FROM users WHERE id = ?', req.user.id)) }); }
  const name = str(req.body.name, 80); const email = str(req.body.email, 190).toLowerCase();
  if (!name) return res.status(400).json({ error: 'Ad boş olamaz' });
  if (email && !validEmail(email)) return res.status(400).json({ error: 'E-posta adresi geçersiz' });
  await run('UPDATE users SET name = ?, email = ? WHERE id = ?', name, email || null, req.user.id);
  if (req.body.theme !== undefined) await run('UPDATE users SET theme = ? WHERE id = ?', str(req.body.theme, 400) || null, req.user.id);
  if (req.body.location_id !== undefined) await run('UPDATE users SET location_id = ? WHERE id = ?', req.body.location_id && await one('SELECT 1 x FROM locations WHERE id = ?', req.body.location_id) ? req.body.location_id : null, req.user.id);
  SESS.clear();
  const u = await one('SELECT * FROM users WHERE id = ?', req.user.id); broadcast({ type: 'user', user: pub(u) });
  res.json({ me: pub(u) });
}));

/* ---- açılış verisi ---- */
async function countSummary(where = '', ...p) {
  return await all(`SELECT c.*, l.name location_name, u.name created_by_name,
    (SELECT COUNT(*) FROM count_items i WHERE i.count_id = c.id AND i.qty <> 0) \`lines\`,
    (SELECT COALESCE(SUM(qty),0) FROM count_items i WHERE i.count_id = c.id) total
    FROM counts c LEFT JOIN locations l ON l.id = c.location_id LEFT JOIN users u ON u.id = c.created_by ${where} ORDER BY c.created_at DESC`, ...p);
}
async function locationRows() {
  return await all(`SELECT l.*, (SELECT COUNT(*) FROM counts c WHERE c.location_id = l.id) counts,
    (SELECT COUNT(*) FROM counts c WHERE c.location_id = l.id AND c.status = 'acik') open_counts,
    (SELECT MAX(created_at) FROM counts c WHERE c.location_id = l.id) last_count,
    (SELECT COUNT(*) FROM tickets t WHERE t.location_id = l.id AND t.status IN ('acik','islemde','beklemede')) open_tickets
    FROM locations l ORDER BY l.active DESC, l.name COLLATE NOCASE`);
}
app.get('/api/bootstrap', wrap(auth), wrap(async (req, res) => {
  const s = getSettings();
  res.json({
    me: pub(req.user), appName: s.appName,
    users: (req.user.role === 'admin' ? await all('SELECT * FROM users ORDER BY name COLLATE NOCASE') : await all("SELECT * FROM users WHERE status = 'active' ORDER BY name COLLATE NOCASE")).map(u => (req.user.role === 'admin' || u.id === req.user.id ? pub(u) : { ...pub(u), email: '', phone: '' })),
    locations: await locationRows(),
    productCount: (await one('SELECT COUNT(*) n FROM products')).n, pending: req.user.role === 'admin' ? await pendingCount() : 0,
    mail: { enabled: mailEnabled(), mode: mailMode() }, epoch: getSettings().resetAt || '0',
  });
}));
app.get('/api/dashboard', wrap(auth), wrap(async (req, res) => {
  const day0 = Date.parse(fileDay() + 'T00:00:00+03:00');
  res.json({
    openCounts: await countSummary("WHERE c.status = 'acik'"),
    recentCounts: (await countSummary("WHERE c.status = 'tamamlandi' AND c.closed_at > ?", now() - 14 * 864e5)).slice(0, 6),
    scansToday: await one('SELECT COUNT(*) n, COALESCE(SUM(delta),0) q FROM count_log WHERE at >= ? AND undone = 0 AND kind = \'scan\'', day0),
    deliveriesToday: await one("SELECT COUNT(*) n, COALESCE((SELECT SUM(qty) FROM delivery_items i JOIN deliveries d2 ON d2.id = i.delivery_id WHERE d2.at >= ? AND d2.status = 'tamam'),0) q FROM deliveries WHERE at >= ? AND status = 'tamam'", day0, day0),
    tickets: await all("SELECT kind, status, COUNT(*) n FROM tickets GROUP BY kind, status"),
    recentTickets: (await ticketRows("WHERE t.status IN ('acik','islemde','beklemede')")).slice(0, 8),
    productCount: (await one('SELECT COUNT(*) n FROM products')).n,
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
app.post('/api/users', json('10kb'), wrap(auth), isAdmin, wrap(async (req, res) => {
  const username = str(req.body.username, 40).toLowerCase(); const name = str(req.body.name, 80); const email = str(req.body.email, 190).toLowerCase();
  const role = req.body.role === 'admin' ? 'admin' : 'user';
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) return res.status(400).json({ error: 'Kullanıcı adı 3–40 karakter olmalı (harf, rakam, . _ -)' });
  if (!name) return res.status(400).json({ error: 'Ad soyad gerekli' });
  if (email && !validEmail(email)) return res.status(400).json({ error: 'E-posta adresi geçersiz' });
  if (String(req.body.password || '').length < 6) return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı' });
  if (await one('SELECT 1 x FROM users WHERE username = ?', username)) return res.status(409).json({ error: 'Bu kullanıcı adı kullanılıyor' });
  const id = newId();
  if (email && await one('SELECT 1 x FROM users WHERE lower(email) = ?', email)) return res.status(409).json({ error: 'Bu e-posta başka bir hesapta kayıtlı' });
  await run("INSERT INTO users(id, username, name, email, role, pass, active, status, created_at, perms) VALUES(?,?,?,?,?,?,1,'active',?,?)", id, username, name, email || null, role, hashPass(req.body.password), now(), permsIn(req.body.perms) ?? null);
  const u = pub(await one('SELECT * FROM users WHERE id = ?', id)); broadcast({ type: 'user', user: u });
  if (email && mailEnabled() && req.body.sendMail) {
    sendMail({ to: email, subject: `${appName()} hesabınız açıldı`, text: `Kullanıcı adınız: ${username}`,
      html: mailLayout('Hesabınız açıldı', `<p>Merhaba ${esc(name)},</p><p>${esc(appName())} sistemine giriş yapabilirsiniz.</p>${kv([['Kullanıcı adı', username]])}<p style="color:#5A6B68;font-size:13px">Şifrenizi yöneticinizden alın; girişten sonra Ayarlar → Hesabım bölümünden değiştirebilirsiniz.</p>`, baseUrl() ? { url: baseUrl(), label: 'Giriş yap' } : null) });
  }
  res.json({ user: u });
}));
app.patch('/api/users/:id', json('10kb'), wrap(auth), isAdmin, wrap(async (req, res) => {
  const u = await one('SELECT * FROM users WHERE id = ?', req.params.id); if (!u) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  const b = req.body; const upd = {};
  if (b.name !== undefined) { upd.name = str(b.name, 80); if (!upd.name) return res.status(400).json({ error: 'Ad boş olamaz' }); }
  if (b.email !== undefined) { const e = str(b.email, 190).toLowerCase(); if (e && !validEmail(e)) return res.status(400).json({ error: 'E-posta adresi geçersiz' }); upd.email = e || null; }
  if (b.role !== undefined) upd.role = b.role === 'admin' ? 'admin' : 'user';
  if (b.perms !== undefined) upd.perms = permsIn(b.perms);
  if (b.location_id !== undefined) upd.location_id = b.location_id && await one('SELECT 1 x FROM locations WHERE id = ?', b.location_id) ? b.location_id : null;
  if (b.active !== undefined) { upd.active = b.active ? 1 : 0; upd.status = b.active ? 'active' : 'disabled'; }
  if (b.password) { if (String(b.password).length < 6) return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı' }); upd.pass = hashPass(b.password); }
  if ((u.id === req.user.id || (u.email || '').toLowerCase() === ADMIN_EMAIL) && (upd.role === 'user' || upd.active === 0)) return res.status(400).json({ error: 'Bu hesabın yönetici yetkisi kaldırılamaz' });
  const keys = Object.keys(upd); if (keys.length) await run(`UPDATE users SET ${keys.map(k => k + ' = ?').join(', ')} WHERE id = ?`, ...keys.map(k => upd[k]), u.id);
  if (upd.active === 0 || upd.pass) await run('DELETE FROM sessions WHERE user_id = ?', u.id);
  SESS.clear();
  const nu = pub(await one('SELECT * FROM users WHERE id = ?', u.id)); broadcast({ type: 'user', user: nu }); res.json({ user: nu });
}));

app.post('/api/users/:id/approve', json('10kb'), wrap(auth), isAdmin, wrap(async (req, res) => {
  const u = await one('SELECT * FROM users WHERE id = ?', req.params.id); if (!u) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  const role = req.body.role === 'admin' ? 'admin' : 'user';
  await run("UPDATE users SET status = 'active', active = 1, role = ?, approved_by = ?, approved_at = ? WHERE id = ?", role, req.user.id, now(), u.id);
  if (req.body.perms !== undefined) await run('UPDATE users SET perms = ? WHERE id = ?', permsIn(req.body.perms), u.id);
  if (req.body.location_id !== undefined) await run('UPDATE users SET location_id = ? WHERE id = ?', req.body.location_id && await one('SELECT 1 x FROM locations WHERE id = ?', req.body.location_id) ? req.body.location_id : null, u.id);
  SESS.clear();
  const nu = await one('SELECT * FROM users WHERE id = ?', u.id); broadcast({ type: 'user', user: pub(nu) }); res.json({ user: pub(nu) });
  if (nu.email) sendMail({ to: nu.email, subject: `${appName()} · hesabınız onaylandı`, text: 'Hesabınız onaylandı. E-postanız ve şifrenizle giriş yapabilirsiniz.',
    html: mailLayout('Hesabınız onaylandı 🎉', `<p>Merhaba ${esc(nu.name)},</p><p>Hesabınız <b>${esc(req.user.name)}</b> tarafından onaylandı. E-posta adresiniz ve kayıt olurken belirlediğiniz şifreyle giriş yapabilirsiniz.</p>${kv([['E-posta', nu.email], ['Yetki', role === 'admin' ? 'Yönetici' : 'Kullanıcı']])}`, baseUrl() ? { url: baseUrl(), label: 'Giriş yap' } : null) });
}));
app.post('/api/users/:id/reject', wrap(auth), isAdmin, wrap(async (req, res) => {
  const u = await one('SELECT * FROM users WHERE id = ?', req.params.id); if (!u) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (u.id === req.user.id || (u.email || '').toLowerCase() === ADMIN_EMAIL) return res.status(400).json({ error: 'Bu hesap reddedilemez' });
  await run("UPDATE users SET status = 'rejected', active = 0 WHERE id = ?", u.id); await run('DELETE FROM sessions WHERE user_id = ?', u.id); SESS.clear();
  const nu = await one('SELECT * FROM users WHERE id = ?', u.id); broadcast({ type: 'user', user: pub(nu), adminOnly: true }); res.json({ user: pub(nu) });
}));
app.delete('/api/users/:id', wrap(auth), isAdmin, wrap(async (req, res) => {
  const u = await one('SELECT * FROM users WHERE id = ?', req.params.id); if (!u) return res.status(404).json({ error: 'Kullanıcı bulunamadı' });
  if (u.status === 'active') return res.status(400).json({ error: 'Etkin hesap silinemez; önce devre dışı bırakın.' });
  if (u.id === req.user.id) return res.status(400).json({ error: 'Kendi hesabınızı silemezsiniz' });
  await tx(async () => { await run('DELETE FROM sessions WHERE user_id = ?', u.id); await run('DELETE FROM tokens WHERE user_id = ?', u.id); await run('DELETE FROM users WHERE id = ?', u.id); }); broadcast({ type: 'user-removed', id: u.id, adminOnly: true }); res.json({ ok: true });
}));

/* ---- lokasyonlar ---- */
const LOC_KINDS = new Set(['depo', 'magaza', 'raf', 'bolge', 'arac', 'diger']);
app.get('/api/locations', wrap(auth), wrap(async (req, res) => res.json({ locations: await locationRows() })));
app.post('/api/locations', json('20kb'), wrap(auth), need('katalog', 'sayim_yonet'), wrap(async (req, res) => {
  const name = str(req.body.name, 100); if (!name) return res.status(400).json({ error: 'Lokasyon adı gerekli' });
  if (await one('SELECT 1 x FROM locations WHERE lower(name) = lower(?)', name)) return res.status(409).json({ error: 'Bu adla bir lokasyon zaten var' });
  const id = newId();
  await run('INSERT INTO locations(id, name, code, kind, address, note, active, created_at, created_by) VALUES(?,?,?,?,?,?,1,?,?)', id, name, str(req.body.code, 40) || null,
    LOC_KINDS.has(req.body.kind) ? req.body.kind : 'depo', str(req.body.address, 300) || null, str(req.body.note, 1000) || null, now(), req.user.id);
  broadcast({ type: 'locations' }); res.json({ id });
}));
app.patch('/api/locations/:id', json('20kb'), wrap(auth), need('katalog', 'sayim_yonet'), wrap(async (req, res) => {
  const l = await one('SELECT * FROM locations WHERE id = ?', req.params.id); if (!l) return res.status(404).json({ error: 'Lokasyon bulunamadı' });
  const b = req.body; const upd = {};
  if (b.name !== undefined) { upd.name = str(b.name, 100); if (!upd.name) return res.status(400).json({ error: 'Lokasyon adı gerekli' }); if (await one('SELECT 1 x FROM locations WHERE lower(name) = lower(?) AND id <> ?', upd.name, l.id)) return res.status(409).json({ error: 'Bu adla bir lokasyon zaten var' }); }
  if (b.code !== undefined) upd.code = str(b.code, 40) || null;
  if (b.kind !== undefined) upd.kind = LOC_KINDS.has(b.kind) ? b.kind : 'depo';
  if (b.address !== undefined) upd.address = str(b.address, 300) || null;
  if (b.note !== undefined) upd.note = str(b.note, 1000) || null;
  if (b.active !== undefined) upd.active = b.active ? 1 : 0;
  const keys = Object.keys(upd); if (keys.length) await run(`UPDATE locations SET ${keys.map(k => k + ' = ?').join(', ')} WHERE id = ?`, ...keys.map(k => upd[k]), l.id);
  broadcast({ type: 'locations' }); res.json({ ok: true });
}));
app.delete('/api/locations/:id', wrap(auth), isAdmin, wrap(async (req, res) => {
  const used = (await one('SELECT (SELECT COUNT(*) FROM counts WHERE location_id = ?) + (SELECT COUNT(*) FROM tickets WHERE location_id = ?) n', req.params.id, req.params.id)).n;
  if (used) return res.status(409).json({ error: 'Bu lokasyonda sayım veya kayıt var; silmek yerine pasife alın.' });
  await run('DELETE FROM locations WHERE id = ?', req.params.id); broadcast({ type: 'locations' }); res.json({ ok: true });
}));

/* ---- ürün kataloğu ---- */
const prodOut = p => p && ({ id: p.id, barcode: p.barcode, code: p.code || '', name: p.name || '', unit: p.unit || 'Adet', category: p.category || '', price: p.price ?? null, updated_at: p.updated_at });
app.get('/api/products', wrap(auth), wrap(async (req, res) => {
  const q = str(req.query.q, 100); const lim = Math.min(200, Math.max(1, num(req.query.limit, 100))); const off = Math.max(0, num(req.query.offset, 0));
  const like = `%${q}%`;
  const rows = q ? await all('SELECT * FROM products WHERE barcode LIKE ? OR name LIKE ? OR code LIKE ? ORDER BY name COLLATE NOCASE LIMIT ? OFFSET ?', like, like, like, lim, off)
    : await all('SELECT * FROM products ORDER BY updated_at DESC LIMIT ? OFFSET ?', lim, off);
  const total = q ? (await one('SELECT COUNT(*) n FROM products WHERE barcode LIKE ? OR name LIKE ? OR code LIKE ?', like, like, like)).n : (await one('SELECT COUNT(*) n FROM products')).n;
  res.json({ products: rows.map(prodOut), total });
}));
app.get('/api/products/barcode/:code', wrap(auth), wrap(async (req, res) => { const c = normCode(req.params.code); res.json({ product: prodOut(await one('SELECT * FROM products WHERE barcode = ?', c) || (isItemCode(c) ? await one('SELECT * FROM products WHERE upper(code) = ? ORDER BY updated_at DESC', trUpper(c)) : null)) }); }));
/* sayım ekranı için katalog özeti: [barkod, madde kodu, ad] */
app.get('/api/products/all', wrap(auth), wrap(async (req, res) => res.json({ rows: (await all('SELECT barcode, code, name, price FROM products')).map(p => [p.barcode, p.code || '', p.name || '', p.price ?? null]), at: now() })));
/* fiyat: "10.795", "10.795,50", "10795TL" gibi yazımları sayıya çevirir */
function parsePrice(v) { if (v === undefined || v === null || v === '') return null; if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? round3(v) : null; let t = String(v).replace(/[^\d.,]/g, ''); if (!t) return null; if (/,\d{1,2}$/.test(t)) t = t.replace(/\./g, '').replace(',', '.'); else if (/\.\d{3}(\.|$)/.test(t)) t = t.replace(/\./g, ''); else t = t.replace(/,/g, ''); const n = Number(t); return Number.isFinite(n) && n >= 0 && n < 1e9 ? round3(n) : null; }
/* madde koduyla açılmış ürünün (barkod yerine kod) gerçek barkodu gelince tüm kayıtları yeni barkoda taşı */
async function rekeyBarcode(oldB, newB) {
  await tx(async () => {
    for (const t of ['count_items', 'count_expected']) {
      for (const r of await all(`SELECT * FROM ${t} WHERE barcode = ?`, oldB)) {
        const dup = await one(`SELECT id, qty FROM ${t} WHERE count_id = ? AND barcode = ?`, r.count_id, newB);
        if (dup) { await run(`UPDATE ${t} SET qty = ? WHERE id = ?`, round3(Number(dup.qty) + Number(r.qty)), dup.id); await run(`DELETE FROM ${t} WHERE id = ?`, r.id); }
        else await run(`UPDATE ${t} SET barcode = ? WHERE id = ?`, newB, r.id);
      }
    }
    for (const t of ['count_log', 'stock_moves', 'delivery_items', 'receipt_items', 'tickets']) await run(`UPDATE ${t} SET barcode = ? WHERE barcode = ?`, newB, oldB);
    await run('UPDATE products SET barcode = ?, updated_at = ? WHERE barcode = ?', newB, now(), oldB);
  });
  broadcast({ type: 'products' });
}
async function upsertProduct({ barcode, name, code, unit, category, price }, overwrite = true) {
  barcode = normCode(barcode); if (!barcode) return null;
  const ex = await one('SELECT * FROM products WHERE barcode = ?', barcode); const t = now();
  if (ex) {
    const n = { name: str(name, 200), code: trUpper(str(code, 60)), unit: str(unit, 20), category: str(category, 80) };
    const pick = (k) => (n[k] && (overwrite || !ex[k]) ? n[k] : ex[k]);
    const pr = parsePrice(price); const newPrice = pr != null && (overwrite || ex.price == null) ? pr : ex.price;
    await run('UPDATE products SET name = ?, code = ?, unit = ?, category = ?, price = ?, updated_at = ? WHERE id = ?', pick('name') || '', pick('code') || null, pick('unit') || 'Adet', pick('category') || null, newPrice ?? null, t, ex.id);
    return await one('SELECT * FROM products WHERE id = ?', ex.id);
  }
  const C = trUpper(str(code, 60));
  if (C && C !== barcode) { const ph = await one('SELECT * FROM products WHERE upper(code) = ? AND upper(barcode) = ?', C, C); if (ph) { await rekeyBarcode(ph.barcode, barcode); return await upsertProduct({ barcode, name, code, unit, category, price }, overwrite); } }
  const id = newId();
  await run('INSERT INTO products(id, barcode, code, name, unit, category, price, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)', id, barcode, trUpper(str(code, 60)) || null, str(name, 200), str(unit, 20) || 'Adet', str(category, 80) || null, parsePrice(price), t, t);
  return await one('SELECT * FROM products WHERE id = ?', id);
}
app.post('/api/products', json('20kb'), wrap(auth), need('katalog', 'sayim', 'malkabul'), wrap(async (req, res) => {
  if (!normCode(req.body.barcode)) return res.status(400).json({ error: 'Barkod gerekli' });
  const p = await upsertProduct(req.body, true);
  // açık sayımlarda adı boş kalan satırları da güncelle
  if (p.name) { const r = await run("UPDATE count_items SET name = ?, code = COALESCE(code, ?), unit = ? WHERE barcode = ? AND (name = '' OR name IS NULL) AND count_id IN (SELECT id FROM counts WHERE status = 'acik')", p.name, p.code, p.unit, p.barcode); if (r.changes) broadcast({ type: 'product', product: prodOut(p) }); }
  res.json({ product: prodOut(p) });
}));
app.delete('/api/products/:id', wrap(auth), isAdmin, wrap(async (req, res) => { await run('DELETE FROM products WHERE id = ?', req.params.id); res.json({ ok: true }); }));
/* Excel'den ürün içe aktarma: sütun adları esnek okunur */
const HEAD = {
  barcode: /^(barkod|barcode|ean|gtin|barkod ?no|barkod numarası)$/,
  name: /^(ürün|ürün adı|urun|urun adi|ad|adı|name|ürün ismi|malzeme|malzeme adı|açıklama|stok adı)$/,
  code: /^(kod|ürün kodu|urun kodu|stok kodu|code|sku|madde kodu|malzeme kodu)$/,
  unit: /^(birim|unit|ölçü birimi)$/,
  category: /^(kategori|category|grup|ürün grubu)$/,
  price: /^(fiyat|satış fiyatı|satis fiyati|birim fiyat|price|nakit fiyat|tutar)$/,
};
/* ---- stok / envanter aktarımı (yönetici): Excel'deki ürünler adetleriyle, lokasyon başına tamamlanmış bir sayım olarak girilir ---- */
const IMP_HEAD = { barcode: HEAD.barcode, code: HEAD.code, name: HEAD.name, qty: /^(miktar|stok|stok miktarı|adet|qty|quantity|envanter|envanter toplam|envanter toplamı|mevcut|mevcut stok|toplam)$/, loc: /^(lokasyon|mağaza|mağaza adı|magaza|magaza adi|depo|şube|location)$/, price: HEAD.price, unit: HEAD.unit, category: HEAD.category };
async function parseStockImport(buf, defLoc) {
  let rows; try { const wb = XLSX.read(buf, { type: 'buffer' }); rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: '' }); } catch { throw Object.assign(new Error('Dosya okunamadı. Excel (.xlsx) ya da CSV yükleyin.'), { status: 400 }); }
  const low = x => String(x).trim().toLocaleLowerCase('tr-TR');
  const hi = rows.findIndex(r => r.some(x => IMP_HEAD.qty.test(low(x))) && r.some(x => IMP_HEAD.barcode.test(low(x)) || IMP_HEAD.code.test(low(x))));
  if (hi < 0) throw Object.assign(new Error('Başlık satırında "Madde Kodu" (ya da "Barkod") ve "Adet" sütunları bulunamadı.'), { status: 400 });
  const map = {}; rows[hi].forEach((x, i) => { const h = low(x); for (const k in IMP_HEAD) if (map[k] === undefined && IMP_HEAD[k].test(h)) map[k] = i; });
  const groups = new Map(); const problems = []; let dupRows = 0, lastLoc = '';
  for (let i = hi + 1; i < rows.length; i++) {
    const r = rows[i]; const code = map.code !== undefined ? trUpper(normCode(r[map.code])) : ''; let bc = map.barcode !== undefined ? normCode(r[map.barcode]) : '';
    if (!code && !bc) continue;
    // sayı hücresi olduğu gibi; yazı ise Türkçe biçim (1.234,5)
    const qv = r[map.qty]; const q = typeof qv === 'number' ? qv : num(String(qv).replace(/\s/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.'), NaN);
    if (!Number.isFinite(q)) { problems.push(`Satır ${i + 1}: adet okunamadı (${code || bc})`); continue; }
    const ln = map.loc !== undefined ? String(r[map.loc] || '').trim() : ''; if (ln) lastLoc = ln;
    const locName = defLoc || ln || lastLoc || ''; // ekranda lokasyon seçildiyse hepsi oraya
    if (!bc && code) { const p = await one('SELECT barcode FROM products WHERE upper(code) = ?', code); bc = p ? p.barcode : code; }
    const g = groups.get(locName) || new Map(); groups.set(locName, g);
    const cur = g.get(bc); if (cur) { dupRows++; cur.qty = round3(cur.qty + q); continue; }
    g.set(bc, { barcode: bc, code: code || null, name: map.name !== undefined ? str(r[map.name], 200) : '', qty: q, price: map.price !== undefined ? parsePrice(r[map.price]) : null, unit: map.unit !== undefined ? str(r[map.unit], 20) : '', category: map.category !== undefined ? str(r[map.category], 80) : '' });
  }
  return { groups, problems, dupRows, hasLocCol: map.loc !== undefined };
}
async function stockImport(user, buf, { location, dry, name } = {}) {
  const req = { user, query: { name } };
  const defLoc = location ? await one('SELECT * FROM locations WHERE id = ?', String(location)) : null;
  const { groups, problems, dupRows } = await parseStockImport(buf, defLoc ? defLoc.name : '');
  const locs = []; let total = 0, rowsN = 0, newProducts = 0;
  for (const [name, g] of groups) {
    const ex = name ? (await all('SELECT * FROM locations')).find(l => trUpper(l.name).trim() === trUpper(name).trim()) : defLoc;
    let qty = 0; for (const it of g.values()) { qty += it.qty; if (!await one('SELECT 1 x FROM products WHERE barcode = ?', it.barcode)) newProducts++; }
    locs.push({ name: name || (defLoc ? defLoc.name : ''), exists: !!ex, location_id: ex ? ex.id : null, rows: g.size, qty: round3(qty) }); total += qty; rowsN += g.size;
  }
  if (!rowsN) throw Object.assign(new Error('Dosyada aktarılacak ürün bulunamadı'), { status: 400 });
  if (locs.some(l => !l.name)) { const first = await one('SELECT * FROM locations WHERE active = 1 ORDER BY created_at LIMIT 1'); if (!first) throw Object.assign(new Error('Dosyada lokasyon sütunu yok: önce bir lokasyon açın ya da aktarılacak lokasyonu seçin'), { status: 400 }); return stockImport(user, buf, { location: first.id, dry, name }); }
  const summary = { rows: rowsN, totalQty: round3(total), newProducts, locations: locs, dupRows, problems: problems.slice(0, 50), problemCount: problems.length };
  if (dry) return { dry: true, ...summary };
  const t = now(); const created = [];
  await tx(async () => {
    for (const [name, g] of groups) {
      let loc = locs.find(l => l.name === (name || (defLoc ? defLoc.name : '')));
      let lid = loc.location_id;
      if (!lid) { lid = newId(); await run('INSERT INTO locations(id, name, kind, active, created_at, created_by) VALUES(?,?,?,1,?,?)', lid, loc.name, /ma[gğ]aza/i.test(loc.name) ? 'magaza' : 'depo', t, req.user.id); loc.location_id = lid; }
      for (const it of g.values()) await upsertProduct({ barcode: it.barcode, code: it.code, name: it.name, price: it.price, unit: it.unit, category: it.category }, false);
      const id = newId(); const no = (await one('SELECT COALESCE(MAX(no), 0) + 1 n FROM counts')).n;
      const title = str(req.query.name, 120) || `Envanter aktarımı · ${loc.name} · ${trDayOf(t)}`;
      await run('INSERT INTO counts(id, no, name, location_id, status, note, created_by, created_at, updated_at, closed_at, closed_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)', id, no, title, lid, 'tamamlandi', 'Excel’den aktarıldı', req.user.id, t, t, t, req.user.id);
      for (const it of g.values()) {
        const p = await one('SELECT * FROM products WHERE barcode = ?', it.barcode);
        await run('INSERT INTO count_items(id, count_id, barcode, code, name, unit, qty, scans, first_at, updated_at, last_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)', newId(), id, it.barcode, (p && p.code) || it.code, (p && p.name) || it.name || '', it.unit || (p && p.unit) || 'Adet', it.qty, 0, t, t, req.user.name);
      }
      created.push({ id, no, name: title, location: loc.name, rows: g.size });
    }
  });
  broadcast({ type: 'products' }); broadcast({ type: 'locations' });
  return { ok: true, ...summary, counts: created };
}
app.post('/api/admin/stock-import', wrap(auth), isAdmin, express.raw({ type: () => true, limit: '20mb' }), wrap(async (req, res) => {
  try { res.json(await stockImport(req.user, req.body, { location: req.query.location, dry: req.query.dry === '1', name: req.query.name })); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
app.post('/api/products/import', wrap(auth), need('katalog'), express.raw({ type: () => true, limit: '15mb' }), wrap(async (req, res) => {
  let rows;
  try { const wb = XLSX.read(req.body, { type: 'buffer' }); rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' }); }
  catch { return res.status(400).json({ error: 'Dosya okunamadı. Excel (.xlsx, .xls) veya CSV yükleyin.' }); }
  const lowc = c => String(c).trim().toLocaleLowerCase('tr-TR');
  let hi = rows.findIndex(r => r.some(c => HEAD.barcode.test(lowc(c)) || HEAD.code.test(lowc(c))));
  if (hi < 0) return res.status(400).json({ error: 'Başlık satırında "Barkod" ya da "Madde Kodu / Ürün Kodu" sütunu bulunamadı.' });
  // adet sütunu da varsa ürünler adetleriyle stoğa aktarılır (yönetici)
  if (rows[hi].some(c => IMP_HEAD.qty.test(lowc(c)))) {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Dosyada adet sütunu var: adetli aktarımı yalnızca yönetici yapabilir.' });
    try { const r = await stockImport(req.user, req.body, {}); return res.json({ added: r.newProducts, updated: r.rows - r.newProducts, skipped: r.problemCount, stock: r }); }
    catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  }
  const map = {}; rows[hi].forEach((c, i) => { const h = String(c).trim().toLocaleLowerCase('tr-TR'); for (const k in HEAD) if (map[k] === undefined && HEAD[k].test(h)) map[k] = i; });
  let added = 0, updated = 0, skipped = 0;
  await tx(async () => {
    for (const r of rows.slice(hi + 1)) {
      let bc = map.barcode !== undefined ? normCode(r[map.barcode]) : '';
      const cd = map.code !== undefined ? trUpper(normCode(r[map.code])) : '';
      if (!bc && cd) { const p = await one('SELECT barcode FROM products WHERE upper(code) = ?', cd); bc = p ? p.barcode : cd; } // barkodsuz ürün madde koduyla açılır
      if (!bc) { skipped++; continue; }
      const ex = await one('SELECT 1 x FROM products WHERE barcode = ?', bc);
      await upsertProduct({ barcode: bc, name: r[map.name], code: r[map.code], unit: r[map.unit], category: r[map.category], price: map.price !== undefined ? r[map.price] : undefined }, true);
      ex ? updated++ : added++;
    }
  });
  broadcast({ type: 'products' });
  res.json({ added, updated, skipped });
}));

/* ---- sayımlar ---- */
const itemOut = i => ({ id: i.id, barcode: i.barcode, name: i.name || '', code: i.code || '', unit: i.unit || 'Adet', qty: round3(i.qty), scans: i.scans, first_at: i.first_at, updated_at: i.updated_at, last_by: i.last_by });
async function countOut(id) { return (await countSummary('WHERE c.id = ?', id))[0] || null; }
async function touchCount(id) { await run('UPDATE counts SET updated_at = ? WHERE id = ?', now(), id); }
/* kör sayımı süren lokasyonlar (yönetici dışındakilere stok gösterilmez) */
async function blindLocs(user) { if (user.role === 'admin') return []; return (await all("SELECT DISTINCT location_id FROM counts WHERE blind = 1 AND status = 'acik' AND location_id IS NOT NULL")).map(r => r.location_id); }
async function snapshotExpected(c, user) {
  const t = now();
  for (const r of (await stockRows(c.location_id)).rows) {
    if (!r.qty && !r.counted && !r.inn && !r.out) continue;
    await run('INSERT INTO count_expected(count_id, barcode, code, name, qty, price, uploaded_at, uploaded_by) VALUES(?,?,?,?,?,?,?,?)', c.id, r.barcode, r.code || null, r.name || null, r.qty, r.price ?? null, t, user.id);
  }
}
/* ---- bölgeler: sayım raf/koridor gibi parçalara bölünür, kişiye atanır ---- */
async function zoneRows(countId) {
  return (await all(`SELECT z.*, u.name user_name,
      (SELECT COUNT(DISTINCT g.barcode) FROM count_log g WHERE g.count_id = z.count_id AND g.zone_id = z.id AND g.kind = 'scan' AND g.undone = 0) \`lines\`,
      (SELECT COALESCE(SUM(g.delta),0) FROM count_log g WHERE g.count_id = z.count_id AND g.zone_id = z.id AND g.kind = 'scan' AND g.undone = 0) qty,
      (SELECT MAX(g.at) FROM count_log g WHERE g.count_id = z.count_id AND g.zone_id = z.id AND g.undone = 0) last_at
    FROM count_zones z LEFT JOIN users u ON u.id = z.user_id WHERE z.count_id = ? ORDER BY z.sort, z.created_at`, countId)).map(z => ({ ...z, lines: Number(z.lines), qty: round3(Number(z.qty)) }));
}
/* "A1-A10", "Raf 1-5" gibi aralıkları açar; virgül ya da satırla ayrılır */
function zoneNames(v) {
  const out = [];
  for (const raw of String(v || '').split(/[\n,;]+/)) {
    const t = raw.trim(); if (!t) continue;
    const m = t.match(/^(.*?)(\d+)\s*[-–]\s*(?:\1)?(\d+)$/);
    if (m && +m[3] >= +m[2] && +m[3] - +m[2] < 200) { for (let i = +m[2]; i <= +m[3]; i++) out.push((m[1] + i).slice(0, 60)); } else out.push(t.slice(0, 60));
  }
  return [...new Set(out)].slice(0, 300);
}
async function addZones(countId, names, userId) {
  const list = zoneNames(names); let sort = Number((await one('SELECT COALESCE(MAX(sort), 0) m FROM count_zones WHERE count_id = ?', countId)).m);
  for (const n of list) { if (await one('SELECT 1 x FROM count_zones WHERE count_id = ? AND name = ?', countId, n)) continue; await run('INSERT INTO count_zones(id, count_id, name, user_id, status, sort, created_at) VALUES(?,?,?,?,?,?,?)', newId(), countId, n, userId || null, 'acik', ++sort, now()); }
  return list.length;
}
const zonesChanged = async countId => broadcast({ type: 'zones', countId, zones: await zoneRows(countId) });
app.get('/api/counts/:id/zones', wrap(auth), wrap(async (req, res) => res.json({ zones: await zoneRows(req.params.id) })));
app.post('/api/counts/:id/zones', json('20kb'), wrap(auth), need('sayim_yonet'), wrap(async (req, res) => {
  const c = await one('SELECT id FROM counts WHERE id = ?', req.params.id); if (!c) return res.status(404).json({ error: 'Sayım bulunamadı' });
  const uid = req.body.user_id && await one("SELECT id FROM users WHERE id = ? AND status = 'active'", req.body.user_id) ? req.body.user_id : null;
  if (!await addZones(c.id, req.body.names, uid)) return res.status(400).json({ error: 'Bölge adı yazın (örn. A1-A10 ya da Raf 1, Raf 2)' });
  await zonesChanged(c.id); res.json({ zones: await zoneRows(c.id) });
}));
app.patch('/api/counts/:id/zones/:zid', json('10kb'), wrap(auth), wrap(async (req, res) => {
  const z = await one('SELECT * FROM count_zones WHERE id = ? AND count_id = ?', req.params.zid, req.params.id); if (!z) return res.status(404).json({ error: 'Bölge bulunamadı' });
  const mgr = can(req.user, 'sayim_yonet'); const b = req.body; const upd = {};
  if (b.name !== undefined || b.user_id !== undefined) {
    if (!mgr) return res.status(403).json({ error: 'Bölgeyi yalnızca sayım sorumlusu düzenleyebilir' });
    if (b.name !== undefined) { upd.name = str(b.name, 60); if (!upd.name) return res.status(400).json({ error: 'Ad boş olamaz' }); }
    if (b.user_id !== undefined) upd.user_id = b.user_id && await one("SELECT id FROM users WHERE id = ? AND status = 'active'", b.user_id) ? b.user_id : null;
  }
  if (b.status !== undefined) {
    if (!mgr && !(z.user_id === req.user.id || (!z.user_id && can(req.user, 'sayim')))) return res.status(403).json({ error: 'Bu bölge size atanmamış' });
    upd.status = b.status === 'tamam' ? 'tamam' : 'acik'; upd.done_at = upd.status === 'tamam' ? now() : null; upd.done_by = upd.status === 'tamam' ? req.user.id : null;
  }
  const keys = Object.keys(upd); if (keys.length) await run(`UPDATE count_zones SET ${keys.map(k => k + ' = ?').join(', ')} WHERE id = ?`, ...keys.map(k => upd[k]), z.id);
  await zonesChanged(z.count_id); res.json({ zones: await zoneRows(z.count_id) });
}));
app.delete('/api/counts/:id/zones/:zid', wrap(auth), need('sayim_yonet'), wrap(async (req, res) => {
  const z = await one('SELECT * FROM count_zones WHERE id = ? AND count_id = ?', req.params.zid, req.params.id); if (!z) return res.status(404).json({ error: 'Bölge bulunamadı' });
  await tx(async () => { await run('UPDATE count_log SET zone_id = NULL WHERE count_id = ? AND zone_id = ?', z.count_id, z.id); await run('DELETE FROM count_zones WHERE id = ?', z.id); });
  await zonesChanged(z.count_id); res.json({ zones: await zoneRows(z.count_id) });
}));

/* ---- ürün geçmişi: bir ürünün tüm hareketleri ---- */
app.get('/api/products/history/:code', wrap(auth), need('rapor'), wrap(async (req, res) => {
  let bc = normCode(req.params.code); if (!bc) return res.status(400).json({ error: 'Barkod gerekli' });
  if (isItemCode(bc) && !await one('SELECT 1 x FROM products WHERE barcode = ?', bc)) { const p = await one('SELECT barcode FROM products WHERE upper(code) = ?', trUpper(bc)); if (p) bc = p.barcode; }
  const p = await one('SELECT * FROM products WHERE barcode = ?', bc);
  const hidden = await blindLocs(req.user); const stock = [];
  for (const l of await all('SELECT id, name FROM locations WHERE active = 1 ORDER BY name')) { const s = await stockOfIn(l.id, bc); if (s.has) stock.push({ location_id: l.id, location_name: l.name, qty: hidden.includes(l.id) ? null : s.qty, counted: s.counted }); }
  const ev = [];
  for (const r of await all(`SELECT g.count_id, g.user_id, g.kind, COUNT(*) n, SUM(g.delta) q, MIN(g.at) f, MAX(g.at) l, c.no, c.name cname, lo.name lname, u.name uname
      FROM count_log g JOIN counts c ON c.id = g.count_id LEFT JOIN locations lo ON lo.id = c.location_id LEFT JOIN users u ON u.id = g.user_id
      WHERE g.barcode = ? AND g.undone = 0 GROUP BY g.count_id, g.user_id, g.kind, c.no, c.name, lo.name, u.name ORDER BY MAX(g.at) DESC LIMIT 200`, bc))
    ev.push({ type: r.kind === 'scan' ? 'scan' : r.kind === 'edit' ? 'edit' : 'remove', at: Number(r.l), from: Number(r.f), n: Number(r.n), qty: round3(Number(r.q)), user: r.uname || '', ref: `#${r.no} ${r.cname}`, count_id: r.count_id, location: r.lname || '' });
  for (const r of await all(`SELECT c.id, c.no, c.name, c.closed_at, lo.name lname, u.name uname, i.qty FROM count_items i JOIN counts c ON c.id = i.count_id LEFT JOIN locations lo ON lo.id = c.location_id LEFT JOIN users u ON u.id = c.closed_by
      WHERE i.barcode = ? AND c.status = 'tamamlandi' ORDER BY c.closed_at DESC LIMIT 100`, bc))
    ev.push({ type: 'close', at: Number(r.closed_at), qty: round3(r.qty), user: r.uname || '', ref: `#${r.no} ${r.name}`, count_id: r.id, location: r.lname || '' });
  for (const r of await all(`SELECT d.id, d.no, d.at, d.customer, u.name uname, lo.name lname, i.qty FROM delivery_items i JOIN deliveries d ON d.id = i.delivery_id LEFT JOIN users u ON u.id = d.user_id LEFT JOIN locations lo ON lo.id = COALESCE(i.location_id, d.location_id)
      WHERE i.barcode = ? AND d.status = 'tamam' ORDER BY d.at DESC LIMIT 200`, bc))
    ev.push({ type: 'deliver', at: Number(r.at), qty: -round3(r.qty), user: r.uname || '', ref: `Teslim #${r.no}${r.customer ? ' · ' + r.customer : ''}`, location: r.lname || '' });
  for (const r of await all(`SELECT rc.id, rc.no, rc.at, rc.supplier, u.name uname, lo.name lname, i.qty FROM receipt_items i JOIN receipts rc ON rc.id = i.receipt_id LEFT JOIN users u ON u.id = rc.user_id LEFT JOIN locations lo ON lo.id = COALESCE(i.location_id, rc.location_id)
      WHERE i.barcode = ? ORDER BY rc.at DESC LIMIT 200`, bc))
    ev.push({ type: 'receive', at: Number(r.at), qty: round3(r.qty), user: r.uname || '', ref: `Mal kabul #${r.no}${r.supplier ? ' · ' + r.supplier : ''}`, location: r.lname || '' });
  ev.sort((a, b) => b.at - a.at);
  res.json({ barcode: bc, product: prodOut(p), stock, total: round3(stock.reduce((a, s) => a + (s.qty || 0), 0)), events: ev.slice(0, 400) });
}));
app.get('/api/counts', wrap(auth), wrap(async (req, res) => {
  const st = req.query.status; const loc = req.query.location;
  const w = []; const p = [];
  if (st === 'acik' || st === 'tamamlandi') { w.push('c.status = ?'); p.push(st); }
  if (loc && validId(loc)) { w.push('c.location_id = ?'); p.push(loc); }
  res.json({ counts: await countSummary(w.length ? 'WHERE ' + w.join(' AND ') : '', ...p) });
}));
app.post('/api/counts', json('20kb'), wrap(auth), need('sayim_yonet'), wrap(async (req, res) => {
  const loc = req.body.location_id ? await one('SELECT * FROM locations WHERE id = ?', req.body.location_id) : null;
  if (!loc) return res.status(400).json({ error: 'Lokasyon seçin' });
  // internetsiz telefonda açılan sayım: aynı kimlikle ikinci kez gelirse yenisi açılmaz
  const cid = str(req.body.cid, 60) || null;
  if (cid) { const ex = await one('SELECT id FROM counts WHERE cid = ?', cid); if (ex) return res.json({ count: await countOut(ex.id), dup: true }); }
  const no = (await one('SELECT COALESCE(MAX(no), 0) + 1 n FROM counts')).n;
  const name = str(req.body.name, 120) || `${loc.name} sayımı · ${new Intl.DateTimeFormat('tr-TR', { timeZone: 'Europe/Istanbul', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date())}`;
  const id = newId(); const t = now(); const at = Number(req.body.at); const created = at && at < t && at > t - 14 * 864e5 ? at : t;
  await run('INSERT INTO counts(id, no, name, location_id, status, note, created_by, created_at, updated_at, blind, cid) VALUES(?,?,?,?,?,?,?,?,?,?,?)', id, no, name, loc.id, 'acik', str(req.body.note, 1000) || null, req.user.id, created, t, req.body.blind ? 1 : 0, cid);
  if (req.body.zones) await addZones(id, req.body.zones, null);
  const c = await countOut(id); broadcast({ type: 'count', count: c }); res.json({ count: c });
}));
app.get('/api/counts/:id', wrap(auth), wrap(async (req, res) => {
  const c = await countOut(req.params.id); if (!c) return res.status(404).json({ error: 'Sayım bulunamadı' });
  res.json({ count: c, zones: await zoneRows(c.id), items: (await all('SELECT * FROM count_items WHERE count_id = ? ORDER BY updated_at DESC', c.id)).map(itemOut), at: now() });
}));
/* değişenleri getir (canlı akış çalışmazsa yedek yoklama) */
app.get('/api/counts/:id/changes', wrap(auth), wrap(async (req, res) => {
  const since = num(req.query.since, 0); const c = await countOut(req.params.id); if (!c) return res.status(404).json({ error: 'Sayım bulunamadı' });
  const t = now();
  res.json({ count: c, zones: await zoneRows(c.id), items: (await all('SELECT * FROM count_items WHERE count_id = ? AND updated_at >= ?', c.id, since - 2000)).map(itemOut), ids: (await all('SELECT id FROM count_items WHERE count_id = ?', c.id)).map(r => r.id), at: t });
}));
async function openCountOr(res, id) {
  const c = await one('SELECT * FROM counts WHERE id = ?', id);
  if (!c) { res.status(404).json({ error: 'Sayım bulunamadı' }); return null; }
  if (c.status !== 'acik') { res.status(409).json({ error: 'Bu sayım kapatılmış. Değişiklik için önce yeniden açılmalı.' }); return null; }
  return c;
}
/* okutma: aynı barkod varsa miktar üstüne eklenir */
async function applyScan(c, user, { barcode, qty, cid, name, code, zone_id }) {
  barcode = normCode(barcode); if (!barcode) throw Object.assign(new Error('Barkod boş'), { status: 400 });
  if (isItemCode(barcode) && !await one('SELECT 1 x FROM products WHERE barcode = ?', barcode)) { const byCode = await one('SELECT barcode FROM products WHERE upper(code) = ? ORDER BY updated_at DESC', trUpper(barcode)); if (byCode) barcode = byCode.barcode; }
  const d = round3(num(qty, 1)); if (!d || Math.abs(d) > 1e6) throw Object.assign(new Error('Miktar geçersiz'), { status: 400 });
  cid = cid ? str(cid, 60) : null;
  return await tx(async () => {
    if (cid) { const dup = await one('SELECT 1 x FROM count_log WHERE count_id = ? AND cid = ?', c.id, cid); if (dup) return { dup: true, item: itemOut(await one('SELECT * FROM count_items WHERE count_id = ? AND barcode = ?', c.id, barcode) || { qty: 0 }) }; }
    let p = await one('SELECT * FROM products WHERE barcode = ?', barcode);
    if ((name || code) && (!p || !p.name || !p.code)) p = await upsertProduct({ barcode, name, code: code ? trUpper(code) : '' }, false);
    const t = now();
    await run(`INSERT INTO count_items(id, count_id, barcode, name, code, unit, qty, scans, first_at, updated_at, last_by) VALUES(?,?,?,?,?,?,?,1,?,?,?)
         ON CONFLICT(count_id, barcode) DO UPDATE SET qty = qty + excluded.qty, scans = scans + 1, updated_at = excluded.updated_at, last_by = excluded.last_by,
         name = CASE WHEN count_items.name = '' THEN excluded.name ELSE count_items.name END, code = COALESCE(count_items.code, excluded.code)`,
      newId(), c.id, barcode, (p && p.name) || '', (p && p.code) || null, (p && p.unit) || 'Adet', d, t, t, user.name);
    const zone = zone_id && validId(zone_id) && await one('SELECT id FROM count_zones WHERE id = ? AND count_id = ?', zone_id, c.id) ? zone_id : null;
    await run('INSERT INTO count_log(count_id, barcode, delta, kind, user_id, at, cid, zone_id) VALUES(?,?,?,?,?,?,?,?)', c.id, barcode, d, 'scan', user.id, t, cid, zone);
    await touchCount(c.id);
    const it = await one('SELECT * FROM count_items WHERE count_id = ? AND barcode = ?', c.id, barcode);
    return { item: itemOut(it), known: !!(p && p.name), product: prodOut(p) };
  });
}
app.post('/api/counts/:id/scan', json('20kb'), wrap(auth), need('sayim'), wrap(async (req, res) => {
  const c = await openCountOr(res, req.params.id); if (!c) return;
  try {
    const r = await applyScan(c, req.user, req.body);
    if (!r.dup) broadcast({ type: 'count-item', countId: c.id, item: r.item, by: req.user.id });
    res.json(r);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
/* çevrimdışı biriken okutmaları toplu gönder */
app.post('/api/counts/:id/scan-batch', json('500kb'), wrap(auth), need('sayim'), wrap(async (req, res) => {
  const c = await openCountOr(res, req.params.id); if (!c) return;
  const list = Array.isArray(req.body.scans) ? req.body.scans.slice(0, 2000) : [];
  const out = [];
  for (const s of list) { try { const r = await applyScan(c, req.user, s); out.push({ cid: s.cid, ok: true, item: r.item }); if (!r.dup) broadcast({ type: 'count-item', countId: c.id, item: r.item, by: req.user.id }); } catch (e) { out.push({ cid: s.cid, ok: false, error: e.message }); } }
  res.json({ results: out });
}));
/* satır miktarını elle değiştir */
app.patch('/api/counts/:id/items/:itemId', json('10kb'), wrap(auth), need('sayim'), wrap(async (req, res) => {
  const c = await openCountOr(res, req.params.id); if (!c) return;
  const it = await one('SELECT * FROM count_items WHERE id = ? AND count_id = ?', req.params.itemId, c.id); if (!it) return res.status(404).json({ error: 'Satır bulunamadı' });
  const t = now();
  await tx(async () => {
    if (req.body.qty !== undefined) {
      const q = round3(num(req.body.qty, NaN)); if (!Number.isFinite(q) || q < 0 || q > 1e7) throw Object.assign(new Error('Miktar geçersiz'), { status: 400 });
      if (q !== it.qty) { await run('INSERT INTO count_log(count_id, barcode, delta, kind, user_id, at) VALUES(?,?,?,?,?,?)', c.id, it.barcode, round3(q - it.qty), 'edit', req.user.id, t); await run('UPDATE count_items SET qty = ?, updated_at = ?, last_by = ? WHERE id = ?', q, t, req.user.name, it.id); }
    }
    if (req.body.name !== undefined) { const n = str(req.body.name, 200); await run('UPDATE count_items SET name = ?, updated_at = ? WHERE id = ?', n, t, it.id); if (n) await upsertProduct({ barcode: it.barcode, name: n }, true); }
    await touchCount(c.id);
  });
  const ni = itemOut(await one('SELECT * FROM count_items WHERE id = ?', it.id));
  broadcast({ type: 'count-item', countId: c.id, item: ni, by: req.user.id }); res.json({ item: ni });
}));
app.delete('/api/counts/:id/items/:itemId', wrap(auth), need('sayim'), wrap(async (req, res) => {
  const c = await openCountOr(res, req.params.id); if (!c) return;
  const it = await one('SELECT * FROM count_items WHERE id = ? AND count_id = ?', req.params.itemId, c.id); if (!it) return res.status(404).json({ error: 'Satır bulunamadı' });
  await tx(async () => { await run('INSERT INTO count_log(count_id, barcode, delta, kind, user_id, at) VALUES(?,?,?,?,?,?)', c.id, it.barcode, -it.qty, 'delete', req.user.id, now()); await run('DELETE FROM count_items WHERE id = ?', it.id); await touchCount(c.id); });
  broadcast({ type: 'count-item-removed', countId: c.id, itemId: it.id }); res.json({ ok: true });
}));
/* son okutmamı geri al */
app.post('/api/counts/:id/undo', wrap(auth), need('sayim'), wrap(async (req, res) => {
  const c = await openCountOr(res, req.params.id); if (!c) return;
  const l = await one("SELECT * FROM count_log WHERE count_id = ? AND user_id = ? AND kind = 'scan' AND undone = 0 ORDER BY id DESC LIMIT 1", c.id, req.user.id);
  if (!l) return res.status(404).json({ error: 'Geri alınacak okutma yok' });
  let out;
  await tx(async () => {
    await run('UPDATE count_log SET undone = 1 WHERE id = ?', l.id);
    const it = await one('SELECT * FROM count_items WHERE count_id = ? AND barcode = ?', c.id, l.barcode);
    if (it) {
      const q = round3(it.qty - l.delta);
      if (q <= 0 && it.scans <= 1) { await run('DELETE FROM count_items WHERE id = ?', it.id); out = { removed: it.id }; }
      else { await run('UPDATE count_items SET qty = ?, scans = MAX(scans - 1, 0), updated_at = ? WHERE id = ?', Math.max(q, 0), now(), it.id); out = { item: itemOut(await one('SELECT * FROM count_items WHERE id = ?', it.id)) }; }
    }
    await touchCount(c.id);
  });
  if (out && out.removed) broadcast({ type: 'count-item-removed', countId: c.id, itemId: out.removed });
  else if (out && out.item) broadcast({ type: 'count-item', countId: c.id, item: out.item, by: req.user.id });
  res.json({ ok: true, barcode: l.barcode, delta: l.delta, ...out });
}));
app.patch('/api/counts/:id', json('20kb'), wrap(auth), need('sayim_yonet'), wrap(async (req, res) => {
  const c = await one('SELECT * FROM counts WHERE id = ?', req.params.id); if (!c) return res.status(404).json({ error: 'Sayım bulunamadı' });
  const upd = {};
  if (req.body.name !== undefined) { upd.name = str(req.body.name, 120); if (!upd.name) return res.status(400).json({ error: 'Ad boş olamaz' }); }
  if (req.body.note !== undefined) upd.note = str(req.body.note, 1000) || null;
  const keys = Object.keys(upd); if (keys.length) await run(`UPDATE counts SET ${keys.map(k => k + ' = ?').join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map(k => upd[k]), now(), c.id);
  const co = await countOut(c.id); broadcast({ type: 'count', count: co }); res.json({ count: co });
}));
app.post('/api/counts/:id/close', json('10kb'), wrap(auth), wrap(async (req, res) => {
  const c = await openCountOr(res, req.params.id); if (!c) return;
  if (c.created_by !== req.user.id && !can(req.user, 'sayim_yonet')) return res.status(403).json({ error: 'Sayımı yalnızca başlatan kişi veya sayım sorumlusu kapatabilir' });
  // kör sayım: sayım kapanmadan hemen önceki sistem stoğu "beklenen" olarak kaydedilir (elle Excel yüklenmediyse)
  if (c.blind && c.location_id && !await one('SELECT 1 x FROM count_expected WHERE count_id = ?', c.id)) await snapshotExpected(c, req.user);
  await run("UPDATE counts SET status = 'tamamlandi', closed_at = ?, closed_by = ?, updated_at = ? WHERE id = ?", now(), req.user.id, now(), c.id);
  const co = await countOut(c.id); broadcast({ type: 'count', count: co });
  const vr = c.blind ? await varianceRows(c.id) : null;
  let mail = null;
  if (getSettings().mailOnCountClose === '1' && notifyList().length) mail = await mailCount(c.id, notifyList(), req.user);
  res.json({ count: co, mail, variance: vr ? vr.totals : null });
}));
app.post('/api/counts/:id/reopen', wrap(auth), isAdmin, wrap(async (req, res) => {
  const c = await one('SELECT * FROM counts WHERE id = ?', req.params.id); if (!c) return res.status(404).json({ error: 'Sayım bulunamadı' });
  await run("UPDATE counts SET status = 'acik', closed_at = NULL, closed_by = NULL, updated_at = ? WHERE id = ?", now(), c.id);
  const co = await countOut(c.id); broadcast({ type: 'count', count: co }); res.json({ count: co });
}));
app.delete('/api/counts/:id', wrap(auth), isAdmin, wrap(async (req, res) => {
  await tx(async () => { for (const t of ['count_items', 'count_log', 'count_expected', 'count_zones']) await run(`DELETE FROM ${t} WHERE count_id = ?`, req.params.id); await run('DELETE FROM counts WHERE id = ?', req.params.id); }); broadcast({ type: 'count-removed', countId: req.params.id }); res.json({ ok: true });
}));

/* ---- Excel ---- */
function sheet(aoa, widths) { const ws = XLSX.utils.aoa_to_sheet(aoa); if (widths) ws['!cols'] = widths.map(w => ({ wch: w })); return ws; }
async function countWorkbook(id) {
  const c = await countOut(id); if (!c) return null;
  const items = await all('SELECT i.*, p.price FROM count_items i LEFT JOIN products p ON p.barcode = i.barcode WHERE i.count_id = ? AND i.qty <> 0 ORDER BY i.name COLLATE NOCASE, i.barcode', id);
  const closerName = c.closed_by ? ((await one('SELECT name FROM users WHERE id = ?', c.closed_by)) || {}).name || '' : '';
  const wb = XLSX.utils.book_new();
  const head = [
    [appName() + ' · Sayım Raporu'], [],
    ['Sayım No', c.no], ['Sayım', c.name], ['Lokasyon', c.location_name || ''], ['Durum', c.status === 'acik' ? 'Devam ediyor' : 'Tamamlandı'],
    ['Başlatan', c.created_by_name || ''], ['Başlangıç', trTime(c.created_at)], ['Bitiş', c.closed_at ? trTime(c.closed_at) : ''], ['Kapatan', closerName],
    ['Ürün çeşidi', items.length], ['Toplam miktar', round3(items.reduce((a, i) => a + i.qty, 0))], ['Toplam tutar (TL)', round3(items.reduce((a, i) => a + (i.price != null ? i.qty * i.price : 0), 0))], ...(c.note ? [['Not', c.note]] : []), [],
    ['Sıra', 'Barkod', 'Ürün Kodu', 'Ürün Adı', 'Birim', 'Miktar', 'Fiyat', 'Tutar (TL)', 'Okutma Sayısı', 'Son Okutan', 'Son Okutma'],
  ];
  items.forEach((i, n) => head.push([n + 1, i.barcode, i.code || '', i.name || '(Tanımsız ürün)', i.unit || 'Adet', round3(i.qty), i.price ?? '', i.price != null ? round3(i.qty * i.price) : '', i.scans, i.last_by || '', trTime(i.updated_at)]));
  XLSX.utils.book_append_sheet(wb, sheet(head, [8, 18, 14, 42, 8, 10, 13, 18, 18]), 'Sayım');
  const logs = await all(`SELECT l.*, u.name uname, COALESCE(i.name, p.name, '') pname FROM count_log l LEFT JOIN users u ON u.id = l.user_id
    LEFT JOIN count_items i ON i.count_id = l.count_id AND i.barcode = l.barcode LEFT JOIN products p ON p.barcode = l.barcode WHERE l.count_id = ? ORDER BY l.id`, id);
  const KIND = { scan: 'Okutma', edit: 'Elle düzeltme', delete: 'Satır silme' };
  XLSX.utils.book_append_sheet(wb, sheet([['Zaman', 'Barkod', 'Ürün', 'Miktar', 'İşlem', 'Kullanıcı'], ...logs.map(l => [trTime(l.at), l.barcode, l.pname, round3(l.delta), (KIND[l.kind] || l.kind) + (l.undone ? ' (geri alındı)' : ''), l.uname || ''])], [18, 18, 40, 10, 22, 18]), 'Hareketler');
  const zones = await zoneRows(id);
  if (zones.length) {
    const zl = [['Bölge', 'Sorumlu', 'Durum', 'Bitiş', 'Çeşit', 'Okutulan miktar'], ...zones.map(z => [z.name, z.user_name || '', z.status === 'tamam' ? 'Tamamlandı' : 'Devam ediyor', z.done_at ? trTime(z.done_at) : '', z.lines, z.qty]), [], ['Bölge', 'Barkod', 'Ürün', 'Miktar']];
    for (const r of await all(`SELECT z.name zname, g.barcode, COALESCE(p.name, '') pname, SUM(g.delta) q FROM count_log g JOIN count_zones z ON z.id = g.zone_id LEFT JOIN products p ON p.barcode = g.barcode
        WHERE g.count_id = ? AND g.kind = 'scan' AND g.undone = 0 GROUP BY z.name, z.sort, g.barcode, p.name ORDER BY z.sort, p.name`, id)) zl.push([r.zname, r.barcode, r.pname, round3(Number(r.q))]);
    XLSX.utils.book_append_sheet(wb, sheet(zl, [16, 18, 40, 12, 10, 14]), 'Bölgeler');
  }
  if (c.blind && c.status !== 'acik') { const v = await varianceRows(id); if (v) { const vl = [['Durum', 'Barkod', 'Madde Kodu', 'Ürün', 'Sistem', 'Sayılan', 'Fark', 'Fark (TL)']]; for (const r of v.rows) vl.push([r.diff === 0 ? 'Tamam' : r.diff < 0 ? 'Eksik' : 'Fazla', r.barcode, r.code, r.name, r.expected, r.counted, r.diff, r.amount ?? '']); XLSX.utils.book_append_sheet(wb, sheet(vl, [8, 16, 12, 40, 10, 10, 10, 12]), 'Fark Raporu'); } }
  return { c, items, buf: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), filename: `sayim-${c.no}-${slug(c.location_name || c.name)}-${fileDay(c.closed_at || c.created_at)}.xlsx` };
}
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
function sendXlsx(res, buf, filename) {
  res.setHeader('Content-Type', XLSX_MIME);
  res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/[^\w.-]/g, '_')}"`);
  res.setHeader('Cache-Control', 'no-store'); res.end(buf);
}
app.get('/api/counts/:id/excel', wrap(auth), need('rapor', 'sayim_yonet'), wrap(async (req, res) => { const w = await countWorkbook(req.params.id); if (!w) return res.status(404).json({ error: 'Sayım bulunamadı' }); sendXlsx(res, w.buf, w.filename); }));
async function mailCount(id, to, user) {
  const w = await countWorkbook(id); if (!w) return { ok: false };
  const c = w.c; const total = round3(w.items.reduce((a, i) => a + i.qty, 0));
  const top = w.items.slice().sort((a, b) => b.qty - a.qty).slice(0, 10);
  const html = mailLayout(`Sayım ${c.status === 'acik' ? 'raporu' : 'tamamlandı'}: ${c.name}`,
    kv([['Sayım No', '#' + c.no], ['Lokasyon', c.location_name || ''], ['Durum', c.status === 'acik' ? 'Devam ediyor' : 'Tamamlandı'], ['Başlangıç', trTime(c.created_at)], ['Bitiş', c.closed_at ? trTime(c.closed_at) : ''], ['Ürün çeşidi', w.items.length], ['Toplam miktar', total], ['Gönderen', user ? user.name : '']])
    + (top.length ? `<p style="margin:18px 0 6px;font-weight:700">En çok sayılan ürünler</p><table style="border-collapse:collapse;width:100%;font-size:13px">${top.map(i => `<tr><td style="padding:5px 0;border-bottom:1px solid #E3EAE8">${esc(i.name || '(Tanımsız)')}<br><span style="color:#8A9997;font-family:monospace">${esc(i.barcode)}</span></td><td style="padding:5px 0;border-bottom:1px solid #E3EAE8;text-align:right;font-weight:700">${round3(i.qty)}</td></tr>`).join('')}</table>` : '')
    + '<p style="color:#5A6B68;font-size:13px;margin-top:16px">Tüm satırlar ve okutma hareketleri ekteki Excel dosyasındadır.</p>',
    baseUrl() ? { url: `${baseUrl()}/#/sayim/${c.id}`, label: 'Sayımı aç' } : null);
  return sendMail({ to, subject: `Sayım #${c.no} · ${c.location_name || ''} · ${w.items.length} çeşit / ${total} adet`, html, text: `${c.name}: ${w.items.length} çeşit, toplam ${total}. Excel ektedir.`, attachments: [{ filename: w.filename, content: w.buf, contentType: XLSX_MIME }] });
}
app.post('/api/counts/:id/mail', json('10kb'), wrap(auth), need('rapor', 'sayim_yonet'), wrap(async (req, res) => {
  if (!mailEnabled()) return res.status(400).json({ error: 'E-posta gönderimi ayarlanmamış (sunucuda SMTP veya Bird ayarı yok).' });
  const extra = String(req.body.to || '').split(/[\s,;]+/).map(s => s.trim()).filter(validEmail);
  const to = extra.length ? extra : notifyList();
  if (!to.length) return res.status(400).json({ error: 'Alıcı yok. Adres yazın ya da Ayarlar’dan bildirim adreslerini girin.' });
  const r = await mailCount(req.params.id, to, req.user);
  if (!r.ok) return res.status(502).json({ error: 'E-posta gönderilemedi: ' + (r.error || r.reason) });
  res.json({ ok: true, to: r.to });
}));
app.get('/api/excel/counts', wrap(auth), need('rapor'), wrap(async (req, res) => {
  const counts = await countSummary(); const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet([['No', 'Sayım', 'Lokasyon', 'Durum', 'Başlatan', 'Başlangıç', 'Bitiş', 'Ürün Çeşidi', 'Toplam Miktar'],
    ...counts.map(c => [c.no, c.name, c.location_name || '', c.status === 'acik' ? 'Devam ediyor' : 'Tamamlandı', c.created_by_name || '', trTime(c.created_at), trTime(c.closed_at), c.lines, round3(c.total)])], [6, 36, 22, 14, 18, 18, 18, 12, 14]), 'Sayımlar');
  const rows = await all(`SELECT c.no, c.name cname, l.name lname, i.* FROM count_items i JOIN counts c ON c.id = i.count_id LEFT JOIN locations l ON l.id = c.location_id WHERE i.qty <> 0 ORDER BY c.no DESC, i.name COLLATE NOCASE`);
  XLSX.utils.book_append_sheet(wb, sheet([['Sayım No', 'Sayım', 'Lokasyon', 'Barkod', 'Ürün Kodu', 'Ürün Adı', 'Birim', 'Miktar', 'Son Okutma'], ...rows.map(r => [r.no, r.cname, r.lname || '', r.barcode, r.code || '', r.name || '', r.unit || '', round3(r.qty), trTime(r.updated_at)])], [9, 30, 20, 18, 14, 40, 8, 10, 18]), 'Tüm Satırlar');
  // lokasyon bazında son tamamlanan sayımların toplamı
  const last = await all(`SELECT l.name lname, i.barcode, MAX(i.name) name, MAX(i.code) code, SUM(i.qty) qty FROM count_items i JOIN counts c ON c.id = i.count_id JOIN locations l ON l.id = c.location_id
    WHERE c.id IN (SELECT id FROM counts c2 WHERE c2.status = 'tamamlandi' AND c2.closed_at = (SELECT MAX(closed_at) FROM counts c3 WHERE c3.location_id = c2.location_id AND c3.status = 'tamamlandi'))
    GROUP BY l.name, i.barcode HAVING SUM(i.qty) <> 0 ORDER BY l.name, name`);
  XLSX.utils.book_append_sheet(wb, sheet([['Lokasyon', 'Barkod', 'Ürün Kodu', 'Ürün Adı', 'Son Sayılan Miktar'], ...last.map(r => [r.lname, r.barcode, r.code || '', r.name || '', round3(r.qty)])], [22, 18, 14, 40, 16]), 'Lokasyon Stok');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `sayimlar-${fileDay()}.xlsx`);
}));
app.get('/api/excel/products', wrap(auth), need('rapor', 'katalog'), wrap(async (req, res) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet([['Barkod', 'Ürün Kodu', 'Ürün Adı', 'Birim', 'Kategori', 'Fiyat'], ...(await all('SELECT * FROM products ORDER BY name COLLATE NOCASE')).map(p => [p.barcode, p.code || '', p.name || '', p.unit || '', p.category || '', p.price ?? ''])], [18, 14, 44, 8, 18, 12]), 'Ürünler');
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
const T_FAULT = { magaza: 'Mağaza arızası', musteri: 'Müşteri arızası' };
const faultIn = (kind, v) => (kind === 'ariza' ? (T_FAULT[v] ? v : 'musteri') : null);
async function ticketRows(where = '', ...p) {
  return (await all(`SELECT t.*, (SELECT d.no FROM deliveries d WHERE d.id = t.delivery_id) delivery_no, l.name location_name, cu.name created_by_name, au.name assigned_name,
    (SELECT COUNT(*) FROM files f WHERE f.ticket_id = t.id) files, (SELECT COUNT(*) FROM ticket_events e WHERE e.ticket_id = t.id AND e.kind = 'comment') comments
    FROM tickets t LEFT JOIN locations l ON l.id = t.location_id LEFT JOIN users cu ON cu.id = t.created_by LEFT JOIN users au ON au.id = t.assigned_to ${where}
    ORDER BY CASE t.status WHEN 'acik' THEN 0 WHEN 'islemde' THEN 1 WHEN 'beklemede' THEN 2 ELSE 3 END, CASE t.priority WHEN 'acil' THEN 0 WHEN 'yuksek' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, t.created_at DESC`, ...p)).map(t => ({ ...t, code: tCode(t) }));
}
const ticketOut = async id => (await ticketRows('WHERE t.id = ?', id))[0] || null;
const tCode = t => `${t.kind === 'ariza' ? 'ARZ' : 'TLP'}-${String(t.no).padStart(5, '0')}`;
const parseTCode = c => { const m = String(c || '').trim().toUpperCase().match(/^(ARZ|TLP)[-\s]?0*(\d{1,9})$/); return m ? { kind: m[1] === 'ARZ' ? 'ariza' : 'talep', no: Number(m[2]) } : null; };
const tLabel = t => `${T_KIND[t.kind]} #${t.no}`;
function ticketMailRows(t) {
  return kv([['Kayıt', tLabel(t)], ['Başlık', t.title], ['Durum', T_STATUS[t.status]], ['Öncelik', T_PRIO[t.priority]], ['Lokasyon', t.location_name || ''],
    ['Ürün', [t.product_name, t.barcode].filter(Boolean).join(' · ')], ['Miktar', t.qty ?? ''], ['Açan', t.created_by_name || ''], ['Sorumlu', t.assigned_name || ''], ['Tarih', trTime(t.created_at)]])
    + (t.description ? `<p style="margin:14px 0 0;padding:12px;background:#F5F8F7;border-radius:8px;white-space:pre-wrap">${esc(t.description)}</p>` : '');
}
const ticketCta = t => (baseUrl() ? { url: `${baseUrl()}/#/kayit/${t.id}`, label: 'Kaydı aç' } : null);
async function userEmail(id) { const u = id && await one('SELECT email, active FROM users WHERE id = ?', id); return u && u.active && u.email ? u.email : null; }
app.get('/api/tickets/code/:code', wrap(auth), need('teslim', 'ariza'), wrap(async (req, res) => {
  const c = parseTCode(req.params.code); if (!c) return res.status(400).json({ error: 'Arıza kodu geçersiz (örn. ARZ-00012)' });
  const t = (await ticketRows('WHERE t.kind = ? AND t.no = ?', c.kind, c.no))[0]; if (!t) return res.status(404).json({ error: `${req.params.code.toUpperCase()} kodlu kayıt bulunamadı` });
  res.json({ ticket: t });
}));
app.get('/api/tickets', wrap(auth), need('ariza'), wrap(async (req, res) => {
  const w = []; const p = [];
  if (T_KIND[req.query.kind]) { w.push('t.kind = ?'); p.push(req.query.kind); }
  if (T_FAULT[req.query.ftype]) { w.push('t.fault_type = ?'); p.push(req.query.ftype); }
  if (req.query.status === 'aktif') w.push("t.status IN ('acik','islemde','beklemede')");
  else if (req.query.status === 'kapali') w.push("t.status IN ('tamamlandi','iptal')");
  if (req.query.location && validId(req.query.location)) { w.push('t.location_id = ?'); p.push(req.query.location); }
  if (req.query.mine === '1') { w.push('(t.created_by = ? OR t.assigned_to = ?)'); p.push(req.user.id, req.user.id); }
  res.json({ tickets: await ticketRows(w.length ? 'WHERE ' + w.join(' AND ') : '', ...p) });
}));
app.post('/api/tickets', json('50kb'), wrap(auth), need('ariza'), wrap(async (req, res) => {
  const b = req.body; const kind = T_KIND[b.kind] ? b.kind : null; if (!kind) return res.status(400).json({ error: 'Kayıt türü seçin (arıza / talep)' });
  const title = str(b.title, 160); if (!title) return res.status(400).json({ error: 'Başlık gerekli' });
  const loc = b.location_id ? await one('SELECT id FROM locations WHERE id = ?', b.location_id) : null;
  const assignee = b.assigned_to ? await one('SELECT id FROM users WHERE id = ? AND active = 1', b.assigned_to) : null;
  const id = newId(); const t = now(); const no = (await one('SELECT COALESCE(MAX(no), 0) + 1 n FROM tickets WHERE kind = ?', kind)).n;
  let pname = str(b.product_name, 200); const bc = normCode(b.barcode);
  if (bc && !pname) { const p = await one('SELECT name FROM products WHERE barcode = ?', bc); if (p) pname = p.name; }
  await run(`INSERT INTO tickets(id, no, kind, title, description, location_id, barcode, product_name, qty, priority, status, created_by, assigned_to, created_at, updated_at, customer_name, customer_phone, fault_type)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, no, kind, title, str(b.description, 5000) || null, loc ? loc.id : null, bc || null, pname || null,
  b.qty !== undefined && b.qty !== '' && b.qty !== null ? num(b.qty, null) : null, T_PRIO[b.priority] ? b.priority : 'normal', 'acik', req.user.id, assignee ? assignee.id : null, t, t,
  str(b.customer_name, 120) || null, str(b.customer_phone, 30) || null, faultIn(kind, b.fault_type));
  await run('INSERT INTO ticket_events(ticket_id, user_id, kind, text, at) VALUES(?,?,?,?,?)', id, req.user.id, 'create', null, t);
  const tk = await ticketOut(id); broadcast({ type: 'ticket', ticket: tk });
  res.json({ ticket: tk });
  if (getSettings().mailOnTicket === '1') {
    const to = [...notifyList(), await userEmail(tk.assigned_to)].filter(Boolean);
    if (to.length) sendMail({ to, subject: `Yeni ${T_KIND[kind].toLocaleLowerCase('tr-TR')} kaydı #${no}: ${title}${tk.location_name ? ' · ' + tk.location_name : ''}`, html: mailLayout(`Yeni ${T_KIND[kind].toLocaleLowerCase('tr-TR')} kaydı`, ticketMailRows(tk), ticketCta(tk)), text: `${tLabel(tk)}: ${title}` });
  }
}));
app.get('/api/tickets/:id', wrap(auth), need('ariza'), wrap(async (req, res) => {
  const t = await ticketOut(req.params.id); if (!t) return res.status(404).json({ error: 'Kayıt bulunamadı' });
  res.json({ ticket: t,
    events: await all('SELECT e.*, u.name user_name FROM ticket_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.ticket_id = ? ORDER BY e.id', t.id),
    files: await all('SELECT id, mime, name, size, created_at FROM files WHERE ticket_id = ? ORDER BY created_at', t.id) });
}));
app.patch('/api/tickets/:id', json('50kb'), wrap(auth), need('ariza'), wrap(async (req, res) => {
  const old = await one('SELECT * FROM tickets WHERE id = ?', req.params.id); if (!old) return res.status(404).json({ error: 'Kayıt bulunamadı' });
  const b = req.body; const upd = {}; const evs = [];
  if (b.status !== undefined && T_STATUS[b.status] && b.status !== old.status) { upd.status = b.status; upd.closed_at = ['tamamlandi', 'iptal'].includes(b.status) ? now() : null; evs.push(['status', `${T_STATUS[old.status]} → ${T_STATUS[b.status]}`]); }
  if (b.priority !== undefined && T_PRIO[b.priority] && b.priority !== old.priority) { upd.priority = b.priority; evs.push(['change', `Öncelik: ${T_PRIO[b.priority]}`]); }
  if (b.assigned_to !== undefined && (b.assigned_to || null) !== old.assigned_to) {
    const a = b.assigned_to ? await one('SELECT * FROM users WHERE id = ? AND active = 1', b.assigned_to) : null; upd.assigned_to = a ? a.id : null; evs.push(['change', a ? `Sorumlu: ${a.name}` : 'Sorumlu kaldırıldı']);
  }
  for (const k of ['customer_name', 'customer_phone']) if (b[k] !== undefined) upd[k] = str(b[k], 120) || null;
  if (b.fault_type !== undefined && old.kind === 'ariza' && T_FAULT[b.fault_type] && b.fault_type !== old.fault_type) { upd.fault_type = b.fault_type; evs.push(['change', `Tür: ${T_FAULT[b.fault_type]}`]); }
  for (const k of ['title', 'description', 'product_name']) if (b[k] !== undefined) { const v = str(b[k], k === 'description' ? 5000 : 200); if (k === 'title' && !v) return res.status(400).json({ error: 'Başlık boş olamaz' }); if ((v || null) !== old[k]) { upd[k] = v || null; } }
  if (b.barcode !== undefined) upd.barcode = normCode(b.barcode) || null;
  if (b.qty !== undefined) upd.qty = b.qty === '' || b.qty === null ? null : num(b.qty, null);
  if (b.location_id !== undefined) { const l = b.location_id ? await one('SELECT id, name FROM locations WHERE id = ?', b.location_id) : null; if ((l ? l.id : null) !== old.location_id) { upd.location_id = l ? l.id : null; evs.push(['change', l ? `Lokasyon: ${l.name}` : 'Lokasyon kaldırıldı']); } }
  const keys = Object.keys(upd);
  if (!keys.length) return res.json({ ticket: await ticketOut(old.id) });
  const t = now();
  await tx(async () => {
    await run(`UPDATE tickets SET ${keys.map(k => k + ' = ?').join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map(k => upd[k]), t, old.id);
    for (const [k, text] of evs) await run('INSERT INTO ticket_events(ticket_id, user_id, kind, text, at) VALUES(?,?,?,?,?)', old.id, req.user.id, k, text, t);
    if (!evs.length) await run('INSERT INTO ticket_events(ticket_id, user_id, kind, text, at) VALUES(?,?,?,?,?)', old.id, req.user.id, 'change', 'Kayıt bilgileri düzenlendi', t);
  });
  const tk = await ticketOut(old.id); broadcast({ type: 'ticket', ticket: tk }); res.json({ ticket: tk });
  const s = getSettings();
  if (upd.status && s.mailOnTicketStatus === '1') {
    const to = [await userEmail(tk.created_by), await userEmail(tk.assigned_to), ...notifyList()].filter(e => e && e !== (req.user.email || '').toLowerCase());
    if (to.length) sendMail({ to, subject: `${tLabel(tk)} ${T_STATUS[tk.status].toLocaleLowerCase('tr-TR')}: ${tk.title}`, html: mailLayout(`${tLabel(tk)} durumu: ${T_STATUS[tk.status]}`, `<p><b>${esc(req.user.name)}</b> durumu <b>${esc(T_STATUS[old.status])} → ${esc(T_STATUS[tk.status])}</b> olarak değiştirdi.</p>` + ticketMailRows(tk), ticketCta(tk)), text: `${tLabel(tk)}: ${T_STATUS[tk.status]}` });
  } else if (upd.assigned_to && s.mailOnTicket === '1') {
    const to = await userEmail(upd.assigned_to);
    if (to && upd.assigned_to !== req.user.id) sendMail({ to, subject: `${tLabel(tk)} size atandı: ${tk.title}`, html: mailLayout(`${tLabel(tk)} size atandı`, ticketMailRows(tk), ticketCta(tk)), text: `${tLabel(tk)} size atandı` });
  }
}));
app.post('/api/tickets/:id/comments', json('20kb'), wrap(auth), need('ariza'), wrap(async (req, res) => {
  const t = await one('SELECT * FROM tickets WHERE id = ?', req.params.id); if (!t) return res.status(404).json({ error: 'Kayıt bulunamadı' });
  const text = str(req.body.text, 3000); if (!text) return res.status(400).json({ error: 'Yorum boş' });
  await run('INSERT INTO ticket_events(ticket_id, user_id, kind, text, at) VALUES(?,?,?,?,?)', t.id, req.user.id, 'comment', text, now());
  await run('UPDATE tickets SET updated_at = ? WHERE id = ?', now(), t.id);
  const tk = await ticketOut(t.id); broadcast({ type: 'ticket', ticket: tk, comment: true }); res.json({ ok: true });
  const to = [await userEmail(t.created_by), await userEmail(t.assigned_to)].filter(e => e && e !== (req.user.email || '').toLowerCase());
  if (to.length && getSettings().mailOnTicketStatus === '1') sendMail({ to, subject: `${tLabel(tk)} yeni yorum: ${tk.title}`, html: mailLayout(`${tLabel(tk)} · yeni yorum`, `<p><b>${esc(req.user.name)}</b> yazdı:</p><p style="padding:12px;background:#F5F8F7;border-radius:8px;white-space:pre-wrap">${esc(text)}</p>` + ticketMailRows(tk), ticketCta(tk)), text });
}));
app.delete('/api/tickets/:id', wrap(auth), isAdmin, wrap(async (req, res) => { await tx(async () => { await run('DELETE FROM ticket_events WHERE ticket_id = ?', req.params.id); await run('DELETE FROM files WHERE ticket_id = ?', req.params.id); await run('DELETE FROM tickets WHERE id = ?', req.params.id); }); broadcast({ type: 'ticket-removed', ticketId: req.params.id }); res.json({ ok: true }); }));
app.post('/api/tickets/:id/files', wrap(auth), need('ariza'), express.raw({ type: () => true, limit: MAX_FILE }), wrap(async (req, res) => {
  const t = await one('SELECT id FROM tickets WHERE id = ?', req.params.id); if (!t) return res.status(404).json({ error: 'Kayıt bulunamadı' });
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim();
  if (!IMG_TYPES.has(mime)) return res.status(400).json({ error: 'Yalnızca fotoğraf veya PDF eklenebilir' });
  if (!req.body || !req.body.length) return res.status(400).json({ error: 'Dosya boş' });
  if ((await one('SELECT COUNT(*) n FROM files WHERE ticket_id = ?', t.id)).n >= 12) return res.status(400).json({ error: 'Bir kayda en fazla 12 dosya eklenebilir' });
  const id = newId(); const name = str(decodeURIComponent(String(req.headers['x-file-name'] || '')), 120) || 'dosya';
  await run('INSERT INTO files(id, ticket_id, mime, name, size, data, created_at, created_by) VALUES(?,?,?,?,?,?,?,?)', id, t.id, mime, name, req.body.length, req.body, now(), req.user.id);
  await run('INSERT INTO ticket_events(ticket_id, user_id, kind, text, at) VALUES(?,?,?,?,?)', t.id, req.user.id, 'file', name, now());
  await run('UPDATE tickets SET updated_at = ? WHERE id = ?', now(), t.id);
  broadcast({ type: 'ticket', ticket: await ticketOut(t.id) }); res.json({ id });
}));
app.get('/api/files/:id', wrap(auth), wrap(async (req, res) => {
  const f = await one('SELECT * FROM files WHERE id = ?', req.params.id); if (!f) return res.status(404).end();
  res.setHeader('Content-Type', f.mime); res.setHeader('Cache-Control', 'private, max-age=86400');
  res.setHeader('Content-Disposition', `inline; filename="${String(f.name).replace(/[^\w.-]/g, '_')}"`); res.end(Buffer.from(f.data));
}));
app.delete('/api/files/:id', wrap(auth), wrap(async (req, res) => {
  const f = await one('SELECT id, ticket_id, created_by FROM files WHERE id = ?', req.params.id); if (!f) return res.status(404).json({ error: 'Dosya bulunamadı' });
  if (f.created_by !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: 'Yalnızca ekleyen kişi veya yönetici silebilir' });
  await run('DELETE FROM files WHERE id = ?', f.id); broadcast({ type: 'ticket', ticket: await ticketOut(f.ticket_id) }); res.json({ ok: true });
}));
/* ---- haftalık arıza / talep raporu (pazartesi 00:00 – pazar 24:00, İstanbul) ---- */
function weekStart(ms) { const day = fileDay(ms); const d0 = Date.parse(day + 'T00:00:00+03:00'); const wd = (new Date(d0 + 3 * 3600e3).getUTCDay() + 6) % 7; return d0 - wd * 864e5; }
const hours = ms => Math.round(ms / 36e5 * 10) / 10;
async function ticketWeek(from, to, kind) {
  const kw = T_KIND[kind] ? ' AND t.kind = ?' : T_FAULT[kind] ? ' AND t.fault_type = ?' : ''; const kp = T_KIND[kind] || T_FAULT[kind] ? [kind] : [];
  const opened = await ticketRows('WHERE t.created_at >= ? AND t.created_at < ?' + kw, from, to, ...kp);
  const closed = await ticketRows("WHERE t.closed_at >= ? AND t.closed_at < ? AND t.status IN ('tamamlandi','iptal')" + kw, from, to, ...kp);
  const openNow = await ticketRows("WHERE t.status IN ('acik','islemde','beklemede') AND t.created_at < ?" + kw, to, ...kp);
  const done = closed.filter(t => t.status === 'tamamlandi');
  const res = done.map(t => t.closed_at - t.created_at).filter(x => x >= 0).sort((a, b) => a - b);
  const group = (key, name) => { const m = new Map(); const add = (t, f) => { const k = t[key] || ''; const r = m.get(k) || { name: name(t) || '—', opened: 0, closed: 0, open: 0 }; r[f]++; m.set(k, r); };
    opened.forEach(t => add(t, 'opened')); closed.forEach(t => add(t, 'closed')); openNow.forEach(t => add(t, 'open'));
    return [...m.values()].sort((a, b) => b.opened + b.open - (a.opened + a.open)); };
  const days = []; for (let i = 0; i < 7; i++) { const a = from + i * 864e5, b = a + 864e5; days.push({ day: fileDay(a), opened: opened.filter(t => t.created_at >= a && t.created_at < b).length, closed: closed.filter(t => t.closed_at >= a && t.closed_at < b).length }); }
  const prod = new Map(); for (const t of opened) { if (t.kind !== 'ariza') continue; const k = t.barcode || t.product_name; if (!k) continue; const r = prod.get(k) || { name: t.product_name || t.barcode, barcode: t.barcode || '', n: 0 }; r.n++; prod.set(k, r); }
  const t0 = now();
  return {
    from, to, kind: kind || '',
    totals: { opened: opened.length, openedAriza: opened.filter(t => t.kind === 'ariza').length, openedTalep: opened.filter(t => t.kind === 'talep').length,
      openedMagaza: opened.filter(t => t.fault_type === 'magaza').length, openedMusteri: opened.filter(t => t.fault_type === 'musteri').length,
      closed: done.length, cancelled: closed.length - done.length, delivered: closed.filter(t => t.delivered_at >= from && t.delivered_at < to).length,
      openNow: openNow.length, overdue: openNow.filter(t => t0 - t.created_at > 7 * 864e5).length, urgent: openNow.filter(t => ['acil', 'yuksek'].includes(t.priority)).length,
      avgHours: res.length ? hours(res.reduce((a, b) => a + b, 0) / res.length) : null, medianHours: res.length ? hours(res[Math.floor(res.length / 2)]) : null },
    days, byType: group('fault_type', t => T_FAULT[t.fault_type] || (t.kind === 'talep' ? 'Talep' : 'Arıza')), byLocation: group('location_id', t => t.location_name), byAssignee: group('assigned_to', t => t.assigned_name || 'Atanmadı'),
    byPriority: Object.keys(T_PRIO).map(k => ({ name: T_PRIO[k], opened: opened.filter(t => t.priority === k).length, open: openNow.filter(t => t.priority === k).length })),
    topProducts: [...prod.values()].sort((a, b) => b.n - a.n).slice(0, 10),
    opened, closed, oldest: openNow.slice().sort((a, b) => a.created_at - b.created_at).slice(0, 30),
  };
}
function weekRange(q) { const f = Number(q.from); const from = f > 0 ? weekStart(f) : weekStart(now()); return { from, to: from + 7 * 864e5 }; }
app.get('/api/ticket-week', wrap(auth), need('ariza', 'rapor'), wrap(async (req, res) => { const { from, to } = weekRange(req.query); res.json(await ticketWeek(from, to, req.query.kind)); }));
async function ticketWeekXlsx(w) {
  const wb = XLSX.utils.book_new(); const T = w.totals; const per = `${trDayOf(w.from)} – ${trDayOf(w.to - 1)}`;
  XLSX.utils.book_append_sheet(wb, sheet([[`${appName()} · Haftalık arıza ve talep raporu`], [per], [],
    ['Açılan kayıt', T.opened], ['  Arıza', T.openedAriza], ['    Mağaza arızası', T.openedMagaza], ['    Müşteri arızası', T.openedMusteri], ['  Talep', T.openedTalep], ['Tamamlanan', T.closed], ['  Müşteriye teslim edilen', T.delivered], ['İptal', T.cancelled],
    ['Hafta sonunda açık', T.openNow], ['  7 günden eski', T.overdue], ['  Acil / yüksek öncelikli', T.urgent], ['Ortalama çözüm süresi (saat)', T.avgHours ?? ''], ['Ortanca çözüm süresi (saat)', T.medianHours ?? ''], [],
    ['Gün', 'Açılan', 'Kapanan'], ...w.days.map(d => [d.day.split('-').reverse().join('.'), d.opened, d.closed]), [],
    ['Tür', 'Açılan', 'Kapanan', 'Açık'], ...w.byType.map(r => [r.name, r.opened, r.closed, r.open]), [],
    ['Lokasyon', 'Açılan', 'Kapanan', 'Açık'], ...w.byLocation.map(r => [r.name, r.opened, r.closed, r.open]), [],
    ['Sorumlu', 'Açılan', 'Kapanan', 'Açık'], ...w.byAssignee.map(r => [r.name, r.opened, r.closed, r.open]), [],
    ['En çok arıza veren ürün', 'Barkod', 'Kayıt'], ...w.topProducts.map(r => [r.name, r.barcode, r.n])], [34, 16, 12, 10]), 'Özet');
  const rows = list => list.map(t => [t.code, T_FAULT[t.fault_type] || T_KIND[t.kind], t.title, T_STATUS[t.status], T_PRIO[t.priority], t.location_name || '', t.product_name || '', t.barcode || '', t.customer_name || '', t.customer_phone || '', t.created_by_name || '', t.assigned_name || '', trTime(t.created_at), trTime(t.closed_at), t.closed_at ? hours(t.closed_at - t.created_at) : hours(now() - t.created_at), t.delivery_no ? 'Teslim #' + t.delivery_no : '']);
  const head = ['Kod', 'Tür', 'Başlık', 'Durum', 'Öncelik', 'Lokasyon', 'Ürün', 'Barkod', 'Müşteri', 'Telefon', 'Açan', 'Sorumlu', 'Açılış', 'Kapanış', 'Süre (saat)', 'Teslim'];
  const wid = [11, 15, 34, 11, 9, 18, 28, 15, 18, 13, 15, 15, 17, 17, 10, 11];
  XLSX.utils.book_append_sheet(wb, sheet([head, ...rows(w.opened)], wid), 'Bu hafta açılan');
  XLSX.utils.book_append_sheet(wb, sheet([head, ...rows(w.closed)], wid), 'Bu hafta kapanan');
  XLSX.utils.book_append_sheet(wb, sheet([head, ...rows(w.oldest)], wid), 'Açık kalanlar');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}
function trDayOf(ms) { return fileDay(ms).split('-').reverse().join('.'); }
app.get('/api/excel/tickets/weekly', wrap(auth), need('ariza', 'rapor'), wrap(async (req, res) => {
  const { from, to } = weekRange(req.query); sendXlsx(res, await ticketWeekXlsx(await ticketWeek(from, to, req.query.kind)), `ariza-haftalik-${fileDay(from)}.xlsx`);
}));
/* her pazartesi 08:30: geçen haftanın raporu bildirim listesine (e-posta açıksa) */
let weekMailBusy = false;
setInterval(async () => {
  if (weekMailBusy || !mailEnabled() || getSettings().mailWeeklyTickets === '0' || !notifyList().length) return;
  try {
    const t = now(); const ws = weekStart(t); if (t - ws < 8.5 * 36e5) return; const prev = ws - 7 * 864e5;
    if (getSettings().weeklyTicketsSent === String(prev)) return;
    weekMailBusy = true; const w = await ticketWeek(prev, ws); const T = w.totals;
    const html = mailLayout('Haftalık arıza ve talep raporu', kv([['Dönem', `${trDayOf(prev)} – ${trDayOf(ws - 1)}`], ['Açılan', `${T.opened} (${T.openedAriza} arıza, ${T.openedTalep} talep)`], ['Tamamlanan', T.closed], ['Müşteriye teslim', T.delivered], ['Hâlâ açık', `${T.openNow}${T.overdue ? ` (${T.overdue} tanesi 7 günden eski)` : ''}`], ['Ortalama çözüm', T.avgHours != null ? T.avgHours + ' saat' : '—']]) + '<p>Ayrıntılar ekteki Excel dosyasında.</p>', baseUrl() ? { url: baseUrl() + '/#/kayitlar/rapor', label: 'Raporu aç' } : null);
    const m = await sendMail({ to: notifyList(), subject: `${appName()} · haftalık arıza raporu ${trDayOf(prev)} · ${T.opened} açılan, ${T.closed} tamamlanan, ${T.openNow} açık`, html, text: `Haftalık arıza raporu: ${T.opened} açılan, ${T.closed} tamamlanan, ${T.openNow} açık.`,
      attachments: [{ filename: `ariza-haftalik-${fileDay(prev)}.xlsx`, content: await ticketWeekXlsx(w), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }] });
    if (m && m.ok) await setSetting('weeklyTicketsSent', String(prev));
  } catch (e) { console.warn('Haftalık rapor', e.message); } finally { weekMailBusy = false; }
}, 5 * 60e3).unref();
app.get('/api/excel/tickets', wrap(auth), need('ariza', 'rapor'), wrap(async (req, res) => {
  const rows = await ticketRows(T_KIND[req.query.kind] ? 'WHERE t.kind = ?' : '', ...(T_KIND[req.query.kind] ? [req.query.kind] : []));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet([['Tür', 'Kod', 'Başlık', 'Durum', 'Öncelik', 'Lokasyon', 'Ürün', 'Barkod', 'Miktar', 'Açıklama', 'Açan', 'Sorumlu', 'Açılış', 'Kapanış', 'Son Güncelleme'],
    ...rows.map(t => [T_FAULT[t.fault_type] || T_KIND[t.kind], t.code, t.title, T_STATUS[t.status], T_PRIO[t.priority], t.location_name || '', t.product_name || '', t.barcode || '', t.qty ?? '', t.description || '', t.created_by_name || '', t.assigned_name || '', trTime(t.created_at), trTime(t.closed_at), trTime(t.updated_at)])],
  [8, 6, 36, 12, 9, 20, 28, 16, 8, 50, 16, 16, 17, 17, 17]), 'Arıza ve Talepler');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `ariza-talep-${fileDay()}.xlsx`);
}));

/* ---- stok ve elden teslim ----
   Stok = lokasyonun son tamamlanan sayımındaki miktar + o sayımdan sonraki hareketler (elden teslim eksi, iptal artı). */
async function stockRows(locId) {
  const base = await one("SELECT id, closed_at FROM counts WHERE location_id = ? AND status = 'tamamlandi' ORDER BY closed_at DESC LIMIT 1", locId);
  const since = base ? base.closed_at : 0;
  const m = new Map();
  const get = bc => { let r = m.get(bc); if (!r) { r = { barcode: bc, counted: 0, out: 0, inn: 0 }; m.set(bc, r); } return r; };
  if (base) for (const i of await all('SELECT barcode, qty, name, code FROM count_items WHERE count_id = ?', base.id)) { const r = get(i.barcode); r.counted = round3(i.qty); r.name = i.name; r.code = i.code; }
  for (const mv of await all('SELECT barcode, SUM(CASE WHEN qty < 0 THEN -qty ELSE 0 END) o, SUM(CASE WHEN qty > 0 THEN qty ELSE 0 END) i FROM stock_moves WHERE location_id = ? AND at > ? GROUP BY barcode', locId, since)) { const r = get(mv.barcode); r.out = round3(mv.o); r.inn = round3(mv.i); }
  const rows = []; for (const r of m.values()) { const p = await one('SELECT name, code, price FROM products WHERE barcode = ?', r.barcode) || {}; rows.push({ ...r, name: p.name || r.name || '', code: p.code || r.code || '', price: p.price ?? null, qty: round3(r.counted - r.out + r.inn) }); }
  rows.sort((a, b) => (a.name || '~').localeCompare(b.name || '~', 'tr'));
  return { rows, base: base ? { id: base.id, closed_at: base.closed_at, ...(await one('SELECT no, name FROM counts WHERE id = ?', base.id) || {}) } : null };
}
async function stockOfIn(locId, bc) {
  const base = await one("SELECT id, closed_at FROM counts WHERE location_id = ? AND status = 'tamamlandi' ORDER BY closed_at DESC LIMIT 1", locId);
  const counted = base ? ((await one('SELECT qty FROM count_items WHERE count_id = ? AND barcode = ?', base.id, bc) || {}).qty || 0) : 0;
  const mv = await one('SELECT COALESCE(SUM(qty),0) q, COUNT(*) n FROM stock_moves WHERE location_id = ? AND barcode = ? AND at > ?', locId, bc, base ? base.closed_at : 0);
  const inCount = base ? !!(await one('SELECT 1 x FROM count_items WHERE count_id = ? AND barcode = ?', base.id, bc)) : false;
  return { counted: !!base, has: inCount || Number(mv.n) > 0, qty: round3(Number(counted) + Number(mv.q)) };
}
/* lokasyon seçilmeyen işlemlerde ürünün lokasyonu:
   kullanıcının lokasyonu → tek lokasyon varsa o → ürünün kaydı (sayım ya da hareket) olan lokasyonlardan
   teslimde ('out') en çok stoğu olan, mal kabulde ('in') eksiye düşmüş olan (yoksa en çok stoğu olan) → ilk açılan lokasyon.
   Böylece teslim ve mal kabul aynı ürün için hep aynı lokasyonu kullanır, stok ikiye bölünmez. */
async function resolveLoc(user, bc, mode = 'out') {
  const locs = await all('SELECT id FROM locations WHERE active = 1 ORDER BY created_at');
  if (!locs.length) return null; if (locs.length === 1) return locs[0].id;
  const mine = user.location_id && locs.find(l => l.id === user.location_id) ? user.location_id : null;
  const cand = [];
  for (const l of locs) { const s = await stockOfIn(l.id, bc); if (s.has) cand.push({ id: l.id, qty: s.qty }); }
  const at = id => cand.find(c => c.id === id);
  if (mode === 'in') {
    // önce eksiye düşmüş lokasyonu kapat (kullanıcınınki eksideyse o)
    if (mine && at(mine) && at(mine).qty < 0) return mine;
    const neg = cand.filter(c => c.qty < 0).sort((a, b) => a.qty - b.qty); if (neg.length) return neg[0].id;
    if (mine) return mine;
  } else {
    // stoğun olduğu yerden düş (kullanıcınınkinde varsa o)
    if (mine && at(mine) && at(mine).qty > 0) return mine;
    const pos = cand.filter(c => c.qty > 0).sort((a, b) => b.qty - a.qty); if (pos.length) return pos[0].id;
    if (mine) return mine;
  }
  return cand.length ? cand.sort((a, b) => b.qty - a.qty)[0].id : locs[0].id;
}
app.post('/api/stock/lookup', json('100kb'), wrap(auth), need('teslim', 'rapor', 'malkabul'), wrap(async (req, res) => {
  const out = [];
  for (const raw of (Array.isArray(req.body.barcodes) ? req.body.barcodes.slice(0, 300) : [])) {
    let bc = normCode(raw); if (!bc) continue;
    if (isItemCode(bc) && !await one('SELECT 1 x FROM products WHERE barcode = ?', bc)) { const p = await one('SELECT barcode FROM products WHERE upper(code) = ?', trUpper(bc)); if (p) bc = p.barcode; }
    const loc = await resolveLoc(req.user, bc); if (!loc) { out.push({ barcode: raw, qty: null }); continue; }
    const st = await stockOfIn(loc, bc); const l = await one('SELECT name FROM locations WHERE id = ?', loc);
    out.push({ barcode: raw, resolved: bc, location_id: loc, location_name: l ? l.name : '', qty: (await blindLocs(req.user)).includes(loc) ? null : st.qty });
  }
  res.json({ rows: out });
}));
/* tüm lokasyonların toplamı: her ürünün lokasyon dökümüyle */
async function stockAll(skip = []) {
  const m = new Map();
  for (const l of await all('SELECT id, name FROM locations WHERE active = 1 ORDER BY name')) {
    if (skip.includes(l.id)) continue;
    for (const r of (await stockRows(l.id)).rows) {
      let t = m.get(r.barcode); if (!t) { t = { ...r, counted: 0, out: 0, inn: 0, qty: 0, locs: [] }; m.set(r.barcode, t); }
      t.counted = round3(t.counted + r.counted); t.out = round3(t.out + r.out); t.inn = round3(t.inn + r.inn); t.qty = round3(t.qty + r.qty);
      if (r.qty || r.counted || r.out || r.inn) t.locs.push({ name: l.name, qty: r.qty });
    }
  }
  return [...m.values()].sort((a, b) => (a.name || '~').localeCompare(b.name || '~', 'tr'));
}
app.get('/api/stock', wrap(auth), need('rapor'), wrap(async (req, res) => {
  const hidden = await blindLocs(req.user);
  if (req.query.location === 'all') return res.json({ location: { id: 'all', name: 'Tüm lokasyonlar' }, all: true, rows: await stockAll(hidden), hidden: hidden.length, base: null, at: now() });
  if (hidden.includes(String(req.query.location))) return res.status(403).json({ error: 'Bu lokasyonda kör sayım sürüyor; stok sayım bitince görünür.' });
  const loc = await one('SELECT * FROM locations WHERE id = ?', String(req.query.location || '')); if (!loc) return res.status(400).json({ error: 'Lokasyon seçin' });
  res.json({ location: { id: loc.id, name: loc.name }, ...await stockRows(loc.id), at: now() });
}));
async function deliveryRows(where = '', ...p) {
  return (await all(`SELECT d.*, l.name location_name, u.name user_name, (SELECT COUNT(*) FROM delivery_items i WHERE i.delivery_id = d.id) \`lines\`,
    (SELECT COALESCE(SUM(qty),0) FROM delivery_items i WHERE i.delivery_id = d.id) total, tk.kind tkind, tk.no tno, tk.title ticket_title
    FROM deliveries d LEFT JOIN locations l ON l.id = d.location_id LEFT JOIN users u ON u.id = d.user_id LEFT JOIN tickets tk ON tk.id = d.ticket_id ${where} ORDER BY d.at DESC`, ...p))
    .map(d => ({ ...d, ticket_code: d.tno ? tCode({ kind: d.tkind, no: d.tno }) : null }));
}
const deliveryOut = async id => { const d = (await deliveryRows('WHERE d.id = ?', id))[0]; if (!d) return null; d.items = await all('SELECT i.barcode, i.code, i.name, i.qty, l.name location_name FROM delivery_items i LEFT JOIN locations l ON l.id = i.location_id WHERE i.delivery_id = ? ORDER BY i.id', id); return d; };
/* elden teslim: aynı cid ikinci kez gelirse (çevrimdışı tekrar gönderim) yeni kayıt açılmaz */
const resetAt = () => Number(getSettings().resetAt || 0);
const beforeReset = b => resetAt() && Number(b && b.at) && Number(b.at) < resetAt();
async function createDelivery(user, b) {
  if (beforeReset(b)) throw Object.assign(new Error('Sıfırlamadan önceki kayıt, alınmadı'), { status: 410 });
  const cid = str(b.cid, 60) || newId();
  const ex = await one('SELECT id FROM deliveries WHERE cid = ?', cid); if (ex) return { dup: true, delivery: await deliveryOut(ex.id) };
  if (!await one('SELECT 1 x FROM locations WHERE active = 1')) throw Object.assign(new Error('Önce bir lokasyon oluşturun'), { status: 400 });
  const merged = new Map();
  for (const it of Array.isArray(b.items) ? b.items.slice(0, 500) : []) {
    let bc = normCode(it.barcode); if (!bc) continue;
    if (isItemCode(bc) && !await one('SELECT 1 x FROM products WHERE barcode = ?', bc)) { const p = await one('SELECT barcode FROM products WHERE upper(code) = ?', trUpper(bc)); if (p) bc = p.barcode; }
    const q = round3(num(it.qty, 1)); if (!(q > 0) || q > 1e6) continue;
    const cur = merged.get(bc) || { barcode: bc, qty: 0, name: str(it.name, 200), code: str(it.code, 60) }; cur.qty = round3(cur.qty + q); merged.set(bc, cur);
  }
  if (!merged.size) throw Object.assign(new Error('Teslim edilecek ürün yok'), { status: 400 });
  // arıza koduyla teslim: kayıt bir kez teslim edilir
  const tk = b.ticket_id && validId(b.ticket_id) ? await one('SELECT * FROM tickets WHERE id = ?', b.ticket_id) : null;
  if (b.ticket_id && !tk) throw Object.assign(new Error('Arıza kaydı bulunamadı'), { status: 404 });
  if (tk && tk.delivery_id) { const dd = await one('SELECT no FROM deliveries WHERE id = ?', tk.delivery_id); throw Object.assign(new Error(`${tCode(tk)} daha önce teslim edildi${dd ? ' (Teslim #' + dd.no + ')' : ''}`), { status: 409 }); }
  // arıza koduyla teslim stoktan düşmez (mağaza ya da müşteri arızası); talepte isteğe bağlı
  const nostock = (tk && tk.kind === 'ariza') || b.nostock ? 1 : 0;
  const t = now(); let at = Math.round(num(b.at, t));
  if (!(at > t - 30 * 864e5 && at < t + 5 * 60e3)) at = t; // cihaz saati makul değilse sunucu saati
  const offline = at < t - 2 * 60e3 ? 1 : 0; // 2 dakikadan eski: telefonda bekleyip sonradan aktarılmış
  return await tx(async () => {
    const id = newId(); const no = (await one('SELECT COALESCE(MAX(no), 0) + 1 n FROM deliveries')).n;
    for (const it of merged.values()) it.loc = await resolveLoc(user, it.barcode);
    const locs = [...new Set([...merged.values()].map(it => it.loc))];
    await run('INSERT INTO deliveries(id, no, cid, location_id, customer, phone, note, status, user_id, at, synced_at, offline, ticket_id, nostock) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, no, cid, locs.length === 1 ? locs[0] : null, str(b.customer, 120) || (tk && tk.customer_name) || null, str(b.phone, 30) || (tk && tk.customer_phone) || null, str(b.note, 500) || null, 'tamam', user.id, at, t, offline, tk ? tk.id : null, nostock);
    for (const it of merged.values()) {
      const p = await one('SELECT name, code, price FROM products WHERE barcode = ?', it.barcode) || {};
      if (!p.name && it.name) await upsertProduct({ barcode: it.barcode, name: it.name, code: it.code }, false);
      await run('INSERT INTO delivery_items(delivery_id, barcode, code, name, qty, location_id, price) VALUES(?,?,?,?,?,?,?)', id, it.barcode, p.code || it.code || null, p.name || it.name || '', it.qty, it.loc, p.price ?? null);
      // elden teslim stoğu yalnızca azaltır (müşterinin kendi ürünü iade ediliyorsa stoğa dokunulmaz)
      if (!nostock) await run('INSERT INTO stock_moves(location_id, barcode, qty, kind, ref_id, user_id, at, created_at) VALUES(?,?,?,?,?,?,?,?)', it.loc, it.barcode, -it.qty, 'elden_teslim', id, user.id, at, t);
    }
    if (tk) {
      await run("UPDATE tickets SET delivery_id = ?, delivered_at = ?, status = 'tamamlandi', closed_at = COALESCE(closed_at, ?), updated_at = ? WHERE id = ?", id, at, at, t, tk.id);
      await run('INSERT INTO ticket_events(ticket_id, user_id, kind, text, at) VALUES(?,?,?,?,?)', tk.id, user.id, 'status', `Müşteriye teslim edildi · Teslim #${no}${b.customer || tk.customer_name ? ' · teslim alan: ' + (str(b.customer, 120) || tk.customer_name) : ''}`, t);
    }
    return { delivery: await deliveryOut(id), ticket: tk ? await ticketOut(tk.id) : null };
  });
}
app.post('/api/deliveries', json('300kb'), wrap(auth), need('teslim'), wrap(async (req, res) => {
  try { const r = await createDelivery(req.user, req.body); if (!r.dup) { broadcast({ type: 'delivery', delivery: r.delivery }); if (r.ticket) broadcast({ type: 'ticket', ticket: r.ticket }); } res.json(r); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
/* çevrimdışı biriken teslimler toplu */
app.post('/api/deliveries/batch', json('2mb'), wrap(auth), need('teslim'), wrap(async (req, res) => {
  const out = [];
  for (const b of Array.isArray(req.body.deliveries) ? req.body.deliveries.slice(0, 300) : []) {
    try { const r = await createDelivery(req.user, b); out.push({ cid: b.cid, ok: true, id: r.delivery.id, no: r.delivery.no }); if (!r.dup) { broadcast({ type: 'delivery', delivery: r.delivery }); if (r.ticket) broadcast({ type: 'ticket', ticket: r.ticket }); } }
    catch (e) { out.push({ cid: b.cid, ok: false, error: e.message }); }
  }
  res.json({ results: out });
}));
function deliveryFilter(req) {
  const w = []; const p = [];
  const uid = can(req.user, 'rapor') ? (validId(req.query.user || '') ? req.query.user : '') : req.user.id; // kullanıcı yalnız kendi teslimlerini görür
  if (uid) { w.push('d.user_id = ?'); p.push(uid); }
  const from = num(req.query.from, 0), to = num(req.query.to, 0);
  if (from) { w.push('d.at >= ?'); p.push(from); } if (to) { w.push('d.at < ?'); p.push(to); }
  const q = str(req.query.q, 80);
  if (q) { w.push('d.id IN (SELECT delivery_id FROM delivery_items WHERE barcode LIKE ? OR name LIKE ? OR code LIKE ?)'); p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  return [w.length ? 'WHERE ' + w.join(' AND ') : '', p];
}
const withItems = async d => ({ ...d, items: await all('SELECT i.barcode, i.code, i.name, i.qty, i.price, l.name location_name FROM delivery_items i LEFT JOIN locations l ON l.id = i.location_id WHERE i.delivery_id = ? ORDER BY i.id', d.id) });
app.get('/api/deliveries', wrap(auth), wrap(async (req, res) => {
  const [w, p] = deliveryFilter(req);
  res.json({ deliveries: await Promise.all((await deliveryRows(w, ...p)).slice(0, 500).map(withItems)) });
}));
/* kişi bazında: kim hangi üründen ne kadar teslim etti */
async function deliverySummary(w, p) {
  return (await all(`SELECT u.id user_id, u.name user_name, i.barcode, MAX(i.code) code, MAX(i.name) name, SUM(i.qty) qty, SUM(COALESCE(i.price, 0) * i.qty) amount, COUNT(DISTINCT d.id) deliveries
    FROM delivery_items i JOIN deliveries d ON d.id = i.delivery_id LEFT JOIN users u ON u.id = d.user_id ${w ? w + " AND d.status = 'tamam'" : "WHERE d.status = 'tamam'"}
    GROUP BY u.id, i.barcode ORDER BY u.name COLLATE NOCASE, qty DESC`, ...p)).map(r => ({ ...r, qty: round3(r.qty), amount: round3(r.amount || 0) }));
}
app.get('/api/deliveries/summary', wrap(auth), wrap(async (req, res) => { const [w, p] = deliveryFilter(req); res.json({ rows: await deliverySummary(w, p) }); }));
app.get('/api/deliveries/:id', wrap(auth), wrap(async (req, res) => { const d = await deliveryOut(req.params.id); if (!d || (!can(req.user, 'rapor') && d.user_id !== req.user.id && !(d.ticket_id && can(req.user, 'ariza')))) return res.status(404).json({ error: 'Teslim bulunamadı' }); res.json({ delivery: d }); }));
async function deliveriesSheet(rows) {
  const lines = [['Teslim No', 'Tarih', 'Teslim Eden', 'Madde Kodu', 'Ürün', 'Barkod', 'Miktar', 'Fiyat', 'Tutar (TL)', 'Düşülen Lokasyon', 'Müşteri', 'Telefon', 'Not', 'Aktarım']];
  for (const d of rows) for (const i of await all('SELECT i.*, l.name lname FROM delivery_items i LEFT JOIN locations l ON l.id = COALESCE(i.location_id, ?) WHERE i.delivery_id = ? ORDER BY i.id', d.location_id, d.id))
    lines.push([d.no, trTime(d.at), d.user_name || '', i.code || '', i.name || '', i.barcode, round3(i.qty), i.price ?? '', i.price != null ? round3(i.qty * i.price) : '', i.lname || '', d.customer || '', d.phone || '', d.note || '', d.offline ? `Çevrimdışı · ${trTime(d.synced_at)}` : 'Anında']);
  return sheet(lines, [9, 17, 18, 12, 40, 16, 8, 10, 12, 20, 20, 14, 24, 24]);
}
function summarySheet(rows) {
  return sheet([['Teslim Eden', 'Madde Kodu', 'Ürün', 'Barkod', 'Toplam Miktar', 'Tutar (TL)', 'Teslim Sayısı'], ...rows.map(r => [r.user_name || '', r.code || '', r.name || '', r.barcode, r.qty, r.amount || '', r.deliveries])], [18, 12, 40, 16, 12, 12, 12]);
}
app.get('/api/excel/deliveries', wrap(auth), wrap(async (req, res) => {
  const [w, p] = deliveryFilter(req);
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, await deliveriesSheet(await deliveryRows(w, ...p)), 'Elden Teslim');
  XLSX.utils.book_append_sheet(wb, summarySheet(await deliverySummary(w, p)), 'Kişi Bazında');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `elden-teslim-${fileDay()}.xlsx`);
}));
async function stockSheet(locIds) {
  const lines = [['Lokasyon', 'Barkod', 'Madde Kodu', 'Ürün', 'Son Sayım', 'Mal Kabul', 'Elden Teslim', 'Mevcut Stok', 'Fiyat', 'Tutar (TL)']];
  for (const id of locIds) { const l = await one('SELECT id, name FROM locations WHERE id = ?', id); if (!l) continue;
    for (const r of (await stockRows(l.id)).rows) lines.push([l.name, r.barcode, r.code, r.name, r.counted, r.inn, r.out, r.qty, r.price ?? '', r.price != null ? round3(r.qty * r.price) : '']); }
  return sheet(lines, [20, 16, 12, 40, 10, 10, 12, 12, 10, 12]);
}
app.get('/api/excel/stock', wrap(auth), need('rapor'), wrap(async (req, res) => {
  const one_ = req.query.location && validId(req.query.location);
  const ids = one_ ? [req.query.location] : (await all('SELECT id FROM locations WHERE active = 1 ORDER BY name')).map(r => r.id);
  const wb = XLSX.utils.book_new();
  if (!one_) { const lines = [['Barkod', 'Madde Kodu', 'Ürün', 'Mevcut Stok (toplam)', 'Lokasyon dökümü', 'Fiyat', 'Tutar (TL)']];
    for (const r of await stockAll()) lines.push([r.barcode, r.code, r.name, r.qty, r.locs.map(x => `${x.name}: ${x.qty}`).join(' · '), r.price ?? '', r.price != null ? round3(r.qty * r.price) : '']);
    XLSX.utils.book_append_sheet(wb, sheet(lines, [16, 12, 40, 14, 40, 10, 12]), 'Toplam'); }
  XLSX.utils.book_append_sheet(wb, await stockSheet(ids), one_ ? 'Stok' : 'Lokasyonlar');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `stok-${fileDay()}.xlsx`);
}));
app.get('/api/day-closes', wrap(auth), need('rapor'), wrap(async (req, res) => res.json({ days: (await all('SELECT day, at, summary, mailed FROM day_closes ORDER BY day DESC LIMIT 30')).map(d => ({ ...d, summary: JSON.parse(d.summary || '{}') })) })));

/* ---- ayarlar ---- */
app.get('/api/settings', wrap(auth), isAdmin, wrap(async (req, res) => {
  const s = getSettings();
  res.json({ settings: s, db: DB.kind(), mail: { enabled: mailEnabled(), mode: mailMode(), from: MAIL_FROM }, mailLog: await all('SELECT * FROM mail_log ORDER BY id DESC LIMIT 30'), dataDir: DATA_DIR });
}));
app.put('/api/settings', json('20kb'), wrap(auth), isAdmin, wrap(async (req, res) => {
  const b = req.body;
  if (b.appName !== undefined) await setSetting('appName', str(b.appName, 80) || APP_NAME_DEFAULT);
  if (b.notifyEmails !== undefined) {
    const list = String(b.notifyEmails).split(/[\s,;]+/).map(s => s.trim()).filter(Boolean);
    const bad = list.filter(e => !validEmail(e)); if (bad.length) return res.status(400).json({ error: 'Geçersiz adres: ' + bad.join(', ') });
    await setSetting('notifyEmails', list.join(', '));
  }
  for (const k of ['mailOnTicket', 'mailOnTicketStatus', 'mailOnCountClose', 'dailyReport', 'mailWeeklyTickets']) if (b[k] !== undefined) await setSetting(k, b[k] ? '1' : '0');
  if (b.dailyReportHour !== undefined) await setSetting('dailyReportHour', String(Math.min(23, Math.max(0, Math.round(num(b.dailyReportHour, 18))))));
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
app.get('/api/backup/excel', wrap(auth), isAdmin, wrap(async (req, res) => {
  const wb = XLSX.utils.book_new();
  for (const [t, name] of [['locations', 'Lokasyonlar'], ['products', 'Ürünler'], ['counts', 'Sayımlar'], ['count_items', 'Sayım Satırları'], ['count_log', 'Sayım Hareketleri'], ['tickets', 'Arıza-Talep'], ['ticket_events', 'Kayıt Hareketleri']]) {
    const rows = await all(`SELECT * FROM ${t}`); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows.length ? rows : [{}]), name);
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(await all('SELECT id, username, name, email, role, active, created_at FROM users')), 'Kullanıcılar');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `sayim-yedek-${fileDay()}.xlsx`);
}));
app.post('/api/report/send', wrap(auth), isAdmin, wrap(async (req, res) => { const r = await dailyReport(true); if (!r || !r.ok) return res.status(502).json({ error: 'Rapor gönderilemedi: ' + ((r && (r.error || r.reason)) || 'alıcı yok') }); res.json({ ok: true }); }));

/* günlük özet e-postası */
/* ---- gün sonu: her gece 00:00'dan sonra biten günün özeti kaydedilir ve e-postayla (Excel ekli) gönderilir ----
   Telefonlar 00:00'da bekleyen işlemleri aktarır; rapor, bu aktarımlar gelsin diye 00:30'da hazırlanır. Sonradan gelen eski tarihli işlemler ertesi günün raporunda "geç aktarılan" olarak ayrıca listelenir. */
const dayStart = d => Date.parse(d + 'T00:00:00+03:00');
const prevDay = d => fileDay(dayStart(d) - 12 * 3600e3);
async function buildDayClose(day) {
  const d0 = dayStart(day), d1 = d0 + 864e5;
  const dels = await deliveryRows("WHERE d.at >= ? AND d.at < ?", d0, d1);
  const late = await deliveryRows("WHERE d.at < ? AND d.synced_at >= ? AND d.synced_at < ?", d0, d0, d1);
  const ok = dels.filter(d => d.status === 'tamam');
  const closed = await countSummary("WHERE c.closed_at >= ? AND c.closed_at < ?", d0, d1);
  const scans = (await one("SELECT COUNT(*) n FROM count_log WHERE at >= ? AND at < ? AND kind = 'scan' AND undone = 0", d0, d1)).n;
  const newT = await ticketRows('WHERE t.created_at >= ? AND t.created_at < ?', d0, d1); const act = await ticketRows("WHERE t.status IN ('acik','islemde','beklemede')");
  const rec = await one('SELECT COUNT(DISTINCT r.id) n, COALESCE(SUM(i.qty),0) q FROM receipts r JOIN receipt_items i ON i.receipt_id = r.id WHERE r.at >= ? AND r.at < ?', d0, d1);
  const summary = { receipts: rec.n, receivedQty: round3(rec.q), deliveredAmount: round3(ok.reduce((a, d) => a + (d.amount || 0), 0)), deliveries: ok.length, deliveredQty: round3(ok.reduce((a, d) => a + d.total, 0)), cancelled: dels.length - ok.length, offline: dels.filter(d => d.offline).length, late: late.length, counts: closed.length, scans, newTickets: newT.length, openTickets: act.length };
  return { day, d0, dels, late, closed, newT, act, summary };
}
async function runDayClose(day, { force } = {}) {
  const r = await buildDayClose(day);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, await deliveriesSheet(r.dels), 'Elden Teslim');
  XLSX.utils.book_append_sheet(wb, summarySheet(await deliverySummary('WHERE d.at >= ? AND d.at < ?', [r.d0, r.d0 + 864e5])), 'Kişi Bazında');
  if (r.late.length) XLSX.utils.book_append_sheet(wb, await deliveriesSheet(r.late), 'Geç Aktarılan');
  XLSX.utils.book_append_sheet(wb, sheet([['No', 'Sayım', 'Lokasyon', 'Bitiş', 'Çeşit', 'Toplam'], ...r.closed.map(c => [c.no, c.name, c.location_name || '', trTime(c.closed_at), c.lines, round3(c.total)])], [6, 36, 20, 17, 8, 10]), 'Biten Sayımlar');
  XLSX.utils.book_append_sheet(wb, await stockSheet((await all('SELECT id FROM locations WHERE active = 1 ORDER BY name')).map(x => x.id)), 'Güncel Stok');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const trDay = day.split('-').reverse().join('.'); const S2 = r.summary;
  const list = (title, rows, fmt) => rows.length ? `<p style="margin:16px 0 6px;font-weight:700">${esc(title)} (${rows.length})</p><ul style="margin:0;padding-left:18px">${rows.slice(0, 30).map(x => `<li style="margin:3px 0">${fmt(x)}</li>`).join('')}</ul>` : '';
  const html = mailLayout(`Gün sonu · ${trDay}`,
    kv([['Elden teslim', `${S2.deliveries} teslim · ${S2.deliveredQty} adet`], ['Mal kabul', S2.receipts ? `${S2.receipts} kabul · ${S2.receivedQty} adet` : ''], ['İptal edilen teslim', S2.cancelled || ''], ['Çevrimdışı yapılıp aktarılan', S2.offline || ''], ['Geç aktarılan (önceki günler)', S2.late || ''], ['Okutma', S2.scans], ['Biten sayım', S2.counts], ['Açılan arıza / talep', S2.newTickets], ['Açık arıza / talep', S2.openTickets]])
    + list('Kişi bazında elden teslim', await deliverySummary('WHERE d.at >= ? AND d.at < ?', [r.d0, r.d0 + 864e5]), x => `<b>${esc(x.user_name || '')}</b> · ${esc(x.code || '')} ${esc(x.name || x.barcode)} — <b>${x.qty}</b> adet`)
    + list('Geç aktarılanlar', r.late, d => `#${d.no} · ${trTime(d.at)} · ${esc(d.user_name || '')}`)
    + list('Biten sayımlar', r.closed, c => `#${c.no} ${esc(c.name)} — ${c.lines} çeşit / ${round3(c.total)}`)
    + '<p style="color:#5A6B68;font-size:13px;margin-top:14px">Ayrıntılar ve güncel stok ekteki Excel dosyasındadır.</p>', baseUrl() ? { url: baseUrl(), label: 'Uygulamayı aç' } : null);
  let mailed = 0;
  if (getSettings().dailyReport === '1' && notifyList().length && mailEnabled()) {
    const m = await sendMail({ to: notifyList(), subject: `${appName()} · gün sonu ${trDay} · ${S2.deliveries} teslim, ${S2.counts} sayım`, html, text: `Gün sonu ${trDay}: ${S2.deliveries} elden teslim, ${S2.counts} sayım.`, attachments: [{ filename: `gun-sonu-${day}.xlsx`, content: buf, contentType: XLSX_MIME }] });
    mailed = m.ok ? 1 : 0;
  }
  if (!force) { // elle gönderilen ara rapor gün sonu kaydı sayılmaz
    await run('INSERT INTO day_closes(day, at, summary, mailed) VALUES(?,?,?,?) ON CONFLICT(day) DO UPDATE SET at = excluded.at, summary = excluded.summary, mailed = excluded.mailed', day, now(), JSON.stringify(S2), mailed);
    broadcast({ type: 'day-close', day });
  }
  return { ok: true, mailed, summary: S2, buf };
}
async function dailyReport() { const r = await runDayClose(fileDay(), { force: true }); return r.mailed ? { ok: true } : { ok: false, reason: mailEnabled() ? 'no_recipient' : 'no_mail' }; }
app.get('/api/excel/day/:day', wrap(auth), need('rapor'), wrap(async (req, res) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(req.params.day)) return res.status(400).json({ error: 'Tarih geçersiz' });
  const r = await buildDayClose(req.params.day); const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, await deliveriesSheet(r.dels), 'Elden Teslim'); XLSX.utils.book_append_sheet(wb, summarySheet(await deliverySummary('WHERE d.at >= ? AND d.at < ?', [r.d0, r.d0 + 864e5])), 'Kişi Bazında'); if (r.late.length) XLSX.utils.book_append_sheet(wb, await deliveriesSheet(r.late), 'Geç Aktarılan');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `gun-sonu-${req.params.day}.xlsx`);
}));
let dayCloseBusy = false;
setInterval(async () => {
  if (dayCloseBusy) return;
  try {
    const t = new Date(); const hm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Istanbul', hour: '2-digit', minute: '2-digit', hour12: false }).format(t).split(':').map(Number);
    const mins = (hm[0] % 24) * 60 + hm[1]; if (mins < 30) return; // 00:30'u bekle
    const day = prevDay(fileDay()); if (await one('SELECT 1 x FROM day_closes WHERE day = ?', day)) return;
    dayCloseBusy = true; await runDayClose(day); console.log('Gün sonu hazırlandı:', day);
  } catch (e) { console.warn('Gün sonu', e.message); } finally { dayCloseBusy = false; }
}, 60e3).unref();

/* ---- mal kabul: gelen ürün okutulup stoğa eklenir ---- */
async function createReceipt(user, b) {
  if (beforeReset(b)) throw Object.assign(new Error('Sıfırlamadan önceki kayıt, alınmadı'), { status: 410 });
  const cid = str(b.cid, 60) || newId();
  const ex = await one('SELECT id FROM receipts WHERE cid = ?', cid); if (ex) return { dup: true, receipt: await receiptOut(ex.id) };
  // lokasyon seçildiyse hepsi oraya; "Otomatik" ise her ürün kendi lokasyonuna (teslimin düştüğü yere)
  const loc = b.location_id ? await one('SELECT id FROM locations WHERE id = ? AND active = 1', b.location_id) : null;
  if (!await one('SELECT id FROM locations WHERE active = 1 LIMIT 1')) throw Object.assign(new Error('Önce bir lokasyon oluşturun'), { status: 400 });
  const merged = new Map();
  for (const it of Array.isArray(b.items) ? b.items.slice(0, 1000) : []) {
    let bc = normCode(it.barcode); if (!bc) continue;
    if (isItemCode(bc) && !await one('SELECT 1 x FROM products WHERE barcode = ?', bc)) { const p = await one('SELECT barcode FROM products WHERE upper(code) = ?', trUpper(bc)); if (p) bc = p.barcode; }
    const q = round3(num(it.qty, 1)); if (!(q > 0) || q > 1e6) continue;
    const cur = merged.get(bc) || { barcode: bc, qty: 0, name: str(it.name, 200), code: str(it.code, 60), price: parsePrice(it.price) }; cur.qty = round3(cur.qty + q); merged.set(bc, cur);
  }
  if (!merged.size) throw Object.assign(new Error('Stoğa eklenecek ürün yok'), { status: 400 });
  const t = now(); let at = Math.round(num(b.at, t)); if (!(at > t - 30 * 864e5 && at < t + 5 * 60e3)) at = t;
  for (const it of merged.values()) it.loc = loc ? loc.id : await resolveLoc(user, it.barcode, 'in');
  const locs = [...new Set([...merged.values()].map(i => i.loc))];
  return await tx(async () => {
    const id = newId(); const no = (await one('SELECT COALESCE(MAX(no), 0) + 1 n FROM receipts')).n;
    await run('INSERT INTO receipts(id, no, cid, location_id, supplier, doc_no, note, user_id, at, synced_at, offline) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      id, no, cid, locs.length === 1 ? locs[0] : null, str(b.supplier, 160) || null, str(b.doc_no, 60) || null, str(b.note, 500) || null, user.id, at, t, at < t - 2 * 60e3 ? 1 : 0);
    for (const it of merged.values()) {
      if (it.name || it.code || it.price != null) await upsertProduct({ barcode: it.barcode, name: it.name, code: it.code, price: it.price }, false);
      const p = await one('SELECT name, code, price FROM products WHERE barcode = ?', it.barcode) || {};
      await run('INSERT INTO receipt_items(receipt_id, barcode, code, name, qty, price, location_id) VALUES(?,?,?,?,?,?,?)', id, it.barcode, p.code || null, p.name || '', it.qty, it.price ?? p.price ?? null, it.loc);
      await run('INSERT INTO stock_moves(location_id, barcode, qty, kind, ref_id, user_id, at, created_at) VALUES(?,?,?,?,?,?,?,?)', it.loc, it.barcode, it.qty, 'mal_kabul', id, user.id, at, t);
    }
    return { receipt: await receiptOut(id) };
  });
}
async function receiptOut(id) {
  const r = await one('SELECT r.*, l.name location_name, u.name user_name FROM receipts r LEFT JOIN locations l ON l.id = r.location_id LEFT JOIN users u ON u.id = r.user_id WHERE r.id = ?', id); if (!r) return null;
  r.items = await all('SELECT i.barcode, i.code, i.name, i.qty, i.price, i.location_id, l.name location_name FROM receipt_items i LEFT JOIN locations l ON l.id = COALESCE(i.location_id, ?) WHERE i.receipt_id = ? ORDER BY i.id', r.location_id, id);
  if (!r.location_name) r.location_name = [...new Set(r.items.map(i => i.location_name).filter(Boolean))].join(', ');
  r.lines = r.items.length; r.total = round3(r.items.reduce((a, i) => a + i.qty, 0)); return r;
}
app.post('/api/receipts', json('500kb'), wrap(auth), need('malkabul'), wrap(async (req, res) => {
  try { const r = await createReceipt(req.user, req.body); if (!r.dup) broadcast({ type: 'delivery' }); res.json(r); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
}));
app.post('/api/receipts/batch', json('2mb'), wrap(auth), need('malkabul'), wrap(async (req, res) => {
  const out = [];
  for (const b of Array.isArray(req.body.receipts) ? req.body.receipts.slice(0, 200) : []) { try { const r = await createReceipt(req.user, b); out.push({ cid: b.cid, ok: true, no: r.receipt.no }); } catch (e) { out.push({ cid: b.cid, ok: false, error: e.message }); } }
  if (out.some(x => x.ok)) broadcast({ type: 'delivery' }); res.json({ results: out });
}));
app.get('/api/receipts', wrap(auth), wrap(async (req, res) => {
  const w = []; const p = []; const from = num(req.query.from, 0), to = num(req.query.to, 0);
  if (from) { w.push('r.at >= ?'); p.push(from); } if (to) { w.push('r.at < ?'); p.push(to); }
  if (!can(req.user, 'rapor')) { w.push('r.user_id = ?'); p.push(req.user.id); }
  const rows = await all(`SELECT r.id FROM receipts r ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY r.at DESC LIMIT 300`, ...p);
  const list = []; for (const r of rows) list.push(await receiptOut(r.id)); res.json({ receipts: list });
}));
app.get('/api/excel/receipts', wrap(auth), need('rapor'), wrap(async (req, res) => {
  const lines = [['Kabul No', 'Tarih', 'Lokasyon', 'Kabul Eden', 'Tedarikçi', 'İrsaliye/Fatura No', 'Madde Kodu', 'Ürün', 'Barkod', 'Miktar', 'Fiyat', 'Tutar (TL)', 'Not']];
  for (const r of await all('SELECT r.*, l.name lname, u.name uname FROM receipts r LEFT JOIN locations l ON l.id = r.location_id LEFT JOIN users u ON u.id = r.user_id ORDER BY r.at DESC'))
    for (const i of await all('SELECT i.*, l.name ilname FROM receipt_items i LEFT JOIN locations l ON l.id = i.location_id WHERE i.receipt_id = ? ORDER BY i.id', r.id)) lines.push([r.no, trTime(r.at), i.ilname || r.lname || '', r.uname || '', r.supplier || '', r.doc_no || '', i.code || '', i.name || '', i.barcode, round3(i.qty), i.price ?? '', i.price != null ? round3(i.qty * i.price) : '', r.note || '']);
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, sheet(lines, [9, 17, 18, 18, 20, 16, 12, 40, 16, 8, 10, 12, 24]), 'Mal Kabul');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `mal-kabul-${fileDay()}.xlsx`);
}));

/* ---- fark raporu: sistem stoğu (Excel) ile sayılan karşılaştırılır ---- */
const EXP_HEAD = { barcode: HEAD.barcode, code: HEAD.code, name: HEAD.name, qty: /^(miktar|stok|stok miktarı|sistem stoğu|sistem miktarı|adet|qty|quantity|beklenen|mevcut)$/, price: HEAD.price };
app.post('/api/counts/:id/expected', wrap(auth), need('sayim_yonet'), express.raw({ type: () => true, limit: '15mb' }), wrap(async (req, res) => {
  const c = await one('SELECT * FROM counts WHERE id = ?', req.params.id); if (!c) return res.status(404).json({ error: 'Sayım bulunamadı' });
  let rows; try { const wb = XLSX.read(req.body, { type: 'buffer' }); rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' }); } catch { return res.status(400).json({ error: 'Dosya okunamadı. Excel (.xlsx, .xls) veya CSV yükleyin.' }); }
  const low = x => String(x).trim().toLocaleLowerCase('tr-TR');
  const hi = rows.findIndex(r => r.some(x => EXP_HEAD.qty.test(low(x))) && r.some(x => EXP_HEAD.barcode.test(low(x)) || EXP_HEAD.code.test(low(x))));
  if (hi < 0) return res.status(400).json({ error: 'Başlık satırında "Barkod" (ya da "Madde Kodu") ve "Miktar" sütunları bulunamadı.' });
  const map = {}; rows[hi].forEach((x, i) => { const h = low(x); for (const k in EXP_HEAD) if (map[k] === undefined && EXP_HEAD[k].test(h)) map[k] = i; });
  const agg = new Map(); let skipped = 0;
  for (const r of rows.slice(hi + 1)) {
    let bc = map.barcode !== undefined ? normCode(r[map.barcode]) : ''; const code = map.code !== undefined ? trUpper(normCode(r[map.code])) : '';
    if (!bc && code) { const p = await one('SELECT barcode FROM products WHERE upper(code) = ?', code); bc = p ? p.barcode : code; }
    if (!bc) { skipped++; continue; }
    const q = num(String(r[map.qty]).replace(/\./g, '').replace(',', '.'), NaN); if (!Number.isFinite(q)) { skipped++; continue; }
    const cur = agg.get(bc) || { barcode: bc, code, name: map.name !== undefined ? str(r[map.name], 200) : '', qty: 0, price: map.price !== undefined ? parsePrice(r[map.price]) : null };
    cur.qty = round3(cur.qty + q); agg.set(bc, cur);
  }
  await tx(async () => {
    await run('DELETE FROM count_expected WHERE count_id = ?', c.id);
    for (const e of agg.values()) await run('INSERT INTO count_expected(count_id, barcode, code, name, qty, price, uploaded_at, uploaded_by) VALUES(?,?,?,?,?,?,?,?)', c.id, e.barcode, e.code || null, e.name || null, e.qty, e.price, now(), req.user.id);
  });
  res.json({ rows: agg.size, skipped });
}));
app.delete('/api/counts/:id/expected', wrap(auth), need('sayim_yonet'), wrap(async (req, res) => { await run('DELETE FROM count_expected WHERE count_id = ?', req.params.id); res.json({ ok: true }); }));
async function varianceRows(countId) {
  const exp = await all('SELECT * FROM count_expected WHERE count_id = ?', countId); if (!exp.length) return null;
  const cnt = await all('SELECT barcode, name, code, qty FROM count_items WHERE count_id = ?', countId);
  const m = new Map();
  for (const e of exp) m.set(e.barcode, { barcode: e.barcode, code: e.code || '', name: e.name || '', expected: round3(e.qty), counted: 0, price: e.price });
  for (const c of cnt) { const r = m.get(c.barcode) || { barcode: c.barcode, code: '', name: '', expected: 0, counted: 0, price: null }; r.counted = round3(r.counted + c.qty); r.name = r.name || c.name; r.code = r.code || c.code || ''; m.set(c.barcode, r); }
  const rows = [];
  for (const r of m.values()) {
    const p = await one('SELECT name, code, price FROM products WHERE barcode = ?', r.barcode) || {};
    const price = r.price ?? p.price ?? null; const diff = round3(r.counted - r.expected);
    rows.push({ ...r, name: p.name || r.name, code: p.code || r.code, price, diff, amount: price != null ? round3(diff * price) : null });
  }
  rows.sort((a, b) => Math.abs(b.amount ?? b.diff) - Math.abs(a.amount ?? a.diff));
  const sum = f => round3(rows.filter(f).reduce((a, r) => a + r.diff, 0)); const sumA = f => round3(rows.filter(f).reduce((a, r) => a + (r.amount || 0), 0));
  return { rows, totals: { items: rows.length, ok: rows.filter(r => r.diff === 0).length, missingQty: -sum(r => r.diff < 0), missingAmount: -sumA(r => r.diff < 0), extraQty: sum(r => r.diff > 0), extraAmount: sumA(r => r.diff > 0), netAmount: sumA(() => true), noPrice: rows.filter(r => r.diff !== 0 && r.price == null).length } };
}
app.get('/api/counts/:id/variance', wrap(auth), need('rapor', 'sayim_yonet'), wrap(async (req, res) => {
  const c = await countOut(req.params.id); if (!c) return res.status(404).json({ error: 'Sayım bulunamadı' });
  if (c.blind && c.status === 'acik' && req.user.role !== 'admin') return res.status(403).json({ error: 'Kör sayım: fark raporu sayım kapanınca açılır' });
  res.json({ count: c, variance: await varianceRows(c.id) });
}));
app.get('/api/counts/:id/variance/excel', wrap(auth), need('rapor', 'sayim_yonet'), wrap(async (req, res) => {
  const c = await countOut(req.params.id); if (c && c.blind && c.status === 'acik' && req.user.role !== 'admin') return res.status(403).json({ error: 'Kör sayım: fark raporu sayım kapanınca açılır' });
  const v = c && await varianceRows(c.id); if (!v) return res.status(404).json({ error: 'Önce sistem stoğu Excel’ini yükleyin' });
  const t = v.totals; const wb = XLSX.utils.book_new();
  const head = [[appName() + ' · Fark Raporu'], [], ['Sayım', `#${c.no} ${c.name}`], ['Lokasyon', c.location_name || ''], ['Eksik', `${t.missingQty} adet · ${t.missingAmount} TL`], ['Fazla', `${t.extraQty} adet · ${t.extraAmount} TL`], ['Net fark (TL)', t.netAmount], [],
    ['Durum', 'Barkod', 'Madde Kodu', 'Ürün', 'Sistem', 'Sayılan', 'Fark', 'Fiyat', 'Fark (TL)']];
  for (const r of v.rows) head.push([r.diff === 0 ? 'Tamam' : r.diff < 0 ? 'Eksik' : 'Fazla', r.barcode, r.code, r.name, r.expected, r.counted, r.diff, r.price ?? '', r.amount ?? '']);
  XLSX.utils.book_append_sheet(wb, sheet(head, [8, 16, 12, 40, 10, 10, 10, 10, 12]), 'Fark Raporu');
  sendXlsx(res, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), `fark-raporu-${c.no}-${fileDay()}.xlsx`);
}));

/* ---- performans: kim ne kadar saydı, teslim etti, kabul etti ---- */
app.get('/api/performance', wrap(auth), wrap(async (req, res) => {
  const from = num(req.query.from, 0) || dayStart(fileDay()), to = num(req.query.to, 0) || from + 864e5;
  const users = can(req.user, 'rapor') ? await all("SELECT id, name FROM users WHERE status = 'active' ORDER BY name COLLATE NOCASE") : [{ id: req.user.id, name: req.user.name }];
  const out = [];
  for (const u of users) {
    const sc = await one("SELECT COUNT(*) n, COALESCE(SUM(delta),0) q, MIN(at) f, MAX(at) l FROM count_log WHERE user_id = ? AND kind = 'scan' AND undone = 0 AND at >= ? AND at < ?", u.id, from, to);
    const dl = await one("SELECT COUNT(DISTINCT d.id) n, COALESCE(SUM(i.qty),0) q, COALESCE(SUM(COALESCE(i.price,0) * i.qty),0) a, MIN(d.at) f, MAX(d.at) l FROM deliveries d JOIN delivery_items i ON i.delivery_id = d.id WHERE d.user_id = ? AND d.status = 'tamam' AND d.at >= ? AND d.at < ?", u.id, from, to);
    const rc = await one('SELECT COUNT(DISTINCT r.id) n, COALESCE(SUM(i.qty),0) q, MIN(r.at) f, MAX(r.at) l FROM receipts r JOIN receipt_items i ON i.receipt_id = r.id WHERE r.user_id = ? AND r.at >= ? AND r.at < ?', u.id, from, to);
    const cc = await one("SELECT COUNT(*) n FROM counts WHERE closed_by = ? AND closed_at >= ? AND closed_at < ?", u.id, from, to);
    const tk = await one('SELECT COUNT(*) n FROM tickets WHERE created_by = ? AND created_at >= ? AND created_at < ?', u.id, from, to);
    const td = await one("SELECT COUNT(*) n FROM ticket_events WHERE user_id = ? AND kind = 'status' AND text LIKE ? AND at >= ? AND at < ?", u.id, '%Tamamlandı', from, to);
    const times = [sc.f, sc.l, dl.f, dl.l, rc.f, rc.l].filter(Boolean);
    const hours = new Array(24).fill(0);
    for (const r of await all("SELECT at FROM count_log WHERE user_id = ? AND kind = 'scan' AND undone = 0 AND at >= ? AND at < ? UNION ALL SELECT at FROM deliveries WHERE user_id = ? AND at >= ? AND at < ?", u.id, from, to, u.id, from, to))
      hours[Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Istanbul', hour: '2-digit', hour12: false }).format(new Date(r.at))) % 24]++;
    out.push({ id: u.id, name: u.name, scans: sc.n, scannedQty: round3(sc.q), deliveries: dl.n, deliveredQty: round3(dl.q), deliveredAmount: round3(dl.a), receipts: rc.n, receivedQty: round3(rc.q), countsClosed: cc.n, ticketsOpened: tk.n, ticketsDone: td.n,
      first: times.length ? Math.min(...times) : null, last: times.length ? Math.max(...times) : null, hours });
  }
  out.sort((a, b) => (b.scans + b.deliveries * 5 + b.receipts * 5) - (a.scans + a.deliveries * 5 + a.receipts * 5));
  res.json({ from, to, users: out });
}));

/* ---- yedekler: her gece 03:00'te tüm veri (dosya ekleri dahil) sıkıştırılmış olarak veri klasörüne yazılır, 30 gün saklanır ---- */
app.get('/api/backups', wrap(auth), isAdmin, wrap(async (req, res) => {
  res.json({ db: DB.kind(), migrated: getSettings().migratedFromSqlite || '', dataDir: DATA_DIR, backups: DB.listBackups(), lastBackup: getSettings().lastBackup || '' });
}));
app.post('/api/backups/now', wrap(auth), isAdmin, wrap(async (req, res) => {
  const r = await DB.writeBackup('elle'); await setSetting('lastBackup', String(now())); res.json({ ok: true, name: path.basename(r.file), size: r.size, counts: r.counts });
}));
/* TÜM VERİLERİ SIFIRLA: önce tam yedek alınır; yalnızca isteyen yöneticinin hesabı ve uygulama ayarları kalır */
app.post('/api/admin/reset', json('10kb'), wrap(auth), isAdmin, wrap(async (req, res) => {
  if (String((req.body || {}).confirm || '').trim().toLocaleUpperCase('tr-TR') !== 'SIFIRLA') return res.status(400).json({ error: 'Onay için SIFIRLA yazın' });
  const bk = await DB.writeBackup('sifirlama-oncesi'); await setSetting('lastBackup', String(now()));
  const me = req.user.id;
  const keep = new Set(['users', 'sessions', 'settings']);
  const removed = {};
  await tx(async () => {
    for (const t of Object.keys(DB.TABLES)) if (!keep.has(t)) { removed[t] = Number((await one(`SELECT COUNT(*) n FROM ${t}`)).n); await run(`DELETE FROM ${t}`); }
    removed.users = Number((await one('SELECT COUNT(*) n FROM users WHERE id <> ?', me)).n);
    await run('DELETE FROM users WHERE id <> ?', me);
    await run('UPDATE users SET location_id = NULL WHERE id = ?', me);
    await run('DELETE FROM sessions WHERE user_id <> ?', me);
  });
  await setSetting('resetAt', String(now()));
  broadcast({ type: 'reset' });
  res.json({ ok: true, backup: path.basename(bk.file), removed });
}));
app.get('/api/backups/:name', wrap(auth), isAdmin, wrap(async (req, res) => {
  const f = DB.backupPath(req.params.name); if (!f || !fs.existsSync(f)) return res.status(404).json({ error: 'Yedek bulunamadı' });
  res.setHeader('Content-Type', 'application/gzip'); res.setHeader('Content-Disposition', `attachment; filename="${req.params.name}"`); fs.createReadStream(f).pipe(res);
}));
let backupBusy = false;
setInterval(async () => {
  if (backupBusy || !DB_READY) return;
  try {
    const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Istanbul', hour: '2-digit', hour12: false }).format(new Date())) % 24;
    const last = Number(getSettings().lastBackup || 0);
    // her gün 03:00'ten sonra bir kez; uygulama uzun süre kapalı kaldıysa açılınca hemen
    if ((h >= 3 && fileDay(last) !== fileDay()) || now() - last > 30 * 3600e3) {
      backupBusy = true; const r = await DB.writeBackup(); await setSetting('lastBackup', String(now()));
      console.log('Yedek alındı:', path.basename(r.file), Math.round(r.size / 1024) + ' KB');
    }
  } catch (e) { console.warn('Yedek alınamadı', e.message); } finally { backupBusy = false; }
}, 10 * 60e3).unref();

/* ---------------- statik dosyalar ---------------- */
app.use('/api', (req, res) => res.status(404).json({ error: 'Bulunamadı' }));
const PUB = path.join(__dirname, 'public');
app.use(express.static(PUB, { index: false, setHeaders(res, p) { if (/index\.html$|\.webmanifest$|sw\.js$/.test(p)) res.setHeader('Cache-Control', 'no-cache'); else if (p.includes(`${path.sep}vendor${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=604800'); } }));
app.get('*', (req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(PUB, 'index.html')); });
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Dosya çok büyük' });
  console.error(err); if (!res.headersSent) res.status(err.status || 500).json({ error: err.status ? err.message : 'Sunucu hatası' });
});
(async () => {
  try {
    const info = await DB.init(); DB_INFO = info;
    await loadSettings(); await ensureAdmin(); DB_READY = true;
    app.listen(PORT, () => console.log(`${appName()} çalışıyor: port ${PORT} · veritabanı: ${DB.kind()} · e-posta: ${mailMode() || 'kapalı'}`));
  } catch (e) {
    // veritabanına bağlanılamazsa uygulama veri yazmadan durur: yanlış/boş veritabanına yazıp veri karışmasın
    console.error('VERİTABANI AÇILAMADI:', e.message);
    app.use((req, res) => res.status(503).send('Veritabanına bağlanılamadı. Yönetici, sunucu kayıtlarını kontrol etmeli.'));
    app.listen(PORT);
  }
})();
