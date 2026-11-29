-- AUD-019 (2026-11-29): the shipments that 072 created from old orders follow the order's state.
-- 1. Orders that were dispatched without a dispatch date (their status was changed by hand or by
--    the online shop) get their shipment too, dated with the order's last change.
-- 2. A shipment still open whose order ended (delivered, completed or returned) is closed as
--    delivered, on the order's delivery date or, without one, on its last change.
-- 3. A shipment still open whose order was annulled is closed as cancelled.
-- Each closed shipment gets the event that says so. The address is cut to the column's size.
-- Running it again changes nothing: every statement only touches rows that still need it.
-- Reverse: none needed (it only closes shipments of orders that already ended).
-- (No semicolons in comments: the migration runner splits statements on them.)
INSERT INTO shipments (id, order_id, direction, tracking_code, status, recipient_name, recipient_dni, address_line,
                       estimated_delivery, dispatched_at, notes)
SELECT UUID(), o.id, 'outbound', o.tracking_number, 'dispatched', o.recipient_name, o.recipient_dni,
       LEFT(o.shipping_address, 500), o.estimated_delivery, COALESCE(o.dispatched_at, o.updated_at, o.created_at),
       'Creado a partir de los datos del pedido (anterior al registro de envíos)'
FROM orders o
WHERE o.shipping_method = 'delivery' AND o.deleted_at IS NULL
  AND o.status IN ('dispatched', 'delivered', 'completed', 'returned')
  AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.id);

INSERT INTO shipment_events (id, shipment_id, status, occurred_at, description, source)
SELECT UUID(), s.id, 'dispatched', s.dispatched_at, 'Despacho registrado en el pedido', 'system'
FROM shipments s
WHERE s.dispatched_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM shipment_events e WHERE e.shipment_id = s.id);

UPDATE shipments s
JOIN orders o ON o.id = s.order_id
SET s.status = 'delivered',
    s.delivered_at = COALESCE(s.delivered_at, o.delivered_at, o.updated_at, NOW()),
    s.received_by_name = COALESCE(s.received_by_name, o.recipient_name),
    s.received_by_dni = COALESCE(s.received_by_dni, o.recipient_dni)
WHERE s.direction = 'outbound' AND o.status IN ('delivered', 'completed', 'returned')
  AND s.status NOT IN ('delivered', 'returned_to_sender', 'lost', 'cancelled');

INSERT INTO shipment_events (id, shipment_id, status, occurred_at, description, source)
SELECT UUID(), s.id, 'delivered', s.delivered_at, 'Entrega registrada en el pedido', 'system'
FROM shipments s
WHERE s.status = 'delivered' AND s.delivered_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM shipment_events e WHERE e.shipment_id = s.id AND e.status = 'delivered');

UPDATE shipments s
JOIN orders o ON o.id = s.order_id
SET s.status = 'cancelled'
WHERE s.direction = 'outbound' AND o.status = 'cancelled'
  AND s.status NOT IN ('delivered', 'returned_to_sender', 'lost', 'cancelled');

INSERT INTO shipment_events (id, shipment_id, status, occurred_at, description, source)
SELECT UUID(), s.id, 'cancelled', NOW(), 'El pedido se anuló', 'system'
FROM shipments s
WHERE s.status = 'cancelled'
  AND NOT EXISTS (SELECT 1 FROM shipment_events e WHERE e.shipment_id = s.id AND e.status = 'cancelled');
