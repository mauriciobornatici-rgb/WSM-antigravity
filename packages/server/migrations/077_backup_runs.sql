-- Plan integral 1.3 and 1.5 (usuario, 2026-11-29): each backup leaves a record, so the daily
-- control can tell when the last one was made.
-- backup_runs: one row per backup that finished (file name, size, rows and SHA-256 of the SQL).
-- The backup script writes it after publishing the file. The dump itself stays read-only.
-- No foreign keys.
-- Reverse: DROP TABLE backup_runs.
-- (No semicolons in comments: the migration runner splits statements on them.)
CREATE TABLE IF NOT EXISTS backup_runs (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    finished_at DATETIME NOT NULL,
    file_name VARCHAR(255) NOT NULL,
    sha256 CHAR(64) NOT NULL,
    bytes BIGINT NOT NULL DEFAULT 0,
    total_rows BIGINT NOT NULL DEFAULT 0,
    host VARCHAR(100) NULL,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_backup_runs_finished (finished_at)
);
