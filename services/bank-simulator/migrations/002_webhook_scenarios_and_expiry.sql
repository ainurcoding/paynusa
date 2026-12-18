ALTER TABLE payments
    DROP CONSTRAINT payments_failure_reason_check;

ALTER TABLE payments
    ADD CONSTRAINT payments_failure_reason_check
    CHECK (
        failure_reason IS NULL OR failure_reason IN (
            'INSUFFICIENT_FUNDS', 'ACCOUNT_NOT_FOUND', 'ACCOUNT_BLOCKED', 'EXPIRED'
        )
    );

ALTER TABLE webhook_deliveries
    ADD COLUMN scenario_code text NOT NULL DEFAULT 'NORMAL'
    CHECK (scenario_code IN (
        'NORMAL', 'DUPLICATE', 'DELAYED', 'INVALID_SIGNATURE', 'AMOUNT_MISMATCH', 'REPLAY'
    ));

ALTER TABLE webhook_deliveries
    ADD COLUMN duplicate_sent boolean NOT NULL DEFAULT false;
