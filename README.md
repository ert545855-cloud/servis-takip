# Yiğit Operasyon · Sayım

Ümraniye Şampiyonları altyapısı üzerine kurulan sayım uygulaması. Adres: **https://sayim.yigitoperasyon.store**

- **Sayım:** Lokasyon seçilip sayım başlatılır. Telefon kamerasıyla barkodlar art arda okutulur. Aynı ürün tekrar okutulunca yeni satır açılmaz, miktar önceki kaydın üstüne eklenir. Koli/paket için "her okutmada miktar sor" seçeneği, elle yazma ve barkod tabancası desteği, son okutmayı geri alma vardır. İnternet koparsa okutmalar telefonda bekletilir, bağlantı gelince gönderilir. Aynı sayıma birden çok kişi aynı anda okutabilir; ekranlar canlı güncellenir.
- **Lokasyonlar:** Depo, mağaza, raf, bölge, araç tanımlanır. Sayımlar ve arıza/talepler lokasyona bağlanır.
- **Elden teslim:** Barkod okutucu (kamera ya da tabanca) ile ürünler teslim listesine eklenir, "ELDEN TESLİM ET" ile seçili lokasyonun stoğundan düşülür. Elden teslim stoğu yalnızca azaltır; lokasyon seçilmez (kullanıcının lokasyonu, yoksa ürünün bulunduğu lokasyon). Teslim geçmişinde kimin hangi ürünü verdiği ve kişi bazında özet görülür.
- **Mal kabul:** Gelen ürünler okutulur, "STOĞA EKLE" ile seçilen lokasyonun stoğuna eklenir (tedarikçi, irsaliye no isteğe bağlı). İnternetsiz de çalışır.
- **Stok:** Lokasyonun son tamamlanan sayımı + sonraki mal kabuller − sonraki elden teslimler; fiyatı olan ürünlerde TL değeri. Birden çok lokasyonda "Tüm lokasyonlar (toplam)" görünümü lokasyon dökümüyle gelir. Teslim ve "Otomatik" mal kabul aynı ürün için aynı lokasyonu kullanır: teslim ürünün stoğu olan yerden düşer, mal kabul eksiye düşmüş yeri kapatır.
- **Fark raporu:** Sayım ekranında sistemdeki stok listesi Excel olarak yüklenir (Barkod ya da Madde Kodu, Miktar, isteğe bağlı Fiyat); eksik/fazla adet ve TL tutarı çıkar, Excel indirilir.
- **Fiyat:** Etiketteki fiyat (Nakit/Peşin satırı) kamerayla okunur; ürün kataloğunda, sayım, teslim ve stok raporlarında TL tutarları gösterilir.
- **Kör sayım:** Sayım açarken seçilir. Sayanlar o lokasyonun stoğunu göremez (yönetici hariç); sayım bitince sistem stoğu kendiliğinden alınır ve fark raporu açılır, Excel'e de eklenir.
- **Bölgeler:** Sayım "A1-A10", "Raf 1, Raf 2" gibi bölgelere bölünür, her bölge bir kişiye atanır. Okutmalar seçili bölgeye yazılır; kim nerede, kaç ürün saydı ve hangi bölgeler bitti canlı görünür. Sayım Excel'inde Bölgeler sayfası olur.
- **Ürün geçmişi:** Stok, ürünler ve sayım ekranından ürüne dokununca: lokasyon bazında stok ve tüm hareketler (okutma, sayım sonucu, teslim, mal kabul), kim/ne zaman.
- **Yetkiler:** Yönetici dışındaki her kullanıcıya ayrı ayrı yetki verilir: Sayıma katılma, Sayım yönetimi, Elden teslim, Mal kabul, Ürün ve lokasyon, Raporlar, Arıza ve talep. Hazır seviyeler: Tam yetki, Sayımcı, Sayım sorumlusu, Depo, Teslim/satış, Raporcu. Yetkiler sunucuda da denetlenir; menüde yalnız yetkili olunan bölümler görünür. Yetkisi ayarlanmamış eski hesaplar raporlar dışındaki her şeyi yapabilir.
- **Arıza kodu ve teslim formu:** Her kayda kod verilir (ARZ-00012, TLP-00003). Arızaya müşteri adı/telefonu yazılır, barkodlu "Arıza kayıt fişi" yazdırılıp müşteriye verilir. Müşteri geldiğinde Elden Teslim'de kod okutulur ya da yazılır: kayıttaki ürün ve müşteri bilgisi gelir, teslim onaylanınca kayıt "teslim edildi" olarak kapanır (aynı kodla ikinci teslim yapılamaz). "Stoktan düş" işareti kaldırılırsa müşterinin kendi ürünü stoğa dokunmadan verilir. Her teslim için yazdırılabilir Elden Teslim Formu (teslim eden, teslim alan, tarih, arıza kodu, ürünler, imza alanları).
- **Haftalık arıza raporu:** Arıza & Talep → Haftalık rapor: açılan/kapanan/açık kalan, ortalama çözüm süresi, günlere, lokasyona ve sorumluya göre dağılım, en çok arıza veren ürünler; Excel ve yazdır. E-posta açıksa her pazartesi 08:30'da geçen haftanın raporu gönderilir.
- **Performans:** Kişi bazında okutma, elden teslim, mal kabul, kapatılan sayım, arıza/talep sayıları ve saatlik çalışma grafiği (yönetici herkesi, kullanıcı kendini görür).
- **Kamera:** Barkod çerçevede görünüp ~2 saniyede okunamazsa (3. deneme) uygulama otomatik fotoğraf çeker; fotoğrafta barkodu, madde kodunu, adı ve fiyatı arar ve doldurur. 📸 düğmesiyle elle de fotoğraf çekilebilir.
- **Çevrimdışı:** İnternet yokken okutmalar ve teslimler telefonda saklanır; bağlantı gelince, her gece 00:00'da ve (Android'de) uygulama kapalıyken arka planda sunucuya aktarılır. Sunucu aynı işlemi iki kez işlemez.
- **Gün sonu:** Her gece 00:30'da biten gün kapanır, Excel ekli gün sonu raporu e-postayla gider.
- **Arıza ve talep:** Başlık, lokasyon, ürün (barkod okutarak), miktar, öncelik, sorumlu, açıklama, fotoğraf. Durum: Açık → İşlemde → Beklemede → Tamamlandı / İptal. Yorumlar ve hareket geçmişi.
- **Ürün kataloğu:** Excel'den toplu yükleme (Barkod, Ürün Adı, Madde Kodu, Fiyat, Birim, Kategori sütunları). Katalogda olmayan barkod da sayılır, adı sonradan girilir.
- **Excel:** Sayım raporu (özet + satırlar + okutma hareketleri), tüm sayımlar ve lokasyon bazlı son stok, arıza/talep listesi, ürün listesi, tam yedek.
- **E-posta:** Yeni arıza/talep, durum değişikliği ve yorum bildirimleri; biten sayımın Excel ekli raporu; isteğe bağlı günlük özet.

## Teknik

- Node.js 22.13+ (önerilen 24) + Express.
- **Veritabanı:** `MYSQL_*` değişkenleri girildiyse Hostinger MySQL kullanılır; girilmediyse `DATA_DIR` içindeki SQLite dosyası (varsayılan `~/sayim-data/sayim.db`, yeniden yayında silinmez).
- **MySQL'e geçiş:** MySQL boşsa ve SQLite dosyasında veri varsa, ilk açılışta tüm tablolar tek işlemde MySQL'e kopyalanır, satır sayıları tablo tablo karşılaştırılır; tutmazsa geri alınır ve uygulama açılmaz (veri kaybı olmaz). Eski dosya `sayim-mysql-oncesi-<tarih>.db` olarak saklanır.
- **Yedek:** Her gece 03:00'ten sonra tüm veritabanı sıkıştırılmış JSON olarak `DATA_DIR/yedekler` klasörüne yazılır, 30 gün saklanır. Ayarlar → Veritabanı ve yedekler'den elle yedek alınır ve indirilir.
- **Sıfırlama:** Ayarlar → Tüm verileri sıfırla (yalnızca yönetici, SIFIRLA yazarak). Önce tam yedek alınır; isteyen yöneticinin hesabı ve uygulama ayarları dışında her şey silinir. Telefonlardaki bekleyen eski kayıtlar ve önbellek kendiliğinden temizlenir, sıfırlamadan önceki çevrimdışı kayıtlar sunucuya alınmaz.
- **Hesaplar:** Herkes "Hesap aç" ile e-postası ve şifresiyle başvurur; başvuru yöneticiye düşer (uygulamada ve e-postayla). Yönetici onaylayınca hesap açılır. `ADMIN_EMAIL` adresiyle (varsayılan basemirhan28@gmail.com) açılan hesap onay beklemeden yönetici olur.
- **Madde kodu:** Katalogda olmayan barkod okutulunca fiyat etiketindeki madde kodu (K, Ş, E, Z, R, B, M + rakam, ör. M0046369) ve ürün adı kamerayla okunur (Ümraniye Şampiyonları'ndaki etiket okuyucu), kontrol edilip kaydedilir. Madde koduyla da okutma yapılabilir.

## Ortam değişkenleri

| Değişken | Açıklama |
|---|---|
| `APP_URL` | `https://sayim.yigitoperasyon.store` (e-postalardaki bağlantılar için) |
| `DATA_DIR` | *(İsteğe bağlı)* Veritabanı klasörü |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | E-posta için SMTP (Hostinger e-posta: `smtp.hostinger.com`, port `465`) |
| `MAIL_FROM` | Gönderen adres (SMTP'de genelde `SMTP_USER` ile aynı) |
| `BIRD_API_KEY` | Bird ile göndermek için (anahtarda **emails** yetkisi olmalı). Gönderen varsayılan olarak `sayim@mail.yigitoperasyon.store` (Bird'de doğrulanmış alan adı). Bird SMTP isterseniz ayrıca `SMTP_HOST=eu1.smtp.bird.com` (anahtar `bk_us1_` ile başlıyorsa `us1.smtp.bird.com`) yeterli; kullanıcı `bird`, şifre bu anahtar olur. |
| `ADMIN_EMAIL` | Onay beklemeden yönetici olacak e-posta |
| `MYSQL_HOST` | Hostinger'da `127.0.0.1` |
| `MYSQL_PORT` | *(İsteğe bağlı)* varsayılan `3306` |
| `MYSQL_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD` | hPanel → Veritabanları → MySQL'de oluşturulan bilgiler |

## Yerelde çalıştırma

```bash
npm install
npm start   # http://localhost:3000
```
