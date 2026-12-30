'use strict';
/*
 * Veritabanı katmanı: aynı kod iki altyapıda çalışır.
 *  - MySQL / MariaDB (Hostinger veritabanı): MYSQL_DATABASE, MYSQL_USER, MYSQL_PASSWORD (+ MYSQL_HOST, MYSQL_PORT) tanımlıysa.
 *  - SQLite dosyası (node:sqlite): MySQL tanımlı değilken.
 * MySQL ilk kez bağlandığında boşsa, SQLite dosyasındaki tüm veriler oraya kayıpsız aktarılır; SQLite dosyası silinmez, yedek olarak kalır.
 * Sorgular ortak bir yazımla yazılır; MySQL için gerekenler (ON CONFLICT → ON DUPLICATE KEY, COLLATE NOCASE…) burada çevrilir.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { AsyncLocalStorage } = require('async_hooks');

const MYSQL = !!(process.env.MYSQL_DATABASE && process.env.MYSQL_USER);
const ctx = new AsyncLocalStorage();
const clean = p => p.map(v => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));

function pickDataDir() {
  const want = [process.env.DATA_DIR, path.join(os.homedir(), 'sayim-data'), path.join(__dirname, 'data')].filter(Boolean);
  for (const d of want) { try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); return d; } catch { /* sonraki */ } }
  throw new Error('Yazılabilir veri klasörü bulunamadı');
}
const DATA_DIR = pickDataDir();
const SQLITE_FILE = path.join(DATA_DIR, 'sayim.db');

/* ---------------- şema (tek tanım, iki altyapı) ---------------- */
// tür adları: ID (kısa metin anahtar), STR (indekslenen kısa metin), TEXT, INT, BIG (ms zaman damgası), NUM (miktar), BLOB, AUTO (otomatik artan anahtar)
const TABLES = {
  users: `id ID PRIMARY KEY, username STR NOT NULL, name TEXT NOT NULL, email STR, role STR NOT NULL DEFAULT 'user', pass TEXT NOT NULL, active INT NOT NULL DEFAULT 1, created_at BIG NOT NULL,
    status STR NOT NULL DEFAULT 'active', phone STR, approved_by ID, approved_at BIG, note TEXT, location_id ID, theme TEXT, perms TEXT`,
  sessions: `token STR PRIMARY KEY, user_id ID NOT NULL, expires_at BIG NOT NULL`,
  tokens: `token STR PRIMARY KEY, user_id ID NOT NULL, kind STR NOT NULL, expires_at BIG NOT NULL`,
  locations: `id ID PRIMARY KEY, name STR NOT NULL, code STR, kind STR NOT NULL DEFAULT 'depo', address TEXT, note TEXT, active INT NOT NULL DEFAULT 1, created_at BIG NOT NULL, created_by ID`,
  products: `id ID PRIMARY KEY, barcode STR NOT NULL, code STR, name TEXT NOT NULL, unit STR NOT NULL DEFAULT 'Adet', category STR, created_at BIG NOT NULL, updated_at BIG NOT NULL, price NUM`,
  counts: `id ID PRIMARY KEY, no INT NOT NULL, name TEXT NOT NULL, location_id ID, status STR NOT NULL DEFAULT 'acik', note TEXT, created_by ID, created_at BIG NOT NULL, closed_at BIG, closed_by ID, updated_at BIG NOT NULL, blind INT NOT NULL DEFAULT 0, cid STR`,
  count_items: `id ID PRIMARY KEY, count_id ID NOT NULL, barcode STR NOT NULL, name TEXT NOT NULL, code STR, unit STR, qty NUM NOT NULL DEFAULT 0, scans INT NOT NULL DEFAULT 0, first_at BIG NOT NULL, updated_at BIG NOT NULL, last_by TEXT`,
  count_log: `id AUTO, count_id ID NOT NULL, barcode STR NOT NULL, delta NUM NOT NULL, kind STR NOT NULL DEFAULT 'scan', user_id ID, at BIG NOT NULL, cid STR, undone INT NOT NULL DEFAULT 0, zone_id ID`,
  count_zones: `id ID PRIMARY KEY, count_id ID NOT NULL, name STR NOT NULL, user_id ID, status STR NOT NULL DEFAULT 'acik', sort INT NOT NULL DEFAULT 0, created_at BIG NOT NULL, done_at BIG, done_by ID`,
  count_expected: `count_id ID NOT NULL, barcode STR NOT NULL, code STR, name TEXT, qty NUM NOT NULL DEFAULT 0, price NUM, uploaded_at BIG NOT NULL, uploaded_by ID`,
  tickets: `id ID PRIMARY KEY, no INT NOT NULL, kind STR NOT NULL, title TEXT NOT NULL, description TEXT, location_id ID, barcode STR, product_name TEXT, qty NUM, priority STR NOT NULL DEFAULT 'normal', status STR NOT NULL DEFAULT 'acik',
    created_by ID, assigned_to ID, created_at BIG NOT NULL, updated_at BIG NOT NULL, closed_at BIG, customer_name TEXT, customer_phone STR, delivery_id ID, delivered_at BIG, fault_type STR`,
  ticket_events: `id AUTO, ticket_id ID NOT NULL, user_id ID, kind STR NOT NULL, text TEXT, at BIG NOT NULL`,
  files: `id ID PRIMARY KEY, ticket_id ID, mime STR NOT NULL, name TEXT, size INT NOT NULL, data BLOB NOT NULL, created_at BIG NOT NULL, created_by ID`,
  settings: '`key` STR PRIMARY KEY, value TEXT',
  mail_log: `id AUTO, at BIG NOT NULL, recipients TEXT, subject TEXT, ok INT NOT NULL, info TEXT`,
  deliveries: `id ID PRIMARY KEY, no INT NOT NULL, cid STR, location_id ID, customer TEXT, phone STR, note TEXT, status STR NOT NULL DEFAULT 'tamam', user_id ID, at BIG NOT NULL, synced_at BIG NOT NULL, offline INT NOT NULL DEFAULT 0, cancelled_by ID, cancelled_at BIG, ticket_id ID, nostock INT NOT NULL DEFAULT 0`,
  delivery_items: `id AUTO, delivery_id ID NOT NULL, barcode STR NOT NULL, code STR, name TEXT, qty NUM NOT NULL, location_id ID, price NUM`,
  receipts: `id ID PRIMARY KEY, no INT NOT NULL, cid STR, location_id ID, supplier TEXT, doc_no STR, note TEXT, user_id ID, at BIG NOT NULL, synced_at BIG NOT NULL, offline INT NOT NULL DEFAULT 0`,
  receipt_items: `id AUTO, receipt_id ID NOT NULL, barcode STR NOT NULL, code STR, name TEXT, qty NUM NOT NULL, price NUM, location_id ID`,
  stock_moves: `id AUTO, location_id ID NOT NULL, barcode STR NOT NULL, qty NUM NOT NULL, kind STR NOT NULL, ref_id ID, user_id ID, at BIG NOT NULL, created_at BIG NOT NULL`,
  day_closes: `day STR PRIMARY KEY, at BIG NOT NULL, summary TEXT, mailed INT NOT NULL DEFAULT 0`,
};
const INDEXES = [
  ['ux_users_username', 'users', 'username', true], ['ux_users_email', 'users', 'email', true],
  ['ux_products_barcode', 'products', 'barcode', true], ['ix_products_code', 'products', 'code'],
  ['ux_items', 'count_items', 'count_id, barcode', true], ['ix_items_count', 'count_items', 'count_id, updated_at'],
  ['ux_log_cid', 'count_log', 'count_id, cid', true], ['ix_log_count', 'count_log', 'count_id, id'], ['ix_log_at', 'count_log', 'at'],
  ['ux_expected', 'count_expected', 'count_id, barcode', true], ['ux_counts_cid', 'counts', 'cid', true], ['ix_zones', 'count_zones', 'count_id'], ['ix_log_zone', 'count_log', 'count_id, zone_id'],
  ['ix_tickets_status', 'tickets', 'status'], ['ix_tev', 'ticket_events', 'ticket_id'], ['ix_files_t', 'files', 'ticket_id'],
  ['ux_deliv_cid', 'deliveries', 'cid', true], ['ix_deliv_at', 'deliveries', 'at'], ['ix_deliv_user', 'deliveries', 'user_id, at'], ['ix_ditems', 'delivery_items', 'delivery_id'],
  ['ux_rec_cid', 'receipts', 'cid', true], ['ix_rec_at', 'receipts', 'at'], ['ix_ritems', 'receipt_items', 'receipt_id'],
  ['ix_moves_loc', 'stock_moves', 'location_id, at'], ['ix_moves_bc', 'stock_moves', 'barcode'], ['ix_sessions_user', 'sessions', 'user_id'],
];
function ddl(type, mysql) {
  const T = mysql
    ? { ID: 'VARCHAR(64)', STR: 'VARCHAR(190)', TEXT: 'TEXT', INT: 'INT', BIG: 'BIGINT', NUM: 'DOUBLE', BLOB: 'LONGBLOB', AUTO: 'BIGINT AUTO_INCREMENT PRIMARY KEY' }
    : { ID: 'TEXT', STR: 'TEXT', TEXT: 'TEXT', INT: 'INTEGER', BIG: 'INTEGER', NUM: 'REAL', BLOB: 'BLOB', AUTO: 'INTEGER PRIMARY KEY AUTOINCREMENT' };
  return type.replace(/\b(ID|STR|TEXT|INT|BIG|NUM|BLOB|AUTO)\b/g, m => T[m]);
}
const colsOf = def => def.split(/,(?![^(]*\))/).map(c => c.trim()).filter(Boolean).map(c => { const m = c.match(/^`?(\w+)`?\s+(.*)$/); return { name: m[1], def: m[2] }; });

/* ---------------- MySQL çevirisi ---------------- */
function toMysql(sql) {
  let s = sql.replace(/\s+COLLATE\s+NOCASE/gi, '');
  // ON CONFLICT(...) DO UPDATE SET a = excluded.a → ON DUPLICATE KEY UPDATE a = VALUES(a)
  s = s.replace(/ON\s+CONFLICT\s*\([^)]*\)\s*DO\s+UPDATE\s+SET/gi, 'ON DUPLICATE KEY UPDATE').replace(/\bexcluded\.(\w+)/g, 'VALUES($1)');
  s = s.replace(/ON\s+CONFLICT\s*\([^)]*\)\s*DO\s+NOTHING/gi, '').replace(/^\s*INSERT\s+INTO/i, m => (/DO\s+NOTHING/i.test(sql) ? 'INSERT IGNORE INTO' : m));
  return s;
}

/* ---------------- bağlantılar ---------------- */
let sqlite = null, pool = null;
function openSqlite() {
  const { DatabaseSync } = require('node:sqlite');
  const d = new DatabaseSync(SQLITE_FILE);
  d.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
  return d;
}
const STMT = new Map();
function sq(sql) { let s = STMT.get(sql); if (!s) { s = sqlite.prepare(sql); STMT.set(sql, s); } return s; }

async function all(sql, ...p) {
  if (MYSQL) { const c = ctx.getStore() || pool; const [rows] = await c.query(toMysql(sql), clean(p)); return rows; }
  return sq(sql).all(...clean(p));
}
async function one(sql, ...p) { const r = await all(sql, ...p); return (r && r[0]) || null; }
async function run(sql, ...p) {
  if (MYSQL) { const c = ctx.getStore() || pool; const [r] = await c.query(toMysql(sql), clean(p)); return { changes: r.affectedRows || 0, lastId: r.insertId }; }
  const r = sq(sql).run(...clean(p)); return { changes: Number(r.changes || 0), lastId: Number(r.lastInsertRowid || 0) };
}
/* işlem (transaction): içindeki tüm sorgular aynı bağlantıda ve ya hep ya hiç */
let chain = Promise.resolve();
async function tx(fn) {
  if (ctx.getStore()) return fn(); // iç içe işlem: dıştakinin parçası
  if (MYSQL) {
    const c = await pool.getConnection();
    try { await c.beginTransaction(); const r = await ctx.run(c, fn); await c.commit(); return r; }
    catch (e) { try { await c.rollback(); } catch { /* */ } throw e; }
    finally { c.release(); }
  }
  // SQLite tek bağlantı: işlemler sırayla
  const prev = chain; let release; chain = new Promise(r => { release = r; });
  await prev;
  try { sqlite.exec('BEGIN IMMEDIATE'); const r = await ctx.run({ sqlite: true }, fn); sqlite.exec('COMMIT'); return r; }
  catch (e) { try { sqlite.exec('ROLLBACK'); } catch { /* */ } throw e; }
  finally { release(); }
}

async function ensureSchemaSqlite(d) {
  for (const [t, def] of Object.entries(TABLES)) {
    d.exec(`CREATE TABLE IF NOT EXISTS ${t} (${ddl(def, false)})`);
    const have = new Set(d.prepare(`PRAGMA table_info(${t})`).all().map(r => r.name));
    for (const c of colsOf(def)) if (!have.has(c.name) && !/PRIMARY KEY/i.test(c.def)) d.exec(`ALTER TABLE ${t} ADD COLUMN \`${c.name}\` ${ddl(c.def, false).replace(/NOT NULL(?! DEFAULT)/i, '')}`);
  }
  for (const [n, t, cols, uniq] of INDEXES) { try { d.exec(`CREATE ${uniq ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${n} ON ${t}(${cols})`); } catch (e) { console.warn('İndeks', n, e.message); } }
}
async function ensureSchemaMysql() {
  for (const [t, def] of Object.entries(TABLES)) {
    await pool.query(`CREATE TABLE IF NOT EXISTS ${t} (${ddl(def, true)}) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_turkish_ci`);
    const [have] = await pool.query(`SHOW COLUMNS FROM ${t}`); const names = new Set(have.map(r => r.Field));
    for (const c of colsOf(def)) if (!names.has(c.name) && !/PRIMARY KEY/i.test(c.def)) await pool.query(`ALTER TABLE ${t} ADD COLUMN \`${c.name}\` ${ddl(c.def, true).replace(/NOT NULL(?! DEFAULT)/i, '')}`);
  }
  const [idx] = await pool.query('SELECT TABLE_NAME t, INDEX_NAME n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()');
  const haveIdx = new Set(idx.map(r => `${r.t}.${r.n}`));
  for (const [n, t, cols, uniq] of INDEXES) if (!haveIdx.has(`${t}.${n}`)) { try { await pool.query(`CREATE ${uniq ? 'UNIQUE ' : ''}INDEX ${n} ON ${t}(${cols})`); } catch (e) { console.warn('İndeks', n, e.message); } }
}

/* SQLite'tan MySQL'e ilk aktarım: MySQL boşsa ve SQLite dosyasında veri varsa */
async function migrateSqliteToMysql() {
  if (!fs.existsSync(SQLITE_FILE)) return null;
  const [[u]] = await pool.query('SELECT COUNT(*) n FROM users');
  if (u.n > 0) return null; // MySQL'de zaten veri var: dokunma
  const src = openSqlite(); await ensureSchemaSqlite(src);
  const srcUsers = src.prepare('SELECT COUNT(*) n FROM users').get().n;
  if (!srcUsers) { src.close(); return null; }
  console.log('SQLite → MySQL aktarımı başlıyor…');
  const report = {}; const c = await pool.getConnection();
  try {
    await c.beginTransaction();
    for (const t of Object.keys(TABLES)) {
      const cols = colsOf(TABLES[t]).map(x => x.name); const have = new Set(src.prepare(`PRAGMA table_info(${t})`).all().map(r => r.name));
      const use = cols.filter(x => have.has(x)); const rows = src.prepare(`SELECT ${use.map(x => '`' + x + '`').join(', ')} FROM ${t}`).all();
      for (let i = 0; i < rows.length; i += 200) {
        const chunk = rows.slice(i, i + 200);
        await c.query(`INSERT INTO ${t} (${use.map(x => '`' + x + '`').join(', ')}) VALUES ?`, [chunk.map(r => use.map(k => { const v = r[k]; return v instanceof Uint8Array ? Buffer.from(v) : v; }))]);
      }
      report[t] = rows.length;
    }
    // doğrulama: her tabloda satır sayısı tutmalı
    for (const t of Object.keys(TABLES)) { const [[x]] = await c.query(`SELECT COUNT(*) n FROM ${t}`); if (Number(x.n) !== report[t]) throw new Error(`${t}: ${report[t]} satır bekleniyordu, ${x.n} yazıldı`); }
    await c.query("INSERT INTO settings(`key`, value) VALUES('migratedFromSqlite', ?) ON DUPLICATE KEY UPDATE value = VALUES(value)", [String(Date.now())]);
    await c.commit();
  } catch (e) { await c.rollback(); src.close(); c.release(); throw new Error('Aktarım geri alındı: ' + e.message); }
  c.release(); src.close();
  // SQLite dosyasının bir kopyası güvenlik için saklanır
  try { fs.copyFileSync(SQLITE_FILE, path.join(DATA_DIR, `sayim-mysql-oncesi-${new Date().toISOString().slice(0, 10)}.db`)); } catch { /* */ }
  console.log('SQLite → MySQL aktarımı tamam:', JSON.stringify(report));
  return report;
}

async function init() {
  if (MYSQL) {
    const mysql = require('mysql2/promise');
    pool = mysql.createPool({ host: process.env.MYSQL_HOST || '127.0.0.1', port: Number(process.env.MYSQL_PORT || 3306), database: process.env.MYSQL_DATABASE, user: process.env.MYSQL_USER,
      password: process.env.MYSQL_PASSWORD || '', connectionLimit: 8, charset: 'utf8mb4', decimalNumbers: true, supportBigNumbers: true, bigNumberStrings: false, dateStrings: true, timezone: 'Z' });
    await pool.query('SELECT 1');
    await ensureSchemaMysql();
    const rep = await migrateSqliteToMysql();
    console.log(`Veritabanı: MySQL ${process.env.MYSQL_DATABASE}@${process.env.MYSQL_HOST || '127.0.0.1'}${rep ? ' (SQLite verisi aktarıldı)' : ''}`);
    return { kind: 'mysql', migrated: rep };
  }
  sqlite = openSqlite(); await ensureSchemaSqlite(sqlite);
  console.log('Veritabanı: SQLite', SQLITE_FILE);
  return { kind: 'sqlite' };
}

/* ---------------- yedek ----------------
   Tüm tablolar (dosya ekleri dahil) sıkıştırılmış JSON olarak DATA_DIR/yedekler altına yazılır; son 30 gün saklanır. */
async function dump() {
  const out = { app: 'sayim', version: 2, at: Date.now(), db: MYSQL ? 'mysql' : 'sqlite', tables: {} };
  for (const t of Object.keys(TABLES)) {
    const rows = await all(`SELECT * FROM ${t}`);
    out.tables[t] = rows.map(r => { const o = {}; for (const k in r) { const v = r[k]; o[k] = v instanceof Uint8Array || Buffer.isBuffer(v) ? { b64: Buffer.from(v).toString('base64') } : v; } return o; });
  }
  return out;
}
async function writeBackup(tag) {
  const dir = path.join(DATA_DIR, 'yedekler'); fs.mkdirSync(dir, { recursive: true });
  const d = await dump(); const buf = zlib.gzipSync(Buffer.from(JSON.stringify(d)));
  // elle/sıfırlama yedeklerinde saat de var: aynı gün alınan ikinci yedek ilkinin üstüne yazılmasın
  const t = new Date(Date.now() + 3 * 3600e3).toISOString();
  let file = path.join(dir, `sayim-yedek-${t.slice(0, 10)}${tag ? '-' + t.slice(11, 16).replace(':', '') + '-' + tag : ''}.json.gz`);
  for (let i = 2; tag && fs.existsSync(file); i++) file = file.replace(/(-\d+)?\.json\.gz$/, '') .replace(/$/, `-${i}.json.gz`);
  fs.writeFileSync(file + '.tmp', buf); fs.renameSync(file + '.tmp', file);
  const files = fs.readdirSync(dir).filter(f => f.startsWith('sayim-yedek-')).sort();
  while (files.length > 30) { try { fs.unlinkSync(path.join(dir, files.shift())); } catch { break; } }
  return { file, size: buf.length, counts: Object.fromEntries(Object.entries(d.tables).map(([k, v]) => [k, v.length])) };
}
function listBackups() {
  const dir = path.join(DATA_DIR, 'yedekler'); try { return fs.readdirSync(dir).filter(f => f.endsWith('.json.gz')).sort().reverse().map(f => ({ name: f, size: fs.statSync(path.join(dir, f)).size, at: fs.statSync(path.join(dir, f)).mtimeMs })); } catch { return []; }
}
const backupPath = name => (/^sayim-yedek-[\w-]+\.json\.gz$/.test(name) ? path.join(DATA_DIR, 'yedekler', name) : null);

module.exports = { init, all, one, run, tx, dump, writeBackup, listBackups, backupPath, DATA_DIR, SQLITE_FILE, kind: () => (MYSQL ? 'mysql' : 'sqlite'), TABLES };
