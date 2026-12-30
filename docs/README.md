# Dokumentasi PayNusa

> PayNusa adalah perusahaan fiktif untuk proyek portofolio. Semua uang, pengguna, dan bank bersifat simulasi.

## Arsitektur

- [01 Scope dan profil perusahaan](architecture/01-scope.md)
- [02 Arsitektur C4 (Level 1 dan 2)](architecture/02-c4.md)
- [03 Model ledger](architecture/03-ledger.md)

## API

- [Kontrak API Bank Simulator](api/bank-simulator-contract.md)
- [Kontrak Transaction Service](api/transaction-service-contract.md)
- [Kontrak Auth Service](api/auth-service-contract.md)
- [Koleksi Postman Auth Service](../postman/paynusa-auth.postman_collection.json)
- [Environment Postman lokal (template)](../postman/paynusa-auth-local.postman_environment.json)

## Tata kelola (Govern)

- [Kebijakan keamanan](governance/security-policy.md)
- [RACI](governance/raci.md)

## Keamanan

- [Asset Inventory dan DFD](security/asset-inventory-dfd.md)
- [Threat model: alur top-up](security/threat-model-topup.md)

## Keputusan arsitektur (ADR)

- [0001 Bahasa dan framework: TypeScript, Node.js, Express](adr/0001-bahasa-dan-framework.md)
- [0002 Susunan repo: monorepo](adr/0002-monorepo.md)
- [0003 Database: PostgreSQL](adr/0003-database-postgresql.md)
- [0004 Event bus: NATS](adr/0004-event-bus-nats.md)
- [0005 Alat diagram: Mermaid C4](adr/0005-diagram-mermaid-c4.md)
- [0006 Database: satu database per service](adr/0006-database-per-service.md)
- [0007 Komunikasi antar service](adr/0007-komunikasi-antar-service.md)
- [0008 Auth: token dan MFA](adr/0008-auth-token-dan-mfa.md)
