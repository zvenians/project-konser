# Symphony of Faith v3.2 — pembayaran dan regresi

Cabang `codex/sof-v32-payment`, dari `main` dan `origin/main` pada `83cd0dae8bd6e86ee940e4e322512dc56439b068`. SHA hasil dan daftar perubahan ada di paket bukti. Pengujian memakai salinan bersih tanpa berkas lingkungan asli, Node 24, PostgreSQL 17 di loopback, data sintetis, penyimpanan S3 lokal dan transport pengiriman uji. Tidak ada rilis, PR, migrasi produksi, transfer, pengiriman ke pelanggan atau perubahan pada PDF resmi.

## Hasil per temuan

### 01 · FIXED — menit mendatang
Di jam uji 8 Maret 00.00.10 WIB, input 00.01 semula lolos karena tambahan satu menit. `lib/qris-review.ts:102–155` memeriksa kalender, zona eksplisit, presisi menit dan jam acuan tanpa toleransi. Instant disimpan sebagai timestamptz. Input WIB 23.59 dan 00.00 masing-masing menunjuk 16.59 dan 17.00 UTC pada 7 Maret. Menit berikutnya, 29 Februari 2027, tahun nol, 24.00 dan input berdetik ditolak. Dua tes batas yang semula gagal sekarang lulus di `tests/payment-window.test.mjs`.

### 02 · FIXED — pembayaran, unggah dan verifikasi
Sebelumnya pengurangan 60 detik meloloskan menit sebelum order. Menit struk kini mewakili interval [awal, awal + 60 detik), jendela pembayaran mencakup kedua ujung. Interval di luar jendela ditolak. Jika hanya beririsan, petugas harus mencocokkan detik pada mutasi dan memberi konfirmasi tersendiri. Jangan mencentang jika detik belum diketahui. Nominal serta referensi tetap divalidasi. Trigger unggah 049 berlaku terpisah, pemeriksaan sesudah batas unggah tetap bisa dilakukan atas bukti tepat waktu. Pemulihan memakai batas baru, waktu awal tetap ada untuk perbandingan. Waktu pengembalian diperiksa terhadap awal peninjauan refund, tanpa transfer otomatis. Jam database diperiksa ulang sesudah kunci diperoleh di `app/actions.ts:694,822` dan `lib/payment-exception-actions.ts:100,260`. Bukti di payment-window, payment-workers, payment-recovery dan integrasi QRIS.

### 03 · FIXED — struk dan mutasi berbeda
Dulu kasus manual terbuka bisa menyerap laporan baru atau selisih 23.59 dan 00.00 membuat pemulihan macet. `lib/payment-help.ts:74–103` dan migrasi 054 memisahkan jumlah, catatan, zona, bukti, referensi dan waktu asli dari verifikasi. Kolom historis merchant_paid_at di payment_help_requests berisi waktu dari struk. Nilai merchant yang sah disimpan pada payment_exceptions dan bank_receipts. Tidak ada penulisan ulang laporan lama. `components/receipt-comparison.tsx:7` menunjukkan selisih. `lib/payment-exception-actions.ts:196–353` mengunci transaksi dulu, menolak jalur kasus manual jika laporan aktif ada, meminta verifikasi identitas dan alasan jika berbeda serta menyimpan jejak sebelum/sesudah. Pembukaan ulang tetap membutuhkan bukti dan approval terpisah. Tes payment-recovery membuktikan dua kiriman, kasus lain, selisih, stok habis, pemulihan dan percobaan ulang.

### 04 · BLOCKED — berkas aktif dan jadwal pintu
`scripts/reschedule-preflight.mjs:27` membedakan jam lama, jam khusus, pasangan kosong/tidak sah, acara lain serta jadwal aplikasi. Pemeriksaan penyedia eksternal tetap terpisah. Script reschedule diuji pada database sintetis. Jangan menjalankan ulang migrasi 052 pada data aktif. Tes reschedule-scan dan checkin-window mencakup batas jadwal, dua order, tiket lama, scan ganda dan pencabutan. Tanggal konser 7 Maret 2027 dekat tautan unduh di `app/orders/[id]/page.tsx` dan `app/tickets/delivery/[id]/page.tsx`.

Semua 985 PDF arsip lokal memiliki hash sesuai manifest dan QR unik terbaca. VVIP 77, VIP 77, Gold 177, Silver 277, Reguler 377. Semuanya masih bertanggal Februari. Ini tidak membuktikan tanggal berkas aktif di R2. Unduhan satuan, ZIP, klaim dan lampiran memakai berkas yang tersimpan. Jangan mengubah QR atau mengirim ulang massal. Panitia perlu memastikan jam pintu dan aset aktif sebelum rilis. Belum ada bukti jam lama di database asli untuk membuat koreksi per event.

### 05 · FIXED — empat formulir waktu
`components/payment-time.tsx:11` memakai picker asli dan batas jam server, dengan pembaruan saat kembali ke halaman. Struk menerima WIB/WITA/WIT, preview berlabel WIB. Mutasi, pembukaan ulang dan pengembalian memakai WIB. Tidak mengisi otomatis waktu transfer atau menambah input ke unggah biasa. Tes payment-review-ui menyetel zona, menit, batas dan konfirmasi. Bukti gambar empty, valid dan recovery.

### 06 · FIXED — dialog persetujuan
`components/payment-review-actions.tsx:80,154` membedakan tagihan dari jumlah yang diketik, menampilkan selisih, waktu, nomor dan referensi. Nominal berbeda menghentikan persetujuan. Perubahan nilai membatalkan centang. Respons pengecekan referensi lama diabaikan, kendala layanan tidak ditampilkan sebagai referensi aman. Konfirmasi memeriksa ulang versi bukti. Enam tes browser komponen 05–06 yang semula gagal kini lulus. Lihat error dan dialog.

### 07 · FIXED — tindakan saat gagal
`lib/payment-help.ts:107`, `lib/payment-exception-actions.ts:17`, `app/admin/reconciliation/page.tsx:47` dan `app/actions.ts` memisahkan input salah, waktu batas, bukti, konflik referensi, versi usang, rollback dan hasil simpan yang belum diketahui. Akses tanpa bukti kepemilikan tidak mengungkap isi pesanan. Periksa hasil di server sebelum mencoba ulang jika koneksi terputus. Tes payment-recovery, payment-workers, qris-ledger dan rollback stok. Tidak ada pengulangan pengiriman dari dalam transaksi.

### 08 · FIXED — donasi kedaluwarsa
Sebelumnya donatur yang sudah transfer dapat diarahkan membuat donasi kedua. `components/donation-payment.tsx:5`, `app/donations/[id]/page.tsx`, `components/live-giving.tsx` dan `app/api/donations/[id]/help/route.ts:9` membedakan belum bayar, penolakan, kehabisan kesempatan, pemeriksaan dan bantuan. Otorisasi berbeda untuk donasi publik dan ruang tonton. Kasus memakai sumber DONATION. Sesudah verifikasi, browser mengunduh bukti donasi PDF Rp12.345 tanpa email. Tes donation-help, donation-status dan qris-integration. Bukti gambar expired.

### 09 · FIXED — tanggal antrean
`app/admin/transactions/page.tsx:37` menjelaskan tanggal bukti terbaru atau pembuatan bila belum ada bukti. Ini bukan waktu pembayaran. Tanggal rusak diberi peringatan, rentang terbalik tetap diurutkan. `lib/admin-transactions.ts:60,80,97` memakai pemilihan bukti stabil dengan ID, awal hari WIB inklusif sampai awal hari berikutnya eksklusif untuk daftar dan total. Tes transaction-dates mencakup batas lintas tengah malam. Tidak ada mode tanggal baru yang mengubah arti ekspor.

### 10 · FIXED — riwayat donasi
`lib/giving.ts:14` mengunci zona Asia/Jakarta dan format 24 jam, `components/live-giving.tsx:281,671` mengumumkan halaman, memberi nama tombol dan memindahkan fokus setelah data halaman baru masuk. Sebelumnya riwayat mengikuti zona perangkat. Detail tetap diambil berdasarkan ID dan total terpisah dari halaman.

### 11 · FIXED — detail tiket dan navigasi
`components/ticket-picker.tsx` menampilkan rasio per tiket dan total sesuai jumlah pilihan, membedakan kapasitas dan stok. Paket email tidak menjanjikan PDF. `app/page.tsx` serta `components/public-navigation.tsx` memakai target penjualan aktif saat tiket fisik habis. Hierarki kebijakan lebih ringkas, bantuan lewat panitia tetap tersedia. Bukti event-cta, organizer-support, browser pengguna dan gambar ticket-390/1440.

### 12 · FIXED — timer dan koneksi
`components/reservation-countdown.tsx:21` memperbarui waktu sesudah kembali dari aplikasi bank, menyediakan ulang baca status saat gagal dan menjaga draf. `components/event-countdown.tsx:58` menyatukan permintaan berulang dan melewatkan tab tersembunyi. Masalah tambahan ditemukan saat fokus kembali segera setelah gagal koneksi. Pembaruan fokus kedua sempat hilang dan menyebabkan halaman tidak mengikuti perubahan fase. Sekarang ada satu pembaruan susulan. Tes countdown-retry, status-refresh dan countdown-browser. Live tidak dinyatakan aktif dari jam konser saja.

### 13 · FIXED — persaingan transaksi
`lib/payment-help.ts:53` dan `lib/payment-exception-actions.ts:60,196,359` menggunakan urutan sumber lalu kasus. Risiko siklus kunci pada kode awal bukan bukti deadlock produksi. Tes dua koneksi PostgreSQL `tests/payment-workers.test.mjs:147` menahan kunci hingga batas unggah dan menguji pemulihan serentak. Tes transactions, checkout-hardening, shared-inventory dan qris-ledger memeriksa kepemilikan, duplikasi, alokasi, benturan referensi lintas donasi dan tiket serta antrean pengiriman. Tidak ada retry pengiriman dari transaksi pembayaran.

### 14 · BLOCKED — ketepatan pengiriman nyata
`lib/delivery-monitor.ts:3`, kedua route cron dan `app/admin/deliveries/page.tsx:86` mencatat eksekusi terakhir, kode HTTP, durasi, status nonaktif, antrean, penundaan, pembatalan dan pengingat yang mulai dikirim dalam 15 menit sejak masuk antrean. Itu bukan bukti pesan diterima. `lib/delivery-worker.ts:163` dan tes payment-workers menahan penerimaan tak pasti sebagai UNKNOWN. Simulasi proses mati sesudah penyedia menerima pesan tidak mengirim ulang. Tes email lokal bukan bukti pengiriman Brevo.

Riwayat GitHub yang diperiksa pada 20 Desember menunjukkan jeda sekitar 5 jam 50 menit antara eksekusi yang berhasil. Jadwal lima menit tidak menjamin frekuensi nyata. Sebelum rilis, periksa DELIVERY_RECOVERY_ENABLED, hasil HTTP job delivery dan expire secara terpisah, usia antrean tertua, pengingat yang dibatalkan dan catatan penyedia. Jika terlambat, jalankan sekali workflow recovery yang sudah ada setelah memastikan tidak ada proses aktif, lalu periksa antrean. Cocokkan UNKNOWN secara manual memakai referensi dan bukti provider sebelum memutuskan kirim ulang. Jangan meneruskan ulang massal atau menandai Delivered tanpa bukti.

### 15 · FIXED — akses tonton dan ucapan donasi
Hak berbasis jumlah tiket sudah ada. Hasil integrasi 52 klien, 5 diterima dan 47 ditolak. Satu slot bisa dipakai kembali setelah logout, hak 5 menjadi 7 lalu kembali ke 5 setelah pencabutan. Tes live-giving-db memeriksa identitas, publikasi, privasi, duplikasi, persaingan unggah dan peringkat. `lib/live-giving.ts:115–161`, `lib/giving.ts:28` dan `components/live-giving.tsx:131` kini membedakan riwayat 100 terbaru dan jumlah ucapan baru berdasarkan cursor, membatasi tampilan berturut-turut dan tidak mengulang antrean saat tersambung lagi. Nilai seperti Rp150.000 dinormalisasi sebagai rupiah utuh. Tidak ada tiket diterbitkan karena donasi. Uji sesi lokal dan gambar pemutar simulasi tidak membuktikan kapasitas siaran eksternal.

## Tampilan dan perbaikan tambahan

- **FIXED** Buka pesanan menunggu verifikasi pada lebar 390. Warna teks diwarisi dari latar gelap sehingga sulit dibaca di panel krem. `app/concert.css:3697` dan seterusnya memberi warna teks gelap, batas input, fokus, kontras ikon kalender dan tombol bantuan. Bandingkan mobile-review dan mobile-recovery. ID lengkap yang memenuhi kolom kini dikirim sebagai nilai tersembunyi dan halaman tetap menampilkan nomor pendek.
- **FIXED** Ulangi permintaan bantuan dengan angka yang sama tetapi isi bukti berbeda. Data awal tidak boleh tertimpa atau dianggap pembaruan sukses. `lib/payment-help.ts:74` membandingkan zona, MIME dan byte bukti tanpa menuliskannya ke log. Tes payment-recovery mempertahankan satu laporan.
- **FIXED** Pemeriksaan bukti JPG, PNG, WebP dengan EXIF dan batas 3.999.999, 4.000.000 serta 4.000.001 byte, berkas kosong, rusak dan HEIC. `lib/buyer-access.ts` dan `components/payment-help.tsx` menjelaskan konversi HEIC. Batas 4 MB tetap dalam satuan desimal. Tes qris-payment, akses privat, rollback penyimpanan dan status hasil simpan tak pasti.
- **FIXED** Pada WebKit lokal, CSP menaikkan URL aset loopback HTTP ke HTTPS, sehingga halaman tanpa CSS dan dialog tidak aktif. `scripts/visual32.mjs:10` memetakan permintaan HTTPS origin lokal ke server uji lewat Playwright dan memeriksa stylesheet sebelum menilai tampilan. Tidak ada perubahan CSP aplikasi atau koneksi eksternal. Ukuran transfer WebKit lewat jalur ini tidak mewakili jaringan.
- **NOT_REPRODUCED** Pada matriks Playwright lokal tidak ditemukan overflow horizontal lebih dari satu piksel atau error JavaScript yang tidak ditangani. Chromium, Firefox, WebKit, ID dan EN, masing-masing enam halaman pada 320, 360, 390, 430, 768, 1024 dan 1440 piksel. Total 252 kombinasi. Halaman utama, checkout, klaim, donasi, login admin, dan akses riwayat donasi. Uji terpisah mencakup keyboard, penutupan dialog, ukuran font 200%, 768 × 390, preferensi gerak terbatas, alur transaksi dan akses role. Pembesaran font bukan uji zoom browser fisik.
- **BLOCKED** Belum ada hasil perangkat fisik iOS/Android, keyboard virtual atau pembaca layar langsung, semua kombinasi menu per role dan browser, audit semua mode kontras OS atau siaran nyata. Pengujian ini tidak menyimpulkan seluruh kemungkinan kondisi sudah lulus.

## Pengukuran lokal

| Beban | p50 | p95 | p99 | Hasil |
| --- | ---: | ---: | ---: | --- |
| Reservasi 1.000 permintaan | 177 ms | 287 ms | 308 ms | 77 alokasi, 923 kehabisan stok, 77 kembali |
| Pesan ulang 1.000 permintaan | 377 ms | 635 ms | 665 ms | 77 alokasi, 923 kehabisan stok, 77 kembali |
| Masuk 1.000 sesi | 2.096 ms | 3.165 ms | 3.258 ms | 1.000 berhasil |
| Heartbeat 1.000 sesi | 1.868 ms | 2.737 ms | 2.817 ms | 1.000 berhasil |
| Sambung ulang 1.000 sesi | 1.622 ms | 2.529 ms | 2.619 ms | 1.000 berhasil |

Pengujian SQL reservasi menggunakan pool 8. Beban API ruang tonton menggunakan pool 2, tiga koneksi teramati termasuk pemantau. Tidak ada penunggu lock saat sampel tiga fase 1.000 sesi diambil. Tidak ada permintaan melewati 10 detik dalam tiga sampel ini. Sesi dan pembayaran diuji terpisah. Pengukuran ini tidak mengukur siaran tiga jam, jaringan produksi atau kapasitas layanan email. Pada pengukuran awal Chromium, halaman utama ID mentransfer sekitar 265 kB JavaScript, jumlah pergeseran layout yang teramati 0,0014. Hasil mentah per rute ada di paket uji. Ini bukan metrik lapangan.

## Prosedur rilis yang belum dijalankan di produksi

1. Pastikan target Neon dan scope storage. Ambil backup terenkripsi dan uji pemulihan di database terpisah. Simpan jumlah sebelum migrasi per status pesanan, donasi, tiket, alokasi, receipt, laporan bantuan dan hak akses. Catat total finansial per status. Cocokkan versi migrasi sampai 053 dan pastikan tidak ada perubahan skema lain yang bentrok.
2. Jalankan `node --experimental-strip-types scripts/reschedule-preflight.mjs --preflight` memakai akun read-only, SOF_EVENT_ID, DATABASE_URL serta SOF_PDF_MANIFEST privat dengan ID, kelas, hash file, hash QR, status, jumlah alokasi dan visual_date. Verifikasi setiap berkas aktif termasuk unduhan ulang, lampiran dan ZIP. Tanpa manifest, hitungan unverified tidak boleh diartikan lulus. Cocokkan jadwal pintu dengan panitia, jam penyedia dan kode akses aktif. Tunda koreksi jadwal bila nilai sebelumnya tidak sama dengan bukti.
3. Uji `db/migrations/054-payment-reports.sql` dua kali dengan ON_ERROR_STOP pada hasil restore, lalu jalankan melalui runner migrasi proyek sekali pada target yang disetujui sebelum kode baru. Migrasi menambah tiga kolom laporan, pelindung perubahan dan tabel pemantauan. Tidak ada perubahan historis pada struk, transaksi, QR atau stok. Gunakan lock timeout pendek dan jadwalkan ulang jika tabel sibuk. Jangan paksa transaksi aktif berhenti.
4. Cocokkan ulang hitungan, jumlah uang, trigger dan versi skema serta periksa `--postflight`. Periksa hasil cron delivery dan expire berikutnya. Jangan memakai transaksi asli untuk uji. Tinjau pemeriksaan browser privat sebelum peluncuran.
5. Jika aplikasi bermasalah, kembalikan artefak aplikasi sebelumnya, biarkan kolom dan log tetap ada. Bila ada laporan baru dengan selisih, tahan pemrosesan manual kasus itu sampai versi yang bisa membaca seluruh data tersedia. Bila migrasi gagal sebelum COMMIT, rollback transaksi tersebut. Bila sambungan putus saat commit, periksa skema, trigger dan catatan migrasi sebelum mengulang. Jangan menimpa transaksi sesudah backup.

## Pemeriksaan akhir

- Instalasi bersih dari lockfile, lint, TypeScript dan next build. Pengujian rilis lengkap dijalankan dahulu. Setelah perubahan, tahap lint, TypeScript, unit dan build dijalankan langsung, lalu `npm run verify:release -- --integration-only` dengan SOF_SHOTS menguji hasil build. Pengujian endpoint tambahan dilakukan terpisah setelah perbaikan origin.
- Untuk reproduksi, gunakan worktree bersih tanpa berkas env production dan cluster PostgreSQL lokal disposable di 127.0.0.1 port 58431. Set SOF_TEST_PG_BIN ke binari PostgreSQL, RECOVERY_TEST_MODULE ke modul PGlite terisolasi, DATABASE_URL ke sof_operations_test lokal, DB_TARGET=development, REAL_TRANSACTIONS_ENABLED=false. Nonaktifkan transport email dan WhatsApp. Periksa nama host dan database sebelum memulai. Jangan pernah mengarahkan perintah ini ke Neon production.
- Jalankan `npm ci`, `npm run lint`, `npx tsc --noEmit`, `npm test`, `npm run build`, lalu `npm run verify:release` dengan SOF_SHOTS di folder privat uji. Untuk bantuan pesanan dan donasi gunakan `node scripts/visual31.mjs after --payment-help`. Pengukuran terpisah memakai reservation-load dan livestream-load pada cluster yang sama, dengan basis data temporer masing-masing.
- `tests/payment-mail-db.mjs` lulus menggunakan PGlite di luar dependensi aplikasi. Transpor pengiriman disimulasikan. Sesi video sungguhan selama tiga jam, pembayaran riil dan pengiriman ke pelanggan tidak dijalankan.

## Temuan tambahan saat pengujian browser

- **FIXED** Pada build Next.js, sebuah laporan donasi sah semula mendapat HTTP 403. Untuk mereproduksi, buka donasi kedaluwarsa dengan cookie tamu yang sah, pilih bantuan, isi nominal dan kirim. URL internal dari Next.js dapat berbeda dari host yang dibuka pengguna. `app/api/donations/[id]/help/route.ts:14` memeriksa origin terhadap host permintaan seperti jalur donasi LIVE, mewajibkan HTTPS di luar loopback, menolak lintas situs dan membatasi pembacaan body hingga 1.024 byte meski panjang tidak tercantum. Hak akses pemilik dan batas frekuensi tetap diperiksa. `tests/donation-help.test.mjs` mencakup host berbeda, HTTP, lintas situs dan payload terlalu besar. `tests/expired-help.browser.mjs` memeriksa formulir pesanan WITA serta bantuan donasi sampai sesudah muat ulang dan menghitung laporan tersimpan.

## Keputusan untuk peninjau

| Bagian | Kesiapan berdasarkan bukti |
| --- | --- |
| Waktu QRIS dan validasi Finance | Siap ditinjau. Menit mendatang ditolak dan batas ambigu meminta konfirmasi. |
| Pemulihan pesanan dan donasi | Siap ditinjau dengan migrasi 054. Perbedaan harus direkonsiliasi petugas sebelum verifikasi. |
| PDF aktif | Belum dapat dinyatakan sesuai. Verifikasi manifest terhadap file aktif dan status alokasi. |
| Check-in | Logika lolos di database uji. Jadwal pintu acara asli dan QR aktif menunggu pemeriksaan. |
| Email | Penanganan kegagalan lokal lulus. Frekuensi aktual dan pengiriman dari domain asli perlu pemeriksaan operasional. |

Tidak ada perubahan harga, kuota, payload QRIS, aturan masuk atau pengaturan penjualan. Tidak ada data asli dipakai untuk simulasi checkout.

## Hasil eksekusi pada 20 Desember 2026

| Pemeriksaan | Hasil |
| --- | --- |
| npm ci, npm run lint, npx tsc --noEmit, npm run build | PASS. Lint endpoint dan pemeriksaan TypeScript diulang setelah perbaikan origin. |
| npm test | 343 lulus, 0 gagal, 0 dilewati |
| Migrasi 054 | Dua kali BEGIN dan COMMIT pada salinan uji. Tidak mengubah baris transaksi |
| verify:release | PASS pada pengujian terintegrasi. Termasuk 11 suite DB, 13 tes donasi LIVE, integrasi staf, pembeli, Finance, antrean dan alur QRIS. |
| Browser pada komponen pembayaran | 7 lulus, 0 gagal, 0 dilewati. Termasuk selisih struk lintas tengah malam dan konfirmasi ulang |
| Browser visual | 252 kombinasi tanpa temuan overflow horizontal atau error halaman pada rute yang diuji. 19 pasang gambar sebelum dan sesudah, ditambah dua tampilan bantuan donasi |
| Bantuan sesudah patch origin | PASS pada build W4VSP7I2uTWH2JfQ8rAHd. Pesanan dan donasi sama-sama HTTP 200, satu laporan per transaksi. Status tetap ada setelah muat ulang pada 390 px ID dan 1440 px EN |
| Uji pengiriman | 15/15 pemeriksaan relay uji, tanpa akses provider asli |

Jalankan pemeriksaan terakhir terhadap snapshot staging dengan konfigurasi produksi yang sesuai sebelum promosi. Laporan dan gambar tersamarkan berada di paket bukti terpisah. SHA mencakup laporan ini.
