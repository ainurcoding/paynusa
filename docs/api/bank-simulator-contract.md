# Kontrak API: Bank Simulator (Bank Fiktif)

- **Versi:** 1.0 (disetujui pemilik)
- **Tanggal:** 18 Desember 2026
- **Pemilik:** Ainur
- **Dasar:** [Threat model top-up](../security/threat-model-topup.md), [prinsip pemisahan Bank Fiktif](../security/asset-inventory-dfd.md#43-prinsip-pemisahan-bank-fiktif), [Model Ledger](../architecture/03-ledger.md), [ADR 0007](../adr/0007-komunikasi-antar-service.md)

> Bank Simulator adalah sistem fiktif. Semua rekening, saldo, dan uang bersifat simulasi.

Kontrak ini adalah satu-satunya jalur komunikasi antara PayNusa (Transaction Service) dan Bank Simulator. PayNusa tidak membaca atau mengubah database bank. Bank Simulator memiliki database dan user sendiri (`bank_db`).

## 1. Ringkasan alur top-up

```
Customer -> PayNusa: minta top-up (status PENDING)
PayNusa  -> Bank:    POST /v1/payments            (instruksi pembayaran, bertanda tangan)
Bank     -> PayNusa: 202 PENDING                  (diterima, belum final)
Bank     -> PayNusa: POST webhook payment.*       (hasil akhir, bertanda tangan)
PayNusa  -> Bank:    GET /v1/payments/{id}        (konfirmasi status, keputusan 4)
PayNusa:             catat ledger lalu status SUCCEEDED
```

Jika webhook tidak datang, PayNusa tetap PENDING lalu menanyakan status ke bank (bagian 6).

## 2. Konvensi umum

| Hal | Aturan |
|---|---|
| Format | JSON, `Content-Type: application/json`, UTF-8 |
| Versi | Prefix `/v1` |
| Nominal | String bilangan bulat rupiah, 1 sampai 15 digit (contoh `"100000"`). Tidak pernah float |
| Mata uang | `"IDR"` |
| Waktu | ISO 8601 UTC (`2026-12-07T03:00:00Z`) |
| Identitas | `reference` = id top-up milik PayNusa (UUID). Dipakai sebagai kunci idempotency dan untuk korelasi |
| Format error | `{ "error": { "code": "...", "message": "..." } }` tanpa detail internal |

Port lokal (usulan): Bank Simulator `8600`, Transaction Service `8700`. Wallet tetap `8500`.

## 3. Autentikasi: tanda tangan HMAC dua arah

Dua secret terpisah, masing-masing hanya untuk satu arah:

| Secret | Dipakai untuk | Dipegang oleh |
|---|---|---|
| `BANK_API_SECRET` | Menandatangani request PayNusa ke bank | PayNusa dan Bank |
| `WEBHOOK_SECRET` | Menandatangani webhook bank ke PayNusa | Bank dan PayNusa |

Secret disimpan di `.env` (lokal) dan Vault (nanti), tidak pernah di kode atau log (aset AST-008).

**Header wajib** pada request dan webhook:

| Header | Isi |
|---|---|
| `X-Timestamp` | Detik Unix saat penandatanganan |
| `X-Signature` | `v1=` diikuti heksadesimal HMAC-SHA256 |

**String yang ditandatangani:**

```
{timestamp}.{METHOD}.{path}.{rawBody}
```

`METHOD` huruf besar, `path` termasuk query string, `rawBody` adalah byte body persis seperti dikirim (kosong untuk GET). Contoh (Node.js):

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

const sign = (secret: string, ts: string, method: string, path: string, rawBody: string) =>
  'v1=' + createHmac('sha256', secret).update(`${ts}.${method}.${path}.${rawBody}`).digest('hex');

const valid = (expected: string, received: string) => {
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
};
```

**Aturan verifikasi (penerima, baik bank maupun PayNusa):**
1. Hitung tanda tangan dari **raw body**, bukan dari JSON yang sudah di-parse.
2. Bandingkan dengan `timingSafeEqual`.
3. Tolak jika `|waktu sekarang - X-Timestamp|` lebih dari **5 menit** (keputusan 2).
4. Jika salah satu gagal: balas `401` dengan `{ "error": { "code": "INVALID_SIGNATURE" } }`, tanpa menyebut sebabnya.

Catatan untuk diperiksa: keputusan 1 menyebut tanda tangan atas "timestamp dan body". Saya menambahkan `METHOD` dan `path` supaya tanda tangan satu endpoint tidak bisa dipakai ulang untuk endpoint lain dalam jendela 5 menit.

Untuk pengembangan lokal, header dapat dibuat dengan `npm run sign -w services/bank-simulator -- <METHOD> <path> [bodyJson]`. Skrip membaca `BANK_API_SECRET` dari `.env` dan hanya mencetak `X-Timestamp` serta `X-Signature`. Jika `bodyJson` diberikan, kirim body yang sama persis pada request. Di PowerShell Windows, body dapat dikirim sebagai Base64 UTF-8 memakai `--body-base64 <bodyBase64>` agar tanda kutip JSON tidak diubah oleh shell. Skrip ini hanya untuk pengembangan lokal, bukan produksi.

## 4. Endpoint Bank Simulator

### 4.1 `POST /v1/payments`: instruksi pembayaran

Memindahkan dana dari rekening sumber ke rekening penampungan PayNusa (`PAYNUSA-CLEARING`).

Request:

```json
{
  "reference": "6f1c1c1e-3a52-4c8e-9a64-1f5b8d0f2a11",
  "source_account": "1000000001",
  "amount": "100000",
  "currency": "IDR"
}
```

Respons `202 Accepted` (pemrosesan berjalan asinkron):

```json
{
  "payment_id": "pay_01HZX...",
  "reference": "6f1c1c1e-3a52-4c8e-9a64-1f5b8d0f2a11",
  "status": "PENDING",
  "created_at": "2026-12-07T03:00:00Z"
}
```

Aturan:
- **Idempoten per `reference`:** request yang sama (isi identik) dikirim ulang mengembalikan `200` dengan payment yang sudah ada, tanpa membuat transaksi kedua.
- `reference` yang sama dengan isi berbeda: `409` kode `REFERENCE_CONFLICT`.
- URL webhook **tidak** dikirim di request. Alamatnya diatur di konfigurasi bank, supaya pihak yang menyamar tidak bisa mengarahkan webhook ke alamat lain.
- Validasi: nominal sesuai format, mata uang `IDR`, rekening sumber ada. Rekening tidak ada: `404` `ACCOUNT_NOT_FOUND`. Kesalahan format: `400` `VALIDATION`.

### 4.2 `GET /v1/payments/{payment_id}` dan `GET /v1/payments?reference={reference}`

Konfirmasi status (dipakai PayNusa setelah webhook valid dan saat webhook terlambat). Respons `200`:

```json
{
  "payment_id": "pay_01HZX...",
  "reference": "6f1c1c1e-3a52-4c8e-9a64-1f5b8d0f2a11",
  "source_account": "1000000001",
  "amount": "100000",
  "currency": "IDR",
  "status": "SUCCEEDED",
  "failure_reason": null,
  "updated_at": "2026-12-07T03:00:05Z"
}
```

Tidak ditemukan: `404` `PAYMENT_NOT_FOUND`.

### 4.3 Status pembayaran

| Status | Arti | Final? |
|---|---|---|
| `PENDING` | Diterima bank, belum diproses | Tidak |
| `SUCCEEDED` | Dana sudah pindah | Ya |
| `FAILED` | Ditolak, dengan `failure_reason` | Ya |

`failure_reason`: `INSUFFICIENT_FUNDS`, `ACCOUNT_NOT_FOUND`, `ACCOUNT_BLOCKED`, atau `EXPIRED`. Status `EXPIRED` hanya ada di sisi PayNusa, bukan di bank; pembayaran bank yang PENDING lebih dari 24 jam berakhir sebagai `FAILED` dengan `failure_reason: "EXPIRED"`.

## 5. Webhook Bank ke PayNusa

Bank mengirim `POST` ke alamat webhook tetap di Transaction Service (usulan: `/webhooks/bank`).

```json
{
  "event_id": "evt_6a0d3f5e-...",
  "event_type": "payment.succeeded",
  "payment_id": "pay_01HZX...",
  "reference": "6f1c1c1e-3a52-4c8e-9a64-1f5b8d0f2a11",
  "amount": "100000",
  "currency": "IDR",
  "status": "SUCCEEDED",
  "failure_reason": null,
  "occurred_at": "2026-12-07T03:00:05Z"
}
```

`event_type`: `payment.succeeded` atau `payment.failed`. `event_id` unik per kejadian dan **sama** pada pengiriman ulang kejadian yang sama.

**Pengiriman ulang oleh bank:** jika PayNusa tidak membalas `2xx` (atau timeout), bank mengulang dengan jeda 1 menit, 5 menit, 30 menit, 2 jam, 12 jam (maksimal 5 kali ulang). Akibatnya webhook yang sama bisa tiba lebih dari sekali, dan PayNusa wajib menanganinya.

### Aturan pemrosesan di PayNusa (urut)

| # | Langkah | Ancaman yang ditutup |
|---|---|---|
| 1 | Verifikasi tanda tangan dari raw body dengan `WEBHOOK_SECRET` (waktu-konstan). Gagal: `401` | TM-11, TM-12 |
| 2 | Tolak jika `X-Timestamp` di luar 5 menit. Gagal: `401` | TM-13 |
| 3 | Cek `event_id` di penyimpanan webhook (AST-025). Sudah ada: balas `200` tanpa memproses ulang | TM-13, TM-14 |
| 4 | Cari top-up berdasarkan `reference`. Tidak ada: `404`, catat sebagai kejadian | TM-12 |
| 5 | Pastikan status top-up masih `PENDING` (mesin status). Selain itu: `200` tanpa efek, catat kejadian | TM-15 |
| 6 | Cocokkan `amount` dan `currency` dengan data top-up tersimpan. Beda: tolak dan catat sebagai insiden | TM-12 |
| 7 | Konfirmasi ke bank: `GET /v1/payments/{payment_id}`. Status harus sama (keputusan 4) | TM-11 |
| 8 | Jika sukses: catat jurnal ledger lalu ubah status top-up. Jika gagal: ubah status menjadi `FAILED` | TM-14, TM-17 |
| 9 | Simpan `event_id` dan balas `200` | TM-14 |

**Pemetaan ke ledger** (sesuai [Model Ledger](../architecture/03-ledger.md)): jurnal `TOPUP`, DEBIT `TOPUP_CLEARING`, CREDIT wallet pengguna, `idempotency_key` = `topup:{id top-up}`, `transaction_ref` = id top-up. Kunci ini membuat webhook ganda tidak bisa menambah saldo dua kali walaupun lolos dari pemeriksaan di atas.

Respons PayNusa ke bank tidak boleh membocorkan alasan penolakan: cukup `401` untuk tanda tangan atau waktu, dan `200` untuk yang sudah diproses.

## 6. Timeout, kedaluwarsa, dan rekonsiliasi

- **Timeout saat memanggil bank bukan berarti gagal** (TM-10). Top-up tetap `PENDING`, lalu PayNusa menanyakan status ke bank (`GET`) secara berkala.
- Top-up `PENDING` yang melewati **24 jam** ditandai kedaluwarsa, lalu pekerjaan rekonsiliasi menanyakan status akhir ke bank dan menyelesaikannya (keputusan 3).
- **Keputusan:** jika top-up sudah kedaluwarsa tetapi bank ternyata `SUCCEEDED`, saldo pengguna tetap dikreditkan lewat rekonsiliasi dan kejadiannya dicatat.
- Bank Simulator mengakhiri pembayaran yang masih `PENDING` setelah 24 jam sebagai `FAILED` dengan `failure_reason` `EXPIRED`. Status pembayaran bank tidak memakai `EXPIRED`.
- Batas nominal **ditegakkan oleh PayNusa** sebelum memanggil bank: Rp5.000.000 per top-up dan Rp20.000.000 per hari per pengguna (keputusan 5). Bank tidak perlu mengetahuinya.

## 7. Skenario uji di Bank Simulator

Bank Simulator memiliki perilaku khusus berdasarkan **akhiran nomor rekening sumber**, supaya setiap ancaman bisa diuji. Fitur ini hanya ada di simulator dan diaktifkan lewat konfigurasi `SIMULATOR_SCENARIOS=true`.
Jeda webhook skenario `0005` diatur lewat `SIMULATOR_WEBHOOK_DELAY_MS`, sedangkan penundaan respons skenario `0009` diatur lewat `SIMULATOR_REQUEST_TIMEOUT_MS`.

| Akhiran rekening | Perilaku | Menguji | Status pengujian |
|---|---|---|---|
| `0001` | Berhasil, webhook normal | Alur normal | Lulus end-to-end |
| `0002` | Gagal `INSUFFICIENT_FUNDS` | Penanganan gagal | Lulus end-to-end |
| `0003` | Gagal `ACCOUNT_BLOCKED` | Penanganan gagal | Lulus end-to-end |
| `0004` | Berhasil, webhook yang sama dikirim dua kali | TM-14 | Lulus end-to-end |
| `0005` | Berhasil, webhook terlambat (jeda dapat diatur) | TM-15, kedaluwarsa | Lulus end-to-end |
| `0006` | Webhook dengan tanda tangan salah | TM-11 | Lulus end-to-end |
| `0007` | Webhook dengan nominal berbeda dari instruksi | TM-12 | Lulus end-to-end |
| `0008` | Webhook sah lama dikirim ulang (replay) | TM-13 | Lulus end-to-end |
| `0009` | Menerima instruksi tetapi tidak membalas request (timeout), pembayaran tetap diproses | TM-10 | Lulus end-to-end |

Status ancaman top-up terkait:

| Ancaman | Implementasi teruji | Status kontrak |
|---|---|---|
| TM-10 | Timeout 0009 dan rekonsiliasi | Ada |
| TM-11 | Signature palsu 0006 dan konfirmasi GET sebelum kredit | Ada |
| TM-12 | Nominal tidak cocok 0007 dan pencocokan sebelum kredit | Ada |
| TM-13 | Replay lama 0008 dan `event_id` | Ada |
| TM-14 | Duplikat 0004 dan jurnal idempoten | Ada |
| TM-15 | Webhook terlambat 0005 serta status terminal tidak diproses ulang | Ada |

## 8. Data di sisi Bank Simulator

Database `bank_db` (user terpisah): `accounts` (nomor rekening, nama pemilik, saldo, status), `payments` (id, `reference` unik, rekening sumber, nominal, status, alasan gagal, hash request), dan `webhook_deliveries` (antrean kirim, percobaan, `event_id`). Rekening `PAYNUSA-CLEARING` dibuat saat seed. Semua data sintetis.

## 9. Yang harus lolos tes

Bank Simulator:
- Instruksi dengan `reference` sama dan isi sama tidak membuat pembayaran kedua; isi beda ditolak `409`.
- Request tanpa atau dengan tanda tangan salah atau timestamp kedaluwarsa ditolak `401`.
- Saldo rekening tidak bisa minus; pembayaran melebihi saldo menjadi `FAILED`.
- Setiap skenario di bagian 7 berperilaku sesuai tabel.

Transaction Service (ancaman TM-10 sampai TM-15):
- Webhook palsu, nominal diubah, replay, dan duplikat tidak menambah saldo.
- Webhook valid menambah saldo tepat sekali.
- Webhook setelah status final tidak mengubah apa pun.
- Timeout dari bank membuat top-up tetap `PENDING`, bukan `FAILED`.

## 10. Pertanyaan terbuka

- Rotasi secret (versi 1 hanya satu secret per arah).
- Penambahan endpoint pencairan (tarik dana) ke bank, di luar lingkup top-up.

## Riwayat Versi

| Versi | Tanggal | Perubahan |
|---|---|---|
| 0.1 | 2026-12-07 | Draf pertama, belum diperiksa pemilik |
| 1.0 | 2026-12-18 | Keputusan rekonsiliasi top-up kedaluwarsa ditetapkan; disetujui pemilik |
| 1.1 | 2026-12-18 | Aturan expiry Bank dan konfigurasi skenario webhook diperjelas |
| 1.2 | 2026-12-28 | Status sembilan skenario diperbarui setelah tes end-to-end Bank/Transaction/Wallet |
