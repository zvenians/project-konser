# Operasional akses konser · 15 Desember 2026

## Sebelum rilis

Gunakan PostgreSQL 17 lokal khusus pengujian di 127.0.0.1 port 58431 dengan akun postgres dan Node 24. Jalankan npm ci, npx playwright install chromium, lalu npm run verify:release. Jangan salin kredensial production ke CI. Pengujian transport memakai penyedia lokal. Uji QR asli memerlukan manifest privat terpisah.

Cadangkan masing-masing database ke berkas privat. Pulihkan ke database kosong dan cocokkan jumlah akun, transaksi, penerimaan, donasi, hak akses, kode, alokasi dan sidik jari inventaris. Terapkan 047 lalu 048 di salinan sebelum menerapkan ke sumber. Periksa lagi setelah migrasi. Jika aplikasi bermasalah, kembalikan alias ke build sebelumnya dan pertahankan kolom serta catatan baru. Jangan menimpa transaksi dengan dump lama. Pantau pesanan yang masih menunggu dan antrean STREAM_ACCESS sebelum memproses ulang.

## Akses dan pengiriman

- Kode berlaku per acara dan email pembelian. Satu tiket memberi satu sesi browser aktif. Beberapa tab bisa berbagi cookie. Browser berbeda dan profil privat dapat memakai slot terpisah. Ini tidak membatasi pembagian tautan video di luar situs.
- Kunci saat ini memakai STREAM_ACCESS_CODE_SECRET. Untuk transisi tersedia STREAM_ACCESS_CODE_PREVIOUS_SECRET dan kunci lama CRON_SECRET. Simpan kunci lama di penyimpanan rahasia selama migrasi. Kode yang masih sah tetap dapat diperiksa lewat hash. OTP pemulihan via email hanya berlaku lima menit.
- Untuk tiket gabungan lama, 048 hanya memulihkan izin yang didukung keputusan panitia sebelum pembelian dan alokasi PDF yang cocok. Periksa kategori yang belum jelas di Pengaturan. Jangan memakai katalog hari ini sebagai bukti lama.
- Batas bawaan Brevo 300 percobaan per 24 jam. Pekerjaan biasa sampai 270, kode akses sampai 285, OTP sampai 300. Pengiriman ulang 1.000 email sekaligus tidak tertampung. Pantau dasbor Brevo dan antrean. Jangan mengulang pesan UNKNOWN tanpa mencocokkan riwayat penyedia.
- Jadwal pemulihan GitHub tiap 10 menit dapat terlambat. Periksa waktu eksekusi terakhir, antrean dan webhook, termasuk saat cron Vercel harian tidak berjalan. Cari finance.review_uncertain, stream.db_unavailable, stream.access_failed dan stream.playback_provider_failed di log Vercel. Periksa transaksi sebelum mencoba lagi.

## Hasil uji singkat

Jalankan node scripts/livestream-load.mjs dengan LIVESTREAM_LOAD_DATABASE_URL menunjuk database postgres di localhost. Tanpa SOF_LOAD_SECONDS, skrip hanya menjalankan lonjakan singkat. Uji login terpisah memakai SOF_LOGIN_LOAD=1000 dan node tests/stream-login-db.mjs. Gunakan database lokal yang sama seperti pengujian rilis.

Pada pengujian lokal, 1.000 login melalui fungsi server dengan konteks browser uji memerlukan 5.420 / 7.788 / 7.989 ms pada p50 / p95 / p99. Pengujian API memakai cookie uji, PostgreSQL lokal, dua koneksi aplikasi dan satu koneksi pengamatan. Semua 7.800 permintaan dari lima gelombang selesai di bawah batas klien 10 detik setelah optimasi. Pengukuran ini tidak membuktikan kapasitas Vercel, Neon, penyedia video, maupun pengiriman email.

| Sesi | Masuk p95 (ms) | Cek sesi p95 (ms) | Sambung ulang p95 (ms) |
|---|---:|---:|---:|
| 100 | 1109 | 641 | 660 |
| 250 | 2152 | 996 | 883 |
| 500 | 3868 | 1696 | 1922 |
| 750 | 5026 | 2928 | 2538 |
| 1000 | 6123 | 3852 | 3651 |

Dengan jeda rata-rata 21,5 detik, perkirakan sekitar 502 ribu pengecekan untuk 1.000 penonton selama tiga jam, di luar login dan percobaan ulang. Uji tiga jam dihentikan sesuai permintaan. Tetap minta bukti kapasitas dan pemutaran sumber konser sebelum mengaktifkan siaran.
