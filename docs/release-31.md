# Perpindahan jadwal Symphony of Faith

Jadwal resmi adalah Minggu, 7 Maret 2027, pukul 19.00–22.00 WIB di Tiara Convention Hall, Medan. Basis perubahan c7466a2. Semua uji transaksi memakai PostgreSQL lokal. Jangan mengulang pembelian di situs utama untuk menguji rilis.

## Pemeriksaan jadwal

1. Gunakan koneksi langsung ke database yang dituju. Cocokkan SOF_EVENT_ID dengan panitia dan jalankan `node scripts/reschedule-preflight.mjs --preflight`. Periksa jam check-in terpisah dan tanggal siaran di dasbor penyedia. Hentikan jika ada lebih dari satu acara dengan judul yang sama.
2. Buat dump privat baru. Pulihkan ke database lokal terpisah. Jalankan `node scripts/reschedule-preflight.mjs --dry-run` di salinan. Dua putaran harus menghasilkan jumlah yang sama dan transaksi uji harus dibatalkan. Bandingkan juga sidik data ID, QR, hash file, stok dan jumlah alokasi dengan sumber sebelum pindah.
3. Pastikan worker dapat membaca ORDER_REJECTED sebelum mengaktifkan pemicu 053. Siapkan build dan periksa Preview. Pindahkan jadwal dan kode aplikasi dalam satu jendela rilis. Gunakan runner scripts/migrate.mjs dengan DB_TARGET, SOF_EVENT_ID dan konfirmasi migrasi yang sesuai setelah persetujuan. Jangan menjalankan seed. Jika migrasi terakhir gagal, pertahankan 052 dan perbaiki ke depan.
4. Jalankan `node scripts/reschedule-preflight.mjs --postflight`. Cocokkan jumlah pesanan, pembayaran, alokasi, donasi, identitas, akses dan sesi. Cek domain utama, tanggal di metadata dan halaman, akses panitia dan antrean tanpa mengirim pesan atau membuat transaksi. Jangan rollback ke build yang masih mencantumkan Februari. Bila perlu pulihkan kode dengan jadwal Maret, pertahankan semua transaksi sesudah peralihan.
5. Pantau jumlah reservasi lewat waktu, bukti tertahan, umur antrean, delivery UNKNOWN, klaim, heartbeat dan kegagalan unggah. Gunakan agregat tanpa alamat, nomor, token atau isi bukti. GitHub Actions diminta berjalan tiap lima menit, tetapi riwayat 17–18 Desember menunjukkan selang beberapa jam. Pada Hobby, cron Vercel tetap harian. Gunakan Run workflow jika tertinggal. Jangan aktifkan pengingat sebelum interval terbukti stabil. Jangan kirim ulang pesan yang telah diterima penyedia.

## Tiket dan pemberitahuan

985 PDF lokal bertanggal Februari. Simpan aslinya. Pesanan dan email memberi tanggal terbaru. Untuk mencetak ulang, cocokkan ID, kategori, payload QR, hash lama dan baru dalam manifest privat. Perlu persetujuan panitia sebelum mengganti aset. Jangan pernah membuat alokasi kedua.

Tidak ada pengiriman massal di migrasi. Setelah operator menyetujui, gunakan daftar privat pesanan CONFIRMED acara terkait di luar demo, verifikasi ulang penerima dan kelompokkan berdasarkan email yang dinormalisasi. Catat kunci unik penerima dan versi jadwal 20270307 di daftar pengiriman sebelum mengirim. Pisahkan sent, unknown dan gagal. Periksa riwayat penyedia sebelum mencoba lagi. Jangan sertakan kode atau lampiran dalam pengumuman.

> Jadwal Symphony of Faith berubah menjadi Minggu, 7 Maret 2027, pukul 19.00–22.00 WIB di Tiara Convention Hall, Medan. Tiket dan kode akses yang masih aktif tetap berlaku. Anda tidak perlu membeli atau membayar lagi. Jika perlu bantuan, hubungi panitia di 0823-7921-9493.

## Bukti teknis

|Prioritas|Status kode|Penyebab dan lokasi|Uji|
|---|---|---|---|
|P0-01|FIXED / BLOCKED PDF|Jadwal terpisah, lib/schedule.ts:1 dan 052-reschedule.sql:1|R01, R18, dua restore dan tes alias|
|P0-02|BLOCKED ketepatan waktu|Cron lambat, lib/orders.ts:5 dan 053-order-rejected-mail.sql:1|R04, R14, dua worker|
|P1-03|FIXED|Tautan pesan ulang kosong, lib/payment-mail.ts:145|R05, payment-mail-db|
|P1-04|FIXED|Nama sama, components/donation-form.tsx:67|R06, customer-ux|
|P1-05|FIXED|Status basi, lib/payment-help.ts:63|R04, payment-recovery|
|P1-06|FIXED|Pilihan pembayaran, components/payment-help.tsx:8|R03, R05|
|P0-07|ALREADY_FIXED batas slot|app/api/livestream/access/route.ts:69|R07, uji beban terpisah dari video|
|P1-08|FIXED|Bukti dikecualikan, app/api/donations/[id]/receipt/route.ts:24|R10, payment-recovery|
|P1-09|FIXED|Riwayat terikat sesi, lib/live-giving.ts:30|R09, R15|
|P1-10|FIXED|Total halaman kosong, lib/live-giving.ts:142|R11|
|P1-11|FIXED|Urutan feed, lib/live-giving.ts:107|R12, 35 dan 100 persetujuan|
|P1-12|FIXED|Bukti rusak, lib/payment-proof.ts:5 dan app/api/livestream/giving/route.ts:234|R13|
|P1-13|FIXED|Cakupan email, app/api/livestream/giving/route.ts:323|R08, R15, penyedia lokal|
|P1-14|FIXED|Hitung mundur baru, components/event-countdown.tsx:24|R02, jam terkontrol|
|P1-15|FIXED|CTA hanya venue, app/page.tsx:219|R16|
|P2-16|FIXED|Teks berulang, lib/event-content.ts:6|R17|
|P2-17|FIXED|Hierarki, app/globals.css dan app/concert.css:2433|R17|

Daftar tiket menampilkan jenis, harga dan ketersediaan. Rincian akses tetap di dialog. Kontribusi menjelaskan sekali bahwa pemberian tidak termasuk tiket. Pesanan kedaluwarsa memisahkan “Pesan tiket lagi” dan “Minta bantuan panitia” agar pembeli yang sudah transfer tidak membayar ulang. Judul memakai Instrument Serif (--font-display), teks dan kontrol memakai Figtree (--font-body, --font-ui). Gunakan scripts/visual31.mjs before pada build asal dan after pada build baru. Simpan screenshot lokal di artifacts/screenshots/v31 tanpa data pembeli.
