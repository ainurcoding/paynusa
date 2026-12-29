INSERT INTO accounts (owner_ref, type, currency, allow_negative)
VALUES ('bank-nusantara', 'TOPUP_CLEARING', 'IDR', true)
ON CONFLICT (owner_ref, type) DO NOTHING;
