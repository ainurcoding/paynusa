# Threat Model: Alur Top-up PayNusa

- **Versi:** 0.3
- **Tanggal:** 18 Desember 2026
- **Pemilik:** Ainur (Security Lead)
- **Dasar:** [Asset Inventory dan DFD](asset-inventory-dfd.md) (DFD Level 1 top-up, bagian 7.2), [Kebijakan Keamanan](../governance/security-policy.md), [Model Ledger](../architecture/03-ledger.md)

> PayNusa adalah perusahaan fiktif. Semua uang dan data bersifat simulasi, tetapi dianalisis seolah-olah nyata.

## 1. Tujuan dan ruang lingkup

Menemukan apa yang bisa salah pada alur top-up sebelum Bank Simulator dan Transaction Service dibangun, lalu menetapkan kontrol yang harus ada. Alur top-up dipilih karena di sinilah uang masuk ke PayNusa dan ada satu pihak eksternal (Bank Fiktif) yang berkomunikasi dua arah.

Di luar lingkup dokumen ini: pembayaran merchant, transfer, refund, dan Auth Service secara rinci. Semuanya mendapat threat model sendiri.

## 2. Metode

- **STRIDE** pada setiap elemen dan batas kepercayaan: **S**poofing (menyamar), **T**ampering (mengubah data), **R**epudiation (menyangkal), **I**nformation disclosure (kebocoran), **D**enial of service (gangguan layanan), **E**levation of privilege (naik hak akses).
- **Risiko awal** = kemungkinan x dampak, skala Rendah / Sedang / Tinggi, **sebelum** kontrol diterapkan. Penilaian ini usulan saya dan perlu kamu koreksi.
- **Status kontrol:** *Ada* (sudah dibuat dan diuji), *Sebagian* (sebagian sudah ada), *Direncanakan* (belum dibuat).

## 3. Elemen dan batas kepercayaan

| Kode | Batas / elemen | Keterangan |
|---|---|---|
| TB1 | Customer ke API Gateway | Dunia luar masuk ke PayNusa (proses 1, Create Top-up) |
| TB2 | PayNusa ke Bank Fiktif | PayNusa mengirim instruksi pembayaran (proses 2) |
| TB3 | Bank Fiktif ke PayNusa | Hasil pembayaran / webhook (proses 3) |
| TB4 | Antar service di dalam PayNusa | Transaction Service ke Wallet Service dan ledger (proses 4) |
| TB5 | Service ke database dan Vault | Penyimpanan data dan secret |
| TB6 | PayNusa ke Email/SMS | Notifikasi hasil top-up (proses 5) |

Aset yang terdampak (nomor dari Asset Inventory): AST-004 Wallet Balance, AST-005 Transaction Records, AST-006 Ledger Entries, AST-008 Payment Integration Credentials, AST-025 Idempotency dan Webhook Store.

## 4. Daftar ancaman

| ID | Batas | STRIDE | Ancaman | Kontrol | Status | Risiko awal |
|---|---|---|---|---|---|---|
| TM-01 | TB1 | S | Penyerang memakai kredensial curian untuk top-up atas nama orang lain | Login dengan token, MFA untuk akun istimewa, pembatasan percobaan login | Direncanakan | Tinggi |
| TM-02 | TB1 | T | Customer mengubah nominal atau id wallet di request | Validasi di server (tipe, batas nominal), id wallet diambil dari token, bukan dari body. Bukti tes: `services/wallet/test/api-security.test.ts` | Sebagian | Sedang |
| TM-03 | TB1 | R | Customer menyangkal pernah meminta top-up | Audit log dengan request id dan referensi transaksi | Direncanakan | Sedang |
| TM-04 | TB1 | I | Customer melihat status top-up milik orang lain (IDOR) | Cek kepemilikan pada setiap pembacaan status | Direncanakan | Sedang |
| TM-05 | TB1 | D | Banjir permintaan top-up membuat layanan tidak responsif | Rate limiting di gateway, batas ukuran body (16 kb), timeout. Bukti tes batas body: `services/wallet/test/api-security.test.ts` | Sebagian | Sedang |
| TM-06 | TB1/TB4 | E | Pihak luar memanggil API internal Wallet langsung dan mencatat jurnal sendiri | API Wallet hanya mendengarkan 127.0.0.1; autentikasi antar service (mTLS) | Sebagian | Tinggi |
| TM-07 | TB2 | S | PayNusa mengirim instruksi ke endpoint bank palsu (konfigurasi atau DNS dimanipulasi) | TLS dengan verifikasi sertifikat, alamat bank dari konfigurasi terkelola (Vault) | Direncanakan | Sedang |
| TM-08 | TB2 | T | Nominal berubah di perjalanan ke bank | Request signing HMAC; nominal respons bank dicocokkan dengan transaksi tersimpan. Bukti tes: skenario 0007 dan E2E; TLS sertifikat belum diuji | Sebagian | Sedang |
| TM-09 | TB2 | I | API key atau webhook secret bank bocor (AST-008) | Secret dibaca dari konfigurasi `.env`, tidak dicetak ke log oleh implementasi saat ini; redact dan rotasi Vault belum diuji | Sebagian | Tinggi |
| TM-10 | TB2 | D | Bank lambat atau tidak merespons, lalu PayNusa mengira transaksi gagal padahal sudah diproses | Timeout tidak mengubah status menjadi FAILED; rekonsiliasi memeriksa Bank dan mengkredit status SUCCEEDED. Bukti tes: skenario 0009 end-to-end | Ada | Tinggi |
| TM-11 | TB3 | S | **Webhook palsu** menyatakan top-up berhasil sehingga saldo bertambah tanpa uang masuk | HMAC raw body, waktu-konstan, dan konfirmasi GET ke bank sebelum kredit. Bukti tes: skenario 0006 end-to-end | Ada | Tinggi |
| TM-12 | TB3 | T | Isi webhook diubah (nominal atau referensi) | Tanda tangan mencakup raw body; nominal dan referensi dicocokkan. Bukti tes: skenario 0007 end-to-end | Ada | Tinggi |
| TM-13 | TB3 | T | **Replay:** webhook sah yang lama dikirim ulang | Timestamp 5 menit dan `event_id` unik. Bukti tes: skenario 0008 end-to-end | Ada | Tinggi |
| TM-14 | TB3 | T | Webhook yang sama datang dua kali sehingga saldo bertambah dua kali | Deduplikasi `webhook_events` dan jurnal `topup:{id}` yang idempoten. Bukti tes: skenario 0004 end-to-end | Ada | Tinggi |
| TM-15 | TB3 | T | Webhook datang terlambat setelah transaksi kedaluwarsa atau gagal | Hanya status PENDING yang diproses; EXPIRED/SUCCEEDED via rekonsiliasi. Bukti tes: skenario 0005 dan rekonsiliasi end-to-end | Ada | Sedang |
| TM-16 | TB4 | T | Catatan ledger diubah atau dihapus untuk menyamarkan kesalahan | Trigger append-only, trigger jurnal harus seimbang, koreksi lewat jurnal pembalik, rekonsiliasi saldo vs ledger | Ada | Tinggi |
| TM-17 | TB4 | T | Kegagalan parsial: ledger tercatat tetapi status transaksi tidak berubah (atau sebaliknya) | Operasi idempoten yang bisa diulang, rekonsiliasi, pola outbox untuk event | Sebagian | Sedang |
| TM-18 | TB4 | T | Dua permintaan bersamaan menembus pemeriksaan saldo atau menggandakan kredit | Penguncian baris akun dalam satu transaksi database (diuji dengan 5 transfer bersamaan) | Ada | Tinggi |
| TM-19 | TB5 | E | Satu service yang dibobol membaca atau mengubah data service lain | Satu database dan satu user per service (ADR 0006), hak akses minimal | Ada | Tinggi |
| TM-20 | TB5 | I | Secret atau data sensitif bocor lewat repo atau log | `.env` di `.gitignore`, redact header di log, tidak mencatat body, pemindaian secret di CI. Bukti tes log: `services/wallet/test/logging.test.ts`; bukti tes respons error API: `services/wallet/test/api-security.test.ts` | Sebagian | Tinggi |
| TM-21 | TB5 | T | Dependensi yang rentan atau berbahaya masuk ke build | `npm audit` di CI sebagai gerbang (sudah menangkap kerentanan Zod dan Vitest), pemindaian image | Sebagian | Sedang |
| TM-22 | TB5 | E | Admin atau operator menyalahgunakan akses (misalnya mengubah saldo langsung di database) | Tidak ada perubahan saldo langsung (hanya jurnal), MFA, audit log akses istimewa, peninjauan akses 6 bulan | Sebagian | Tinggi |
| TM-23 | TB6 | I | Notifikasi memuat data sensitif | Pesan minimal (tanpa saldo penuh atau identitas), penyedia hanya simulasi | Direncanakan | Rendah |

## 5. Risiko teratas dan celah yang diketahui

1. **TM-11, TM-12, TM-13 (webhook palsu, diubah, atau diulang).** Ini ancaman paling berbahaya karena langsung mencetak saldo tanpa uang. Seluruhnya baru direncanakan dan harus menjadi prioritas Bank Simulator dan Transaction Service.
2. **TM-06 (API internal tanpa autentikasi).** API Wallet kini hanya aman karena mendengarkan localhost. Sebelum dideploy atau dipisah mesinnya, autentikasi antar service wajib ada.
3. **TM-01 (pengambilalihan akun).** Menunggu Auth Service.
4. **TM-10 (timeout dianggap gagal).** Perlu rancangan status PENDING dan rekonsiliasi.
5. **TM-16 sudah Ada, tetapi dengan catatan:** pemilik database masih bisa menghapus trigger append-only. Pemisahan user migrasi dan user aplikasi (hak lebih kecil) menjadi pekerjaan lanjutan.

## 6. Keputusan yang telah ditetapkan

Keputusan berikut telah disepakati:

| # | Keputusan | Usulan | Keputusanmu |
|---|---|---|---|
| 1 | Algoritma tanda tangan webhook | HMAC-SHA256 atas gabungan timestamp dan body | HMAC-SHA256 |
| 2 | Toleransi selisih waktu webhook | 5 menit | 5 menit |
| 3 | Kedaluwarsa top-up berstatus PENDING | 24 jam, lalu rekonsiliasi menyelesaikannya | 24 jam |
| 4 | Setelah webhook valid, tetap cek status ke API bank | Ya (lapisan kedua) | Ya |
| 5 | Batas nominal per top-up | Tentukan angka (simulasi) | Rp5.000.000 per top-up dan Rp20.000.000 per hari per pengguna |

## 7. Langkah berikutnya

Hasil dokumen ini menjadi kebutuhan untuk: kontrak API Bank Fiktif (format tanda tangan webhook, endpoint cek status), mesin status transaksi di Transaction Service, dan tes keamanan (webhook palsu, replay, dan duplikat harus punya tes sendiri).

## Riwayat Versi

| Versi | Tanggal | Perubahan |
|---|---|---|
| 0.1 | 2026-11-23 | Draf pertama, belum diperiksa pemilik |
| 0.2 | 2026-12-04 | Kolom Kontrol TM-02, TM-05, dan TM-20: rujukan file tes Wallet Service |
| 0.3 | 2026-12-18 | Keputusan alur top-up dan batas nominal ditetapkan |
| 0.4 | 2026-12-28 | Status TM-07 sampai TM-15 diperbarui dari tes end-to-end sembilan skenario Bank/Transaction/Wallet |
