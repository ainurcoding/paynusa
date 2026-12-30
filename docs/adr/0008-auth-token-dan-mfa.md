# ADR 0008: Auth: token dan MFA

- Status: Diterima
- Tanggal: 2026-12-29

## Konteks

PayNusa memerlukan identitas dan autentikasi pengguna untuk melindungi API. Token harus dapat diverifikasi service lain tanpa
membagikan kunci privat, dan sesi harus dapat dicabut saat refresh token dicuri atau pengguna logout.

## Keputusan

- Access token berupa JWT EdDSA yang ditandatangani Ed25519. Kunci publik dipublikasikan melalui JWKS.
- Access token berlaku 15 menit.
- Refresh token berupa token opak, berlaku 7 hari, disimpan hanya sebagai hash SHA-256, dan dirotasi pada setiap refresh.
- Refresh token dikelompokkan dalam family. Pemakaian ulang token yang sudah dicabut mencabut seluruh family.
- MFA memakai TOTP sesuai RFC 6238, dengan secret dienkripsi AES-256-GCM.
- Password di-hash dengan scrypt dan salt acak per pengguna.

## Alasan

Kunci publik memungkinkan verifikasi JWT tanpa membagikan kunci penandatanganan privat. Masa access token yang singkat
membatasi dampak token yang bocor. Rotasi refresh token mendeteksi pemakaian ulang. Scrypt memperlambat tebakan password,
dan TOTP menambah faktor autentikasi tanpa layanan OTP pihak ketiga.

## Konsekuensi

- Kunci privat dan kunci enkripsi harus disediakan melalui konfigurasi rahasia, tidak disimpan di repo atau log.
- Consumer wajib memeriksa algoritma EdDSA, issuer, audience, dan masa berlaku token.
- Pemulihan dan rotasi kunci JWT/JWKS serta perubahan nomor atau perangkat MFA memerlukan rancangan tersendiri.
- MFA belum dapat dianggap melindungi service lain sampai validasi access token diintegrasikan pada service tersebut.

## Alternatif yang dipertimbangkan

- JWT HS256: ditolak karena setiap verifier perlu berbagi kunci rahasia penandatanganan.
- Refresh token JWT: ditolak karena pencabutan dan deteksi reuse lebih sulit.
- Pustaka OTP eksternal: tidak dipakai; TOTP diimplementasikan dengan `node:crypto` sesuai kontrak.
