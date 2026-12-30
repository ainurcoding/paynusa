KONTRAK AUTH SERVICE v1.0
Port 8400, HOST 127.0.0.1. Semua jalur di bawah /v1/auth kecuali JWKS. Format error { error: { code, message } } tanpa detail internal.

POST /v1/auth/register
  Body { email, password }. Email dinormalisasi huruf kecil dan unik. Password 12-128 karakter. Field lain ditolak (400).
  201 { id, email }. 409 EMAIL_TAKEN. 400 VALIDATION_ERROR.
POST /v1/auth/login
  Body { email, password }. Jika berhasil dan pengguna belum mengaktifkan MFA: 200 { accessToken, refreshToken, expiresIn }.
  Jika MFA aktif: 200 { mfaRequired: true, mfaToken } (mfaToken berlaku 5 menit, hanya bisa dipakai di /login/mfa).
  Gagal (email tidak ada atau password salah): 401 INVALID_CREDENTIALS dengan pesan yang sama persis untuk keduanya,
  dan tetap menjalankan hash pembanding agar waktu respons tidak membocorkan keberadaan email.
  Pembatasan: 5 kegagalan dalam 15 menit per kombinasi email+IP, lalu 429 TOO_MANY_ATTEMPTS dengan header Retry-After.
  Penghitung disimpan di database (bukan memori proses).
POST /v1/auth/login/mfa
  Body { mfaToken, code }. code TOTP 6 digit. 200 { accessToken, refreshToken, expiresIn }. 401 INVALID_MFA.
  Kode TOTP yang sudah pernah dipakai pada langkah waktu yang sama ditolak (anti replay). Jendela toleransi +-1 langkah (30 detik).
  Percobaan MFA gagal juga masuk pembatasan 429.
POST /v1/auth/mfa/enroll  (Authorization: Bearer access token)
  200 { secret, otpauthUri } ditampilkan sekali. Secret TOTP disimpan terenkripsi AES-256-GCM dengan AUTH_ENCRYPTION_KEY
  (nonce acak per baris). MFA belum aktif sebelum diverifikasi.
POST /v1/auth/mfa/verify-enrollment  (Bearer)
  Body { code }. 204 jika benar dan MFA menjadi aktif. 401 INVALID_MFA.
POST /v1/auth/refresh
  Body { refreshToken }. Rotasi: token lama dicabut, 200 token baru. Refresh token berlaku 7 hari, opak (32 byte acak),
  disimpan hanya sebagai hash SHA-256, dikelompokkan per "family". Jika token yang sudah dicabut dipakai lagi, seluruh
  family dicabut (indikasi pencurian) dan 401 INVALID_REFRESH_TOKEN.
POST /v1/auth/logout
  Body { refreshToken }. 204, mencabut family-nya. Idempoten.
GET /.well-known/jwks.json
  Kunci publik Ed25519 dalam format JWKS dengan kid. Tanpa autentikasi.
GET /health dan GET /ready seperti Wallet.

Access token: JWT EdDSA, klaim sub (user id), iat, exp (15 menit), jti, iss "paynusa-auth", aud "paynusa", header kid.
Gunakan pustaka jose. Verifikasi di endpoint Bearer harus memeriksa algoritma, iss, aud, dan exp.

Skema (migrasi 001 di services/auth): users (id uuid, email unik, password_hash, mfa_enabled, mfa_secret_enc, mfa_last_step,
created_at), refresh_tokens (id, user_id, family_id, token_hash unik, expires_at, revoked_at, created_at),
login_attempts (identifier, ip, succeeded, created_at), auth_events (id, user_id nullable, event_type, ip, created_at;
event_type: REGISTER, LOGIN_OK, LOGIN_FAIL, MFA_ENABLED, MFA_FAIL, REFRESH_REUSE_DETECTED, LOGOUT). Catat ke auth_events
tanpa menyimpan password, token, atau kode.
Password di-hash dengan scrypt dari node:crypto (salt acak per pengguna, parameter eksplisit disimpan bersama hash,
pembandingan dengan timingSafeEqual). TOTP diimplementasi sendiri dengan node:crypto (RFC 6238, SHA-1, 6 digit, 30 detik), tanpa pustaka OTP.

Config zod: PORT=8400, HOST=127.0.0.1, DATABASE_URL, TEST_DATABASE_URL, AUTH_JWT_PRIVATE_KEY_B64 (PEM PKCS8 Ed25519 dalam base64),
AUTH_ENCRYPTION_KEY (64 hex), JWT_KEY_ID. Sediakan .env.example tanpa nilai asli. Pino dengan redaksi: jangan pernah log body,
header Authorization, password, token, atau kode. Gagal startup jika config tidak valid.

Tes yang dibutuhkan (perilaku, bukan sekadar status code): register dan duplikat email; password terlalu pendek; login benar
dan salah (pesan identik untuk email tidak ada dan password salah); pembatasan 429 setelah 5 gagal dan Retry-After; alur
enroll lalu verifikasi lalu login dua langkah; kode TOTP salah, kedaluwarsa, dan replay ditolak; mfaToken tidak bisa dipakai sebagai
access token dan sebaliknya; refresh berhasil dan token lama ditolak; pemakaian ulang refresh token mencabut seluruh family;
logout; JWT dengan algoritma lain (misalnya alg none atau HS256) ditolak; JWKS bisa dipakai memverifikasi token yang diterbitkan;
secret TOTP di database tersimpan terenkripsi (bukan plaintext); log tidak memuat password atau token (uji seperti logging.test.ts
di Wallet). Jangan melemahkan atau melewati tes mana pun.
