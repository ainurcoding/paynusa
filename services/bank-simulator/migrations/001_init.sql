CREATE TABLE accounts (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_number text        NOT NULL UNIQUE,
    owner_name     text        NOT NULL,
    balance        bigint      NOT NULL DEFAULT 0 CHECK (balance >= 0),
    status         text        NOT NULL DEFAULT 'ACTIVE'
                   CHECK (status IN ('ACTIVE', 'BLOCKED')),
    currency       char(3)     NOT NULL DEFAULT 'IDR'
                   CHECK (currency = 'IDR'),
    created_at     timestamptz NOT NULL DEFAULT now(),
    CHECK (account_number = 'PAYNUSA-CLEARING' OR account_number ~ '^[0-9]{10}$')
);

CREATE TABLE payments (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    reference      uuid        NOT NULL UNIQUE,
    source_account text        NOT NULL REFERENCES accounts (account_number),
    amount         bigint      NOT NULL CHECK (amount > 0),
    currency       char(3)     NOT NULL CHECK (currency = 'IDR'),
    status         text        NOT NULL DEFAULT 'PENDING'
                   CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
    failure_reason text
                   CHECK (failure_reason IS NULL OR failure_reason IN (
                       'INSUFFICIENT_FUNDS', 'ACCOUNT_NOT_FOUND', 'ACCOUNT_BLOCKED'
                   )),
    request_hash   char(64)    NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    CHECK (
        (status = 'FAILED' AND failure_reason IS NOT NULL)
        OR (status <> 'FAILED' AND failure_reason IS NULL)
    )
);

CREATE INDEX payments_pending_idx ON payments (created_at) WHERE status = 'PENDING';

CREATE TABLE webhook_deliveries (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    payment_id       uuid        NOT NULL REFERENCES payments (id),
    event_id         text        NOT NULL UNIQUE,
    payload          jsonb       NOT NULL,
    status           text        NOT NULL DEFAULT 'PENDING'
                     CHECK (status IN ('PENDING', 'DELIVERED', 'FAILED')),
    attempt_count    integer     NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_attempt_at  timestamptz NOT NULL DEFAULT now(),
    delivered_at     timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX webhook_deliveries_pending_idx
    ON webhook_deliveries (next_attempt_at)
    WHERE status = 'PENDING';

INSERT INTO accounts (account_number, owner_name, balance, currency)
VALUES
    ('1000000001', 'Akun Simulasi 0001', 1000000, 'IDR'),
    ('1000000002', 'Akun Simulasi 0002', 1000000, 'IDR'),
    ('1000000003', 'Akun Simulasi 0003', 1000000, 'IDR'),
    ('1000000004', 'Akun Simulasi 0004', 1000000, 'IDR'),
    ('1000000005', 'Akun Simulasi 0005', 1000000, 'IDR'),
    ('1000000006', 'Akun Simulasi 0006', 1000000, 'IDR'),
    ('1000000007', 'Akun Simulasi 0007', 1000000, 'IDR'),
    ('1000000008', 'Akun Simulasi 0008', 1000000, 'IDR'),
    ('1000000009', 'Akun Simulasi 0009', 1000000, 'IDR'),
    ('PAYNUSA-CLEARING', 'Rekening Penampungan PayNusa', 0, 'IDR')
ON CONFLICT (account_number) DO NOTHING;
