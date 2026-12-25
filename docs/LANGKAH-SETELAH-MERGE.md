# Langkah setelah merge (perbaikan bug dampak tinggi 1–17)

Ikuti urutannya. Langkah 1–3 wajib, supaya tidak ada yang terkunci keluar dashboard.

## 1. Tunggu deploy selesai, lalu login ulang
- Setelah merge, Vercel otomatis deploy ke crmaiadsy.com.
- Semua orang akan diminta **login ulang sekali** (sesi lama belum punya token).
- Username dan password sama seperti sebelumnya. Saat login pertama, password
  otomatis disimpan dalam bentuk hash.
- Cek halaman: Dashboard, Customers, Follow-up, Pipeline, Broadcast, Settings
  (status WA), Products. Semua harus tampil seperti biasa.
- Pendaftaran akun baru sekarang **ditutup**. Untuk membuat akun tim:
  set env `ALLOW_REGISTER=true` di Vercel, daftarkan akunnya di halaman login,
  lalu hapus lagi env itu.

## 2. (Disarankan) Tambah env baru di Vercel
- `AUTH_SECRET` = teks acak panjang (minimal 32 karakter). Dipakai untuk menandatangani
  sesi login. Kalau tidak diisi, sistem memakai SUPABASE_SERVICE_KEY (tetap aman).
  Mengisi/mengganti nilai ini membuat semua orang login ulang sekali.

## 3. Kunci database dari anon key
- Jalankan `sql/2026-12-25-kunci-database.sql` di Supabase CRM (SQL Editor),
  **hanya setelah langkah 1 berhasil**.
- Sebelum itu, cek `.env` server Baileys di VPS (dan sistem lain yang menulis ke
  database CRM): pastikan memakai **service key**, bukan anon key. Kalau ada yang
  pakai anon key, sistem itu berhenti setelah SQL ini dijalankan.
- Cara membatalkan ada di bagian bawah file SQL.

## 4. (Disarankan) Index anti-dobel
- Jalankan `sql/2026-12-25-anti-dobel.sql`. Jalankan dulu query "cek"-nya;
  kalau ada baris yang keluar, jangan hapus manual, kirim hasilnya ke Claude.

## 5. Ganti semua secret (nilai lama sudah terlanjur ada di repo publik)
Ganti dengan nilai acak baru. Lakukan per secret, kedua sisi berdekatan waktunya.

| Env | Ganti di Vercel (crmaiadsy) | Ganti juga di |
|---|---|---|
| `WEBHOOK_SECRET` | ya | `.env` server Baileys di VPS, lalu restart Baileys. Kalau beda, WA berhenti kirim/terima. |
| `CRON_SECRET` | ya (cron Vercel otomatis pakai nilai baru) | crontab VPS kalau memanggil `/api/followup-sender` atau `node followup-sender.js` |
| `TRACKING_WEBHOOK_SECRET` | **baru, wajib diisi** | pengirim webhook resi (akuisisitracking), header `x-webhook-secret` |

Catatan:
- Sampai `TRACKING_WEBHOOK_SECRET` diisi, webhook resi dari akuisisitracking
  ditolak (401). Tracking resi tetap jalan lewat cron tiap 15 menit.
- Setelah env diganti di Vercel, klik Redeploy supaya nilai baru dipakai.
- Kalau AI key (Anthropic/MWAPI) pernah disimpan di tabel users dan database
  sempat terbuka, sebaiknya ganti juga key-nya di penyedia lalu simpan ulang di Settings.

## 6. Arahkan chat WA masuk ke crmaiadsy.com (no. 17)
Log Vercel 24 jam terakhir: 0 panggilan ke `/api/webhook-baileys`, jadi chat
pelanggan belum masuk ke project ini.
1. Di VPS, buka konfigurasi server Baileys untuk nomor-nomor CRM (file `.env`
   atau config pm2). Cari variabel alamat webhook (biasanya bernama
   `WEBHOOK_URL` atau sejenisnya).
2. Isi dengan `https://www.crmaiadsy.com/api/webhook-baileys`
   (pakai www: crmaiadsy.com tanpa www dialihkan ke www; jangan pakai alamat
   *.vercel.app yang diproteksi login). Pengirim webhook resi juga pakai www.
3. Pastikan `WEBHOOK_SECRET` di VPS sama dengan di Vercel (langkah 5).
4. Restart Baileys (mis. `pm2 restart <nama>`).
5. Kirim WA tes dari nomor pelanggan yang ada di tabel customers ke nomor produk.
   Di Vercel → Logs, harus muncul baris dari `/api/webhook-baileys`.
6. Kalau server Baileys yang sama juga dipakai Botwa (CS AI), jangan ubah
   webhook nomor-nomor Botwa; hanya nomor produk CRM.

## 7. Lepas project Vercel lama
Project lama (ifenn-s-projects) masih tersambung ke repo ini. Putuskan Git-nya
atau hapus cron-nya, supaya tidak ikut menjalankan FU dengan kode lama.

---

# Satu sumber data (orders) — setelah PR "satu sumber data"

1. `sql/2026-12-25-kolom-order-id.sql` — boleh sebelum atau sesudah merge.
   Menambah kolom `order_id` di jadwal FU dan mengisinya untuk jadwal lama.
2. Merge PR-nya.
3. `sql/2026-12-25-rapikan-nomor-hp.sql` — sesudah merge. Merapikan nomor lama ke 62xxx.
   Query terakhir di file itu menampilkan customer yang masih dobel (satu orang
   tercatat dua kali dengan format beda). Kalau ada, jangan hapus manual.
