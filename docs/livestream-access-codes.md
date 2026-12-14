# Kode menonton dan perangkat

Satu tiket Simfoni memberi satu tempat menonton. Semua harga memakai aturan yang sama. Dua pembelian berisi lima dan dua tiket dengan email yang sama memberi tujuh tempat. Spasi di ujung email dan perbedaan huruf besar diabaikan. Titik dan tanda plus tetap dibedakan.

Setelah Finance menyetujui pembayaran, pembeli mendapat kode enam digit lewat email. WhatsApp hanya memuat informasi pesanan dan tautan. Kode bisa dipakai lagi sampai siaran berakhir sesuai jadwal operator. Jika email belum datang, cek folder spam dan tunggu satu menit sebelum meminta lagi. Sepuluh kesalahan kode dalam 15 menit memicu jeda. Login yang berhasil tidak dihitung sebagai kesalahan.

Buka /livestream dengan email pembelian dan kode. Di Perangkat aktif, pilih perangkat yang ingin dikeluarkan. Tab di browser yang sama berbagi satu tempat selama memakai cookie yang sama. Browser atau profil lain dihitung terpisah. Setelah koneksi hilang selama 90 detik, tempat bisa digunakan kembali. Sesi masuk berlaku paling lama enam jam. Jika habis, masuk lagi dengan kode yang sama.

Operator dapat mencabut sebagian hak menonton setelah panitia menyelesaikan kasusnya. Tindakan ini tidak mengirim uang. Dalam pesanan tersebut, perangkat aktif yang masuk lebih dulu tetap mendapat tempat. Pesanan lain tetap berlaku. Tiket digital baru tidak memakai PDF. Pembelian lama dengan PDF tetap memiliki hak sebelumnya.

## Catatan pengelola situs

- Migrasi 046 menambah view stream_slots serta kolom untuk label perangkat, jumlah yang dicabut, dan riwayat alokasi PDF. Pemesanan pertama dalam satu acara menentukan kode bersama per email. Setiap pesanan menyimpan salinan terenkripsi AES-GCM yang terikat ke ID pesanan serta hash bcrypt. Pembuatan kode dan pemilihan tempat memakai kunci transaksi PostgreSQL.
- Simpan STREAM_ACCESS_CODE_SECRET terpisah untuk UAT dan production. Jangan menggantinya saat masih ada kode aktif. Rotasi memerlukan pencadangan, dekripsi dan enkripsi ulang dalam transaksi, uji pemulihan, lalu pergantian kunci terkoordinasi.
- Penjualan dan pemutaran video diperiksa terpisah. Uji kapasitas dan pemutaran harus berlaku sampai jadwal selesai. Tautan YouTube yang dibuka di luar situs tidak bisa dibatasi oleh situs. Token video yang sudah diterbitkan bisa tetap berlaku hingga habis masa berlakunya.
- Jika rilis perlu ditarik, pertahankan tabel, view, dan data tambahan. Jangan kembalikan pengiriman kode lewat WhatsApp atau pembatasan lama satu perangkat. Hentikan perubahan operator yang terdampak dan terapkan perbaikan lanjutan tanpa memulihkan backup di atas transaksi baru.
