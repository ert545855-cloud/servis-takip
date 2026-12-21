/* Sayım: uygulama kabuğu ve okuyucu dosyaları önbellekte; API her zaman ağdan.
   Arka plan aktarımı: telefonda bekleyen okutmalar ve elden teslimler, internet gelince (uygulama kapalı olsa bile,
   destekleyen tarayıcılarda) ve gün sonunda sunucuya gönderilir. Sunucu aynı işlemi iki kez işlemez. */
const V = 'sayim-v9';
const SHELL = ['/', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-maskable-512.png', '/vendor/zxw/zxing-reader.js', '/vendor/zxw/zxing_reader.wasm'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting())); });
// etiket okuma (OCR) dosyaları da internetsiz çalışsın diye arka planda bir kez indirilir (~6 MB)
const WARM = ['/vendor/tess/tesseract.min.js', '/vendor/tess/worker.min.js', '/vendor/tess/tesseract-core-simd-lstm.wasm.js', '/vendor/tess/tur.traineddata.gz'];
const warm = () => caches.open(V).then(async c => { for (const u of WARM) { try { if (!(await c.match(u))) { const r = await fetch(u); if (r.ok) await c.put(u, r); } } catch (_) {} } });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())); warm(); });
self.addEventListener('fetch', e => {
  const req = e.request; const u = new URL(req.url);
  if (req.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  if (u.pathname.startsWith('/vendor/')) {
    e.respondWith(caches.open(V).then(async c => { const m = await c.match(req); if (m) return m; const r = await fetch(req); if (r.ok) c.put(req, r.clone()); return r; }));
    return;
  }
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then(r => { const cp = r.clone(); caches.open(V).then(c => c.put('/', cp)); return r; }).catch(() => caches.match('/')));
    return;
  }
  e.respondWith(fetch(req).then(r => { if (r.ok && /\.(png|svg|webmanifest|js|wasm)$/.test(u.pathname)) { const cp = r.clone(); caches.open(V).then(c => c.put(req, cp)); } return r; }).catch(() => caches.match(req)));
});

/* ---- arka plan aktarımı ---- */
function idbGet(k) {
  return new Promise(res => {
    try {
      const r = indexedDB.open('sayim', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => { const q = r.result.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(undefined); };
      r.onerror = () => res(undefined);
    } catch (_) { res(undefined); }
  });
}
async function pushPending() {
  const p = await idbGet('pending'); if (!p) return;
  const post = (url, body) => fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (p.deliveries && p.deliveries.length) { const r = await post('/api/deliveries/batch', { deliveries: p.deliveries }); if (r.status >= 500) throw new Error('sunucu'); }
  if (p.receipts && p.receipts.length) { const r = await post('/api/receipts/batch', { receipts: p.receipts }); if (r.status >= 500) throw new Error('sunucu'); }
  for (const id of Object.keys(p.scans || {})) {
    const q = p.scans[id]; if (!q || !q.length || id.startsWith('off-')) continue; // telefonda açılan sayımı uygulama aktarır
    const r = await post(`/api/counts/${id}/scan-batch`, { scans: q.map(x => ({ barcode: x.barcode, qty: x.qty, cid: x.cid, name: x.name || undefined, code: x.code || undefined, zone_id: x.zone_id || undefined })) });
    if (r.status >= 500) throw new Error('sunucu');
  }
  // açık sekmelere haber ver: kendi listelerini temizlesinler
  for (const c of await self.clients.matchAll()) c.postMessage({ type: 'synced' });
}
self.addEventListener('sync', e => { if (e.tag === 'veri-aktar') e.waitUntil(pushPending()); });
self.addEventListener('periodicsync', e => { if (e.tag === 'gun-sonu') e.waitUntil(pushPending()); });
self.addEventListener('message', e => { if (e.data === 'aktar') e.waitUntil(pushPending().catch(() => {})); });
