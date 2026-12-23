# Paket WangPay — Payment Gateway QRIS Bikinan Sendiri

Paket ini berisi source WangPay, sistem pembayaran QRIS yang dibuat sendiri
di atas QRIS GoBiz / GoPay Merchant. Bukan Midtrans, Xendit, atau Tripay,
dan bukan payment gateway resmi berlisensi. Uang pembeli masuk langsung ke
akun GoPay Merchant milikmu, tanpa fee per transaksi dari pihak ketiga.

## Cara kerjanya

1. Pembeli membuat order top up di website kamu.
2. WangPay membuat QRIS dinamis dari QRIS statis merchant kamu, nominalnya
   ditambah kode unik Rp1–Rp99. Contoh: top up Rp10.000 menjadi total bayar
   Rp10.020. Kode unik itulah penanda order di mutasi merchant.
3. Listener GoBiz memantau mutasi pembayaran masuk, hanya saat ada order
   yang menunggu, lalu mencocokkan nominal mutasi yang persis sama dengan
   total order dan waktunya masih di dalam jendela order.
4. Kalau cocok, order ditandai lunas dan saldo pembeli dikreditkan lewat
   API panel toko kamu. Satu mutasi hanya bisa melunasi satu order.
5. Order di atas Rp100.000 tidak dilunasi otomatis, masuk antrean review
   manual demi keamanan.

## Isi paket

- `wangpay/server.mjs` — server utama WangPay (Node.js, port 3010 lokal).
- `wangpay/qris_tool.py` — pembuat QRIS dinamis dari payload QRIS statis.
- `wangpay/struk.py` — pembuat gambar struk pembayaran. Ganti nama toko,
  domain, dan nomor WA di dalamnya dengan milikmu.
- `wangpay/secrets.example.json` — contoh konfigurasi, salin jadi
  `secrets.json` lalu isi dengan kredensialmu sendiri.
- `wangpay/payload.example.txt` — contoh tempat payload QRIS statis,
  salin jadi `payload.txt`.
- `wangpay/data.example.json` — struktur data awal, salin jadi `data.json`.
- `wangpay/requirements.txt` — dependensi Python.
- `gobiz-listener/listener.mjs` — pencocok mutasi GoBiz ke order WangPay.
- `gobiz-listener/gobiz.js` — modul API GoBiz (lisensi MIT, lihat LICENSE).
- `gobiz-listener/login.mjs` — login manual GoBiz untuk membuat token sesi.
- `gobiz-listener/.env.example` — contoh konfigurasi login GoBiz.
- `systemd/` — contoh unit layanan wangpay + gobiz-listener dan potongan
  konfigurasi nginx.

## Yang sengaja dikeluarkan dari paket

Kredensial dan data pemilik aslinya tidak ikut: file `.env`, `secrets.json`
asli, payload QRIS asli, token/cookie/sesi GoBiz, data order dan transaksi
nyata, bukti pembayaran, gambar QR dan struk lama, log, `node_modules`,
lingkungan Python `.venv`, dan semua file backup. Semua itu harus kamu buat
sendiri dengan akunmu.

## Syarat

- Akun GoPay Merchant / GoBiz aktif atas namamu sendiri, lengkap dengan
  QRIS statis merchant.
- VPS Linux dengan Node.js versi 18 ke atas dan Python 3.
- Domain + HTTPS untuk website toko kamu, nginx sebagai reverse proxy.
- Panel toko yang punya API untuk mengkredit saldo user. Kode bawaan
  disiapkan untuk panel API bergaya new-api (`/api/user/self`,
  `/api/redemption/`); kalau panelmu beda, sesuaikan fungsi kredit saldonya
  di `server.mjs`.

## Cara pasang

Jalankan di VPS kamu, satu perintah per langkah.

1. Salin folder paket ke server:

   `sudo cp -r wangpay gobiz-listener /opt/`

2. Pasang dependensi listener:

   `cd /opt/gobiz-listener && npm install --omit=dev`

3. Buat lingkungan Python WangPay dan pasang dependensinya:

   `cd /opt/wangpay && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`

4. Siapkan konfigurasi WangPay dari contohnya:

   `cd /opt/wangpay && cp secrets.example.json secrets.json && cp payload.example.txt payload.txt && cp data.example.json data.json && mkdir -p qr proofs struk`

5. Isi `secrets.json` dengan kredensial panelmu, dan `payload.txt` dengan
   payload QRIS statis merchant kamu (hasil decode gambar QRIS statismu).
   Lalu kunci izinnya:

   `chmod 600 /opt/wangpay/secrets.json /opt/wangpay/payload.txt /opt/wangpay/data.json`

6. Siapkan konfigurasi login GoBiz:

   `cd /opt/gobiz-listener && cp .env.example .env && chmod 600 .env`

   Isi `.env` dengan nomor HP atau email akun GoBiz kamu sendiri.

7. Login GoBiz sekali secara manual untuk membuat token sesi:

   `cd /opt/gobiz-listener && node login.mjs`

   Ikuti petunjuk OTP-nya. Token tersimpan otomatis di `.gopay_cache.json`.
   Listener tidak pernah login otomatis; kalau token kedaluwarsa dan refresh
   gagal, ulangi langkah ini.

8. Pasang layanan systemd:

   `sudo cp systemd/wangpay.service systemd/gobiz-listener.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now wangpay gobiz-listener`

9. Tempel potongan `systemd/nginx-pay.conf.example` ke blok server HTTPS
   domain kamu, lalu muat ulang nginx:

   `sudo nginx -t && sudo systemctl reload nginx`

10. Cek kesehatan layanan:

    `curl http://127.0.0.1:3010/health`

    Harus menjawab `{"ok":true,"service":"wangpay"}`.

## Variabel yang wajib kamu isi

Di `wangpay/secrets.json`:

- `panel_base` — alamat API panel toko kamu.
- `panel_user` dan `panel_password` — akun admin layanan di panel.
- `panel_user_id` — ID user admin layanan itu.
- `panel_access_token` — token akses panel.
- `admin_token` — token acak panjang buatanmu, dipakai listener untuk
  memanggil endpoint pelunasan WangPay. Jangan dibagikan.
- `ext_secret` — secret acak panjang untuk integrasi eksternal.

Di `wangpay/payload.txt`: payload QRIS statis merchant kamu.

Di `gobiz-listener/.env`: `GOPAY_LOGIN_METHOD` (`otp` atau `password`),
lalu `GOPAY_PHONE` untuk OTP, atau `GOPAY_EMAIL` + `GOPAY_PASSWORD` untuk
login password. `QRIS_STRING` dan `PRICE_AMOUNT` hanya untuk demo modul
GoBiz, bukan untuk listener produksi.

## Integrasi order dan kredit saldo

- Website kamu membuat order lewat endpoint order WangPay di jalur `/pay/`,
  pembeli diarahkan membayar QRIS dinamis yang dihasilkan.
- Status order bisa dipolling dari endpoint order yang sama; sesudah lunas,
  struk pembayaran tersedia di jalur struk order tersebut.
- Pelunasan dipicu listener lewat `POST /admin/gobiz-fulfill` dengan header
  `x-admin-token` berisi `admin_token` dari `secrets.json`. Endpoint ini
  hanya untuk listener lokal, jangan dibuka ke publik.
- Kredit saldo dilakukan WangPay lewat API panel: membuat kode redeem dari
  akun admin layanan, lalu kode itu ditebus untuk user tujuan. Kalau sistem
  saldomu berbeda, ganti bagian ini dengan API kredit saldomu sendiri dan
  pastikan idempoten: satu order hanya boleh terkredit sekali.

## Batasan yang harus kamu tahu

- Ini bukan payment gateway resmi berlisensi. Tidak ada jaminan dari
  penyedia, tidak ada SLA, dan aturan GoBiz bisa berubah sewaktu-waktu
  sampai listener berhenti bekerja.
- Mutasi GoBiz tidak membawa order ID, nama pengirim, atau catatan. Satu-
  satunya penanda order adalah nominal total yang unik. Pembeli wajib
  membayar nominal persis sampai rupiah terakhir; salah nominal berarti
  tidak terlunasi otomatis.
- Dua order aktif tidak boleh punya total yang sama; sistem menjaga ini
  dengan kode unik, tapi order manual di luar sistem bisa bertabrakan.
- Token sesi GoBiz bisa kedaluwarsa dan butuh login manual ulang. Selama
  token mati, pembayaran masuk tidak terlunasi otomatis.
- Order besar di atas Rp100.000 sengaja tidak otomatis, harus direview
  manual. Jangan naikkan batas ini tanpa paham risikonya.
- Jaga `secrets.json`, `.env`, dan `.gopay_cache.json` seperti kata sandi:
  izin 600, jangan masuk git, jangan dibagikan. Siapa pun yang memegang
  token GoBiz bisa membaca mutasi merchant kamu.
- Uji dulu dengan nominal kecil Rp1.000 dari akunmu sendiri sebelum
  menerima pembayaran pembeli.
