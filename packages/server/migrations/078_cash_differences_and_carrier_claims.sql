-- ADR-035 (usuario, 2026-11-29): decisions on the cash count and on lost shipments.
-- chart_of_accounts: accounts of their own for what a cash count misses (5.1.02.07) or finds
-- over (4.2.01.02), instead of general expenses and other income.
-- company_settings.cash_difference_approval_limit: a count that differs by more than this needs
-- a manager, an administrator or whoever keeps the books to close or open the shift.
-- cash_shifts.opening_difference: what the opening count differs from the count of the close
-- before (negative: cash is missing). It is posted to the ledger when the shift opens.
-- shipments.carrier_claim_*: the claim to the carrier for a lost shipment written off
-- (status open, recovered or dismissed, the amount recovered, notes, who last changed it and when).
-- Reverse: DROP COLUMN of the seven columns. The two accounts stay (entries may use them).
-- (No semicolons in comments: the migration runner splits statements on them.)
INSERT IGNORE INTO chart_of_accounts (code, name, type) VALUES
    ('5.1.02.07', 'Faltantes de caja', 'expense'),
    ('4.2.01.02', 'Sobrantes de caja', 'revenue');

ALTER TABLE company_settings ADD COLUMN cash_difference_approval_limit DECIMAL(15,2) NOT NULL DEFAULT 5000.00;

ALTER TABLE cash_shifts ADD COLUMN opening_difference DECIMAL(15,2) NULL;

ALTER TABLE shipments
    ADD COLUMN carrier_claim_status VARCHAR(20) NULL,
    ADD COLUMN carrier_claim_amount DECIMAL(15,2) NULL,
    ADD COLUMN carrier_claim_notes VARCHAR(500) NULL,
    ADD COLUMN carrier_claim_updated_at DATETIME NULL,
    ADD COLUMN carrier_claim_updated_by VARCHAR(36) NULL;
