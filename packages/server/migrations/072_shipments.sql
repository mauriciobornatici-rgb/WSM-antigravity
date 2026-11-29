-- Plan integral, etapa 2 (usuario, 2026-11-29): shipments traced with their carrier.
-- carriers: who carries the shipments (tracking_url_template holds {code} where the tracking code goes).
-- shipments: one row per shipment of an order (direction 'outbound', or 'inbound' for goods a
-- customer sends back). Who it is for, where it goes, who prepared and dispatched it, when it left,
-- when it should arrive, when it arrived and who received it.
-- shipment_events: its history (source: manual, system or tiendanube). seq keeps the order in which
-- events were recorded when two share the same second.
-- Orders already dispatched get one shipment from the columns the order kept until now.
-- No foreign keys on purpose (as 060, 067 and 069): a database seeded before may hold another collation.
-- Reverse: DROP TABLE shipment_events, DROP TABLE shipments, DROP TABLE carriers.
-- (No semicolons in comments: the migration runner splits statements on them.)
CREATE TABLE IF NOT EXISTS carriers (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    tracking_url_template VARCHAR(500) NULL,
    phone VARCHAR(60) NULL,
    notes VARCHAR(500) NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_carriers_name (name)
);

CREATE TABLE IF NOT EXISTS shipments (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    order_id VARCHAR(36) NOT NULL,
    direction VARCHAR(10) NOT NULL DEFAULT 'outbound',
    carrier_id VARCHAR(36) NULL,
    carrier_name VARCHAR(120) NULL,
    tracking_code VARCHAR(100) NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'dispatched',
    recipient_name VARCHAR(255) NULL,
    recipient_dni VARCHAR(100) NULL,
    recipient_phone VARCHAR(60) NULL,
    address_line VARCHAR(500) NULL,
    city VARCHAR(120) NULL,
    province VARCHAR(120) NULL,
    postal_code VARCHAR(20) NULL,
    packages INT NOT NULL DEFAULT 1,
    estimated_delivery DATETIME NULL,
    dispatched_by VARCHAR(36) NULL,
    dispatched_at DATETIME NULL,
    delivered_at DATETIME NULL,
    received_by_name VARCHAR(255) NULL,
    received_by_dni VARCHAR(100) NULL,
    notes VARCHAR(1000) NULL,
    created_by VARCHAR(36) NULL,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_shipments_order (order_id),
    INDEX idx_shipments_status (status, estimated_delivery),
    INDEX idx_shipments_carrier (carrier_id)
);

CREATE TABLE IF NOT EXISTS shipment_events (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    shipment_id VARCHAR(36) NOT NULL,
    status VARCHAR(30) NOT NULL,
    occurred_at DATETIME NOT NULL,
    description VARCHAR(500) NULL,
    location VARCHAR(200) NULL,
    source VARCHAR(20) NOT NULL DEFAULT 'manual',
    user_id VARCHAR(36) NULL,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    seq BIGINT NOT NULL AUTO_INCREMENT,
    UNIQUE KEY uq_shipment_events_seq (seq),
    INDEX idx_shipment_events_shipment (shipment_id, occurred_at)
);

INSERT INTO shipments (id, order_id, direction, tracking_code, status, recipient_name, recipient_dni, address_line,
                       estimated_delivery, dispatched_at, delivered_at, received_by_name, received_by_dni, notes)
SELECT UUID(), o.id, 'outbound', o.tracking_number,
       CASE WHEN o.delivered_at IS NOT NULL THEN 'delivered' ELSE 'dispatched' END,
       o.recipient_name, o.recipient_dni, o.shipping_address, o.estimated_delivery, o.dispatched_at, o.delivered_at,
       CASE WHEN o.delivered_at IS NOT NULL THEN o.recipient_name END,
       CASE WHEN o.delivered_at IS NOT NULL THEN o.recipient_dni END,
       'Creado a partir de los datos del pedido (anterior al registro de envíos)'
FROM orders o
WHERE o.dispatched_at IS NOT NULL AND o.shipping_method = 'delivery' AND o.deleted_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.id);

INSERT INTO shipment_events (id, shipment_id, status, occurred_at, description, source)
SELECT UUID(), s.id, 'dispatched', s.dispatched_at, 'Despacho registrado en el pedido', 'system'
FROM shipments s
WHERE s.dispatched_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM shipment_events e WHERE e.shipment_id = s.id);

INSERT INTO shipment_events (id, shipment_id, status, occurred_at, description, source)
SELECT UUID(), s.id, 'delivered', s.delivered_at, 'Entrega registrada en el pedido', 'system'
FROM shipments s
WHERE s.delivered_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM shipment_events e WHERE e.shipment_id = s.id AND e.status = 'delivered');