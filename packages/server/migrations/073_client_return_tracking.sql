-- Plan integral, etapa 3 (usuario, 2026-11-29): returns traced.
-- client_returns.received_by / received_at: who took the return at the shop and when.
-- client_returns.channel: how it came back ('counter' at the shop, 'shipment' sent by the customer).
-- client_returns.closed_reason: why it was rejected or annulled.
-- client_return_items.reason_code: why that product came back (size, defect, wrong_item, regret, other).
-- client_return_items.item_condition: the state it came back in (new, used, damaged). It is apart
-- from condition_status, which says where the unit goes.
-- Returns loaded before keep these columns empty.
-- Reverse: DROP COLUMN of the six columns.
-- (No semicolons in comments: the migration runner splits statements on them.)
ALTER TABLE client_returns ADD COLUMN received_by VARCHAR(36) NULL;
ALTER TABLE client_returns ADD COLUMN received_at DATETIME NULL;
ALTER TABLE client_returns ADD COLUMN channel VARCHAR(20) NULL;
ALTER TABLE client_returns ADD COLUMN closed_reason VARCHAR(500) NULL;
ALTER TABLE client_return_items ADD COLUMN reason_code VARCHAR(30) NULL;
ALTER TABLE client_return_items ADD COLUMN item_condition VARCHAR(20) NULL;