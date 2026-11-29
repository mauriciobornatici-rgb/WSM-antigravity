-- Plan integral 1.5 (usuario, 2026-11-29): the daily control keeps each run.
-- control_runs: one row per run of the controls (stock, ledger, cash, ARCA, online shop, shipments).
-- trigger_source says who started it ('schedule' or 'manual'). results holds what each control
-- found, as JSON. The controls only read: this is the only table the daily control writes.
-- No foreign keys on purpose (as 060, 067, 069 and 072).
-- Reverse: DROP TABLE control_runs.
-- (No semicolons in comments: the migration runner splits statements on them.)
CREATE TABLE IF NOT EXISTS control_runs (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    trigger_source VARCHAR(20) NOT NULL DEFAULT 'schedule',
    user_id VARCHAR(36) NULL,
    started_at DATETIME NOT NULL,
    finished_at DATETIME NOT NULL,
    ok TINYINT(1) NOT NULL,
    failed_count INT NOT NULL DEFAULT 0,
    results JSON NOT NULL,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_control_runs_started (started_at)
);
