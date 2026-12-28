CREATE TABLE topups (
    id                    uuid PRIMARY KEY,
    user_id               text        NOT NULL,
    idempotency_key       text        NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 64),
    request_hash          char(64)    NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    amount                bigint      NOT NULL CHECK (amount BETWEEN 1 AND 5000000),
    source_account_number text        NOT NULL CHECK (source_account_number ~ '^[0-9]{10}$'),
    bank_payment_id       text,
    status                text        NOT NULL DEFAULT 'PENDING'
                              CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'EXPIRED')),
    failure_reason        text,
    created_at            timestamptz NOT NULL DEFAULT now(),
    updated_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, idempotency_key),
    CHECK (
      (status IN ('PENDING', 'SUCCEEDED') AND failure_reason IS NULL)
      OR (status IN ('FAILED', 'EXPIRED'))
    )
);

CREATE INDEX topups_user_created_idx ON topups (user_id, created_at);
CREATE INDEX topups_pending_idx ON topups (created_at) WHERE status = 'PENDING';

CREATE TABLE webhook_events (
    event_id    text        PRIMARY KEY,
    topup_id    uuid REFERENCES topups (id),
    received_at timestamptz NOT NULL DEFAULT now()
);
