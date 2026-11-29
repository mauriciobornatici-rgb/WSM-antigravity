-- Plan integral, etapa 3.5 (usuario, 2026-11-29): what the customer got for a return.
-- client_return_refunds: each time money is handed back for an approved return, in cash from
-- an open shift or by bank transfer. What is not refunded stays as credit in the customer's account.
-- shift_id and shift_payment_id are set for cash (the refund shows in the shift count).
-- reference holds the bank reference of a transfer.
-- idempotency_key: a retried request answers the refund already recorded.
-- No foreign keys on purpose (as 060, 067, 069 and 072): a database seeded before may hold another collation.
-- Reverse: DROP TABLE client_return_refunds.
-- (No semicolons in comments: the migration runner splits statements on them.)
CREATE TABLE IF NOT EXISTS client_return_refunds (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    return_id VARCHAR(36) NOT NULL,
    method VARCHAR(20) NOT NULL,
    amount DECIMAL(15,2) NOT NULL,
    shift_id VARCHAR(36) NULL,
    shift_payment_id VARCHAR(36) NULL,
    reference VARCHAR(100) NULL,
    notes VARCHAR(500) NULL,
    idempotency_key VARCHAR(64) NULL,
    created_by VARCHAR(36) NULL,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_client_return_refunds_key (idempotency_key),
    KEY idx_client_return_refunds_return (return_id),
    CONSTRAINT chk_client_return_refunds_amount CHECK (amount > 0),
    CONSTRAINT chk_client_return_refunds_method CHECK (method IN ('cash', 'transfer'))
);
