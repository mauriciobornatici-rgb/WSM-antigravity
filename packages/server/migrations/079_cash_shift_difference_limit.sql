-- ADR-036 (usuario, 2026-11-29): the limit for a cash difference is set when the shift opens.
-- It is policy and changes over time, so each shift keeps the limit it was opened with.
-- cash_shifts.difference_limit: a count that differs by more than this, at the opening or at the
-- close of this shift, needs a manager, an administrator or whoever keeps the books.
-- Shifts opened before keep it empty and use the limit in force (the one of the last shift
-- opened with a limit, or company_settings.cash_difference_approval_limit).
-- Reverse: DROP COLUMN difference_limit.
-- (No semicolons in comments: the migration runner splits statements on them.)
ALTER TABLE cash_shifts ADD COLUMN difference_limit DECIMAL(15,2) NULL;
