# Kontribusi dan pemulihan pembayaran

Versi dasar f6d013d. Daftar lengkap file bisa dilihat dengan `git diff --name-status f6d013d HEAD`.

## Pengaturan

Di Donasi, administrator dapat mengatur Persembahan Sukacita, nominal minimum dan maksimum, deskripsi dua bahasa, donasi di ruang tayang, peringkat, ucapan dan pengingat. Setiap perubahan memerlukan alasan. Enam program tetap memakai harga katalog. Batas teknis Rp1–Rp10.000.000 mengikuti [panduan Bank Indonesia](https://www.bi.go.id/id/publikasi/ruang-media/cerita-bi/Pages/panduan-praktis-qris.aspx). Sesuaikan lagi jika penyedia merchant menetapkan batas berbeda.

Donasi saat siaran, peringkat dan ucapan awalnya nonaktif. Gunakan akun penonton dengan sesi aktif dan email pembelian. Bukti masuk ke antrean Finance yang sama. Cocokkan nominal, referensi dan waktu dengan riwayat merchant sebelum menyetujui. Donasi hanya mengubah catatan dana. Peringkat memakai total yang diizinkan tampil per pembeli per acara. Jika sama, yang mencapai total lebih awal berada di atas, lalu identitas internal yang stabil. Nama terbaru yang memenuhi syarat ditampilkan. Data anonim, disembunyikan atau dikecualikan tidak ikut dihitung. Pembaruan dapat tertunda satu periode polling dan cache empat detik.

Jika pembeli sudah membayar setelah waktu pemesanan habis, buka Rekonsiliasi. Pastikan identitas, bukti dan catatan merchant cocok. Periksa stok sebelum memulihkan reservasi. Pemulihan belum menerbitkan tiket. Jika stok kosong, hubungi pembeli untuk penyelesaian manual. Jangan menyuruh pembeli membayar ulang. Hanya catat refund yang sudah dilakukan dan diverifikasi panitia.

## Rilis dan pemulihan

1. Backup terpisah UAT dan production. Pulihkan ke database berbeda, bandingkan sidik data sebelum dan sesudah menjalankan migrasi dua kali. Terapkan 049-giving, 050-payment-recovery dan 051-payment-mail berurutan dengan penguncian migrasi. Jangan kirim email dari salinan.
2. Hindari worker lama memproses MAIL selama pergantian versi. Uji halaman publik, akses tanpa login, pembatasan peran, laporan dan log sesudah rilis. Aktifkan fitur siaran hanya setelah panitia memeriksa konfigurasi. Lihat [panduan email](payment-mail.md) untuk kuota dan pengingat.
3. Jika terjadi masalah, matikan fitur baru dan pengingat. Untuk rollback, hentikan pengiriman, nonaktifkan pemicu baru dan pisahkan antrean MAIL dari worker lama. Kembalikan versi Vercel sebelumnya. Biarkan data, riwayat, hash tiket, bukti dan antrean tetap tersimpan. Jangan mengembalikan backup di atas transaksi baru. Pulihkan backup di database terpisah untuk rekonsiliasi.

## Bukti uji lokal

- `npm run verify:release` menggunakan PostgreSQL lokal, penyimpanan S3 uji dan transport email/WhatsApp uji. Uji tambahan PGlite dijelaskan di payment-mail.md. RECOVERY_TEST_MODULE menunjuk URL file modul PGlite lokal.
- Checkout tanpa login, penolakan dan unggah ulang, persetujuan bersamaan, konflik stok, unduhan privat, klaim, laporan, pembatasan peran dan pengembalian kuota diuji dengan data sintetis. Rp12.345 diuji pada basis data dan PDF, tanpa transfer.
- `SOF_GIVING_LOAD=1` pada tests/live-giving-db.mjs menguji handler dan PostgreSQL lokal dengan delapan koneksi. Untuk 100/250/500/1.000 permintaan bersamaan, p95 61/49/74/279 ms, nol galat. Pengukuran ini terpisah dari beban akses video.
- scripts/livestream-load.mjs dengan SOF_LOAD_SECONDS=60 menjalankan 7.800 permintaan bertahap, kemudian 2.842 permintaan selama satu menit. Nol galat. Pada 1.000 sesi, p95 masuk / heartbeat / sambung kembali 7.179 / 3.728 / 3.232 ms. Baseline lokal 6.123 / 3.852 / 3.651 ms. Waktu masuk lebih tinggi dalam run ini. Saat beban berkelanjutan p95 16,2 ms, maksimal tiga koneksi terpantau dan nol penunggu lock. Ini mengukur API lokal dengan pemutaran simulasi. Kapasitas media nyata, Neon dan Vercel tidak diukur.
- Tidak ada paket baru. Polling, operasi penyimpanan, email dan kueri tetap memakai kuota layanan. Pengingat tetap mati sampai frekuensi pemanggilan scheduler dapat dibuktikan.
