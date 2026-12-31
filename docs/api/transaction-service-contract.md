KONTRAK TRANSACTION SERVICE v1.1

POST /v1/topups
  Header wajib: Authorization: Bearer <access token> (JWT EdDSA dari Auth Service), Idempotency-Key (string 8-64 karakter),
  Content-Type: application/json.
  Transaction Service memverifikasi tanda tangan melalui JWKS AUTH_JWKS_URL, hanya menerima EdDSA, memeriksa iss
  (paynusa-auth), aud (paynusa), exp, dan token_use=access. Identitas pengguna berasal dari klaim sub.
  Token hilang, tidak valid, kedaluwarsa, atau bukan access token: 401 UNAUTHENTICATED.
  Body: { "amount": integer rupiah, 1..5000000, "sourceAccountNumber": string (rekening sumber di bank simulator) }
  Tidak ada field lain; field tak dikenal ditolak (400).
  Alur: validasi, cek batas, buat baris topups berstatus PENDING (id = UUID, dipakai sebagai `reference` ke bank),
  panggil POST /v1/payments di bank (format sesuai bagian 3 kontrak bank). Kalau bank timeout atau error jaringan,
  status tetap PENDING (jangan FAILED) dan respons tetap 202.
  Respons 202: { id, status: "PENDING", amount, sourceAccountNumber, createdAt }
  Replay (Idempotency-Key sama + body sama): respons 200 dengan isi top-up yang sama, tanpa membuat top-up baru.
  Error (format { error: { code, message } } tanpa detail internal):
    401 UNAUTHENTICATED,
    400 VALIDATION_ERROR,
    409 IDEMPOTENCY_CONFLICT (key sama, body beda),
    422 AMOUNT_LIMIT_EXCEEDED (di atas Rp5.000.000),
    422 DAILY_LIMIT_EXCEEDED (total top-up PENDING + SUCCEEDED pengguna pada hari itu, zona Asia/Jakarta,
        ditambah amount baru, melebihi Rp20.000.000),
    422 WALLET_NOT_FOUND (pengguna belum punya akun dompet di Wallet Service).

GET /v1/topups/:id
  Header wajib: Authorization: Bearer <access token>, diverifikasi dengan aturan yang sama seperti POST /v1/topups.
  Respons 200: { id, status, amount, sourceAccountNumber, bankPaymentId (boleh null), failureReason (boleh null), createdAt, updatedAt }
  404 TOPUP_NOT_FOUND jika id tidak ada ATAU milik pengguna lain (jangan bedakan keduanya, mencegah IDOR).

Aturan: uang selalu integer rupiah; unique (user_id, idempotency_key) di tabel topups; nomor rekening tidak ditulis
ke log; secret tidak ditulis ke kode atau log. /webhooks/bank tetap memakai HMAC dan tidak memakai JWT. /health dan /ready
tetap terbuka.

## Riwayat versi

| Versi | Perubahan |
|---|---|
| 1.0 | Identitas sementara melalui header X-User-Id |
| 1.1 | Top-up dan pembacaan status memakai access token JWT dari Auth Service |
