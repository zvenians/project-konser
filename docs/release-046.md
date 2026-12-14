# Pemeriksaan 14 Desember 2026

|Prioritas|Masalah dan cara mengecek|Perbaikan dan pengujian|
|---|---|---|
|P0|Pemeriksaan penjualan juga menutup siaran ketika QRIS kedaluwarsa.|Pisahkan syarat, periksa sampai akhir acara. Uji readiness dan presale DB.|
|P0|Memulai siaran membaca sumber video lama.|Periksa sumber dan waktu akhir yang sedang disimpan. Uji aktivasi.|
|P0|Nama bank lolos sebagai nomor transaksi.|Periksa format, angka, nomor lama, dan benturan saat dua petugas menyetujui. Uji QRIS dan transaksi.|
|P0|Nomor salah tidak bisa diperbaiki dengan aman.|Admin mencatat bukti dan alasan. Trigger menyimpan kedua nomor. Uji operations-release-db dan ledger.|
|P0|Pembayaran terlambat hanya bisa dicatat.|Admin dapat membuka kembali kasus LATE jika nilai sesuai dan stok ada. Uji ulang dua kali. Finance tetap harus memeriksa bukti.|
|P0|Kunci kode menonton bisa memakai kunci cron.|Wajib kunci tersendiri sebelum penjualan. Uji presale DB.|
|P1|Kode berbeda untuk email sama.|Kunci transaksi per acara dan email. Uji pembelian 5 + 2.|
|P1|Kode masuk variabel WhatsApp.|Hanya kirim tautan dan nomor pesanan. Uji delivery-provider.|
|P1|Batas global mengabaikan jumlah tiket.|Hitung jumlah sah per pesanan. Uji 20 perangkat.|
|P1|Pindah perangkat mengeluarkan semua penonton.|Akhiri perangkat pilihan saja. Uji keluar dan masuk kembali.|
|P1|Pembelian sebagian tidak bisa dicabut.|Kurangi jumlah per pesanan dan cek nilai lama. Uji pencabutan sebagian dan penuh.|
|P1|Login berhasil menghabiskan batas kesalahan harian.|Pisahkan batas permintaan dan percobaan salah. Uji claim dan keamanan.|
|P1|Kode berakhir pada waktu tetap.|Ikuti perubahan jadwal operator. Uji waktu akhir bawaan.|
|P2|Jumlah terjual tidak mengurangi sisa batas penjualan di admin.|Jumlahkan tiket yang ditahan dan terjual. Tanpa batas ditampilkan sebagai teks.|
|P2|UAT masih mewajibkan PDF untuk tiket digital.|Periksa kode, perangkat, referensi dan alokasi secara terpisah.|
|P2|CSV tidak membedakan paket lama dan digital.|Tambahkan jenis tiket dan waktu WIB.|
|P3|Pesan kesalahan dan petunjuk sulit dipahami.|Perjelas langkah berikutnya di layar admin dan pembeli. Uji browser dua bahasa.|

Semua uji transaksi memakai database terpisah. Hasil beban API tidak membuktikan kualitas video atau kapasitas penyedia email. Periksa pengiriman aktual di dasbor penyedia. Jangan mengubah nomor transaksi lama tanpa riwayat uang masuk.
