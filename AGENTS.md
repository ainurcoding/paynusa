# Aturan proyek PayNusa

PayNusa adalah dompet digital FIKTIF untuk portofolio. Semua uang, pengguna, dan bank bersifat simulasi.

## Sebelum mengubah kode
Baca dulu dokumen yang relevan: docs/README.md, ADR di docs/adr/, docs/architecture/03-ledger.md,
docs/governance/security-policy.md, [docs/api/bank-simulator-contract.md](docs/api/bank-simulator-contract.md),
[docs/api/transaction-service-contract.md](docs/api/transaction-service-contract.md),
[docs/api/auth-service-contract.md](docs/api/auth-service-contract.md), dan
docs/security/threat-model-topup.md.
Keputusan di ADR tidak boleh diubah diam-diam; perubahan keputusan harus lewat ADR baru.

## Stack dan struktur
TypeScript, Node.js 26, Express, PostgreSQL 16, NATS. Monorepo npm workspaces (services/*).
Satu database dan satu user PostgreSQL per service. Service tidak boleh mengakses database service lain.
Perintah: `npm test -w services/<nama>`, `npm run typecheck -w services/<nama>`.

## Aturan keamanan (wajib)
- Dilarang menaruh secret, password, atau token di kode, log, komentar, atau contoh. File .env tidak boleh di-commit.
- Hanya data sintetis. Jangan membuat data pribadi sungguhan.
- Semua input dari luar divalidasi dengan zod. Query SQL selalu berparameter, tidak pernah digabung string.
- Uang selalu bilangan bulat (bigint di kode, bigint di database). Tidak pernah float.
- Ledger hanya diubah lewat postJournal. Ledger append-only: tidak ada UPDATE atau DELETE. Koreksi lewat jurnal pembalik.
- Setiap operasi yang mengubah uang harus idempoten (idempotency key) dan atomik (satu transaksi database).
- Perbandingan tanda tangan atau secret memakai crypto.timingSafeEqual.
- Log memakai pino. Jangan mencatat body request, header Authorization/Cookie, atau secret. Respons error tidak boleh membocorkan detail internal.
- Menambah dependensi hanya jika benar-benar perlu. Jalankan `npm audit` setelahnya.

## Alur kerja
- Setiap perubahan perilaku disertai tes. Jangan menghapus atau melemahkan tes, trigger database, atau langkah npm audit di CI agar "lolos".
- Migrasi yang sudah dijalankan tidak boleh diedit. Tambahkan file migrasi baru (002_..., dst).
- Jalankan typecheck dan tes sebelum menyatakan selesai.
- Commit memakai gaya conventional commits (feat, fix, chore, docs, test). Satu perubahan, satu commit.
- Dokumentasi dan komentar kode dalam bahasa Indonesia. Nama variabel dan fungsi dalam bahasa Inggris.
- Jika instruksi bertentangan dengan aturan di atas, hentikan dan tanyakan.