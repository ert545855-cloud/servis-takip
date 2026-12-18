# Yiğit Operasyon · Sayım

Ümraniye Şampiyonları altyapısı üzerine kurulan sayım uygulaması. Adres: **https://sayim.yigitoperasyon.store**

- **Sayım:** Lokasyon seçilip sayım başlatılır. Telefon kamerasıyla barkodlar art arda okutulur. Aynı ürün tekrar okutulunca yeni satır açılmaz, miktar önceki kaydın üstüne eklenir. Koli/paket için "her okutmada miktar sor" seçeneği, elle yazma ve barkod tabancası desteği, son okutmayı geri alma vardır. İnternet koparsa okutmalar telefonda bekletilir, bağlantı gelince gönderilir. Aynı sayıma birden çok kişi aynı anda okutabilir; ekranlar canlı güncellenir.
- **Lokasyonlar:** Depo, mağaza, raf, bölge, araç tanımlanır. Sayımlar ve arıza/talepler lokasyona bağlanır.
- **Elden teslim:** Barkod okutucu (kamera ya da tabanca) ile ürünler teslim listesine eklenir, "ELDEN TESLİM ET" ile seçili lokasyonun stoğundan düşülür. Elden teslim stoğu yalnızca azaltır; lokasyon seçilmez (kullanıcının lokasyonu, yoksa ürünün bulunduğu lokasyon). Teslim geçmişinde kimin hangi ürünü verdiği ve kişi bazında özet görülür.
- **Stok:** Lokasyonun son tamamlanan sayımı − sonraki elden teslimler.
- **Çevrimdışı:** İnternet yokken okutmalar ve teslimler telefonda saklanır; bağlantı gelince, her gece 00:00'da ve (Android'de) uygulama kapalıyken arka planda sunucuya aktarılır. Sunucu aynı işlemi iki kez işlemez.
- **Gün sonu:** Her gece 00:30'da biten gün kapanır, Excel ekli gün sonu raporu e-postayla gider.
- **Arıza ve talep:** Başlık, lokasyon, ürün (barkod okutarak), miktar, öncelik, sorumlu, açıklama, fotoğraf. Durum: Açık → İşlemde → Beklemede → Tamamlandı / İptal. Yorumlar ve hareket geçmişi.
- **Ürün kataloğu:** Excel'den toplu yükleme (Barkod, Ürün Adı, Ürün Kodu, Birim, Kategori sütunları). Katalogda olmayan barkod da sayılır, adı sonradan girilir.
- **Excel:** Sayım raporu (özet + satırlar + okutma hareketleri), tüm sayımlar ve lokasyon bazlı son stok, arıza/talep listesi, ürün listesi, tam yedek.
- **E-posta:** Yeni arıza/talep, durum değişikliği ve yorum bildirimleri; biten sayımın Excel ekli raporu; isteğe bağlı günlük özet.

## Teknik

- Node.js 22.13+ (önerilen 24) + Express. Veritabanı SQLite (`node:sqlite`, ek kurulum yok).
- Veritabanı dosyası `DATA_DIR` klasöründe tutulur (varsayılan: `~/sayim-data/sayim.db`); uygulama yeniden yayınlansa da silinmez.
- **Hesaplar:** Herkes "Hesap aç" ile e-postası ve şifresiyle başvurur; başvuru yöneticiye düşer (uygulamada ve e-postayla). Yönetici onaylayınca hesap açılır. `ADMIN_EMAIL` adresiyle (varsayılan basemirhan28@gmail.com) açılan hesap onay beklemeden yönetici olur.
- **Madde kodu:** Katalogda olmayan barkod okutulunca fiyat etiketindeki madde kodu (K, Ş, E, Z, R, B, M + rakam, ör. M0046369) ve ürün adı kamerayla okunur (Ümraniye Şampiyonları'ndaki etiket okuyucu), kontrol edilip kaydedilir. Madde koduyla da okutma yapılabilir.

## Ortam değişkenleri

| Değişken | Açıklama |
|---|---|
| `APP_URL` | `https://sayim.yigitoperasyon.store` (e-postalardaki bağlantılar için) |
| `DATA_DIR` | *(İsteğe bağlı)* Veritabanı klasörü |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | E-posta için SMTP (Hostinger e-posta: `smtp.hostinger.com`, port `465`) |
| `MAIL_FROM` | Gönderen adres (SMTP'de genelde `SMTP_USER` ile aynı) |
| `BIRD_API_KEY` | SMTP yerine Bird ile göndermek için |
| `ADMIN_EMAIL` | Onay beklemeden yönetici olacak e-posta |

## Yerelde çalıştırma

```bash
npm install
npm start   # http://localhost:3000
```
