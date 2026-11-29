-- Internal correction of a supplier voucher entered in error. Its original number, VAT and journal
-- entry stay in place. Only the active registration of a voucher must be unique.
ALTER TABLE supplier_credit_notes
    ADD COLUMN corrected_at DATETIME NULL,
    ADD COLUMN corrected_by VARCHAR(36) NULL,
    ADD COLUMN correction_reason VARCHAR(500) NULL,
    ADD COLUMN correction_entry_id VARCHAR(36) NULL,
    ADD COLUMN active_number VARCHAR(100) GENERATED ALWAYS AS (CASE WHEN corrected_at IS NULL THEN credit_note_number ELSE NULL END) STORED,
    DROP INDEX uq_supplier_credit_notes_number,
    ADD UNIQUE KEY uq_supplier_credit_notes_active_number (supplier_id, credit_note_type, active_number),
    ADD CONSTRAINT chk_supplier_credit_notes_correction CHECK (
        (corrected_at IS NULL AND corrected_by IS NULL AND correction_reason IS NULL AND correction_entry_id IS NULL)
        OR (corrected_at IS NOT NULL AND corrected_by IS NOT NULL AND correction_reason IS NOT NULL AND CHAR_LENGTH(TRIM(correction_reason)) > 0 AND correction_entry_id IS NOT NULL)
    );
