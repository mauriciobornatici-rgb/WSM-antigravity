import crypto from 'crypto';
import pool from '../../config/db.js';
import auditService from '../../services/audit.service.js';
import { businessError } from '../../utils/businessError.js';

// Plan integral, etapa 2: a shipment and its history. A shipment that is on its way can report
// news; once it ended (delivered, back at the shop, lost) it takes no more events.
export const SHIPMENT_STATUSES = Object.freeze([
    'dispatched', 'in_transit', 'at_branch', 'out_for_delivery', 'delivery_failed', 'delayed',
    'returned_to_sender', 'lost', 'delivered',
]);
const FINAL_STATUSES = new Set(['delivered', 'returned_to_sender', 'lost']);
// 'delivered' goes through the order's delivery (it records who received it).
const EVENT_STATUSES = new Set(SHIPMENT_STATUSES.filter((status) => status !== 'dispatched' && status !== 'delivered'));

const clean = (value) => {
    const text = value == null ? '' : String(value).trim();
    return text === '' ? null : text;
};

export class ShipmentService {
    constructor({ db = pool, audit = auditService } = {}) {
        this.db = db;
        this.audit = audit;
    }

    // ---- carriers ----

    async listCarriers({ includeInactive = false } = {}) {
        const [rows] = await this.db.query(
            `SELECT id, name, tracking_url_template, phone, notes, active FROM carriers
             ${includeInactive ? '' : 'WHERE active = 1'} ORDER BY name`
        );
        return rows;
    }

    async createCarrier(data, userId = null, ipAddress = null) {
        const id = crypto.randomUUID();
        const row = this._carrierRow(data);
        try {
            await this.db.query(
                'INSERT INTO carriers (id, name, tracking_url_template, phone, notes, active) VALUES (?, ?, ?, ?, ?, ?)',
                [id, row.name, row.tracking_url_template, row.phone, row.notes, row.active]
            );
        } catch (error) {
            throw this._carrierError(error, row.name);
        }
        await this.audit.log({ user_id: userId, action: 'CREATE_CARRIER', entity_type: 'carrier', entity_id: id, new_values: row, ip_address: ipAddress });
        return { id, ...row };
    }

    async updateCarrier(id, data, userId = null, ipAddress = null) {
        const [existing] = await this.db.query('SELECT id FROM carriers WHERE id = ? LIMIT 1', [id]);
        if (existing.length === 0) throw businessError(404, { error: 'carrier_not_found', message: 'Transportista no encontrado.' });
        const row = this._carrierRow(data);
        try {
            await this.db.query(
                'UPDATE carriers SET name = ?, tracking_url_template = ?, phone = ?, notes = ?, active = ? WHERE id = ?',
                [row.name, row.tracking_url_template, row.phone, row.notes, row.active, id]
            );
        } catch (error) {
            throw this._carrierError(error, row.name);
        }
        await this.audit.log({ user_id: userId, action: 'UPDATE_CARRIER', entity_type: 'carrier', entity_id: id, new_values: row, ip_address: ipAddress });
        return { id, ...row };
    }

    _carrierRow(data) {
        return {
            name: String(data.name).trim(),
            tracking_url_template: clean(data.tracking_url_template),
            phone: clean(data.phone),
            notes: clean(data.notes),
            active: data.active === false ? 0 : 1,
        };
    }

    _carrierError(error, name) {
        if (error?.code === 'ER_DUP_ENTRY') {
            return businessError(409, { error: 'duplicate_carrier', message: `Ya existe un transportista llamado ${name}.` });
        }
        return error;
    }

    // ---- shipments, inside the order's transaction ----

    /**
     * The shipment of an order being dispatched (the order row is locked by the caller). A
     * delivery needs its carrier and its destination; what the dispatch does not say comes from
     * the order.
     */
    async createForDispatch(connection, { order, data, userId = null }) {
        if (!data.carrier_id) {
            throw businessError(400, { error: 'carrier_required', message: 'Elegí el transportista del envío.' });
        }
        const [carriers] = await connection.query('SELECT id, name, active FROM carriers WHERE id = ? LIMIT 1', [data.carrier_id]);
        const carrier = carriers[0];
        if (!carrier || Number(carrier.active) === 0) {
            throw businessError(400, { error: 'carrier_not_found', message: 'El transportista no existe o está dado de baja.' });
        }
        const address = clean(data.shipping_address) || clean(order.shipping_address);
        if (!address) {
            throw businessError(400, { error: 'shipping_address_required', message: 'Indicá la dirección de entrega del envío.' });
        }
        const [open] = await connection.query(
            "SELECT id FROM shipments WHERE order_id = ? AND direction = 'outbound' AND status NOT IN ('delivered', 'returned_to_sender', 'lost') LIMIT 1",
            [order.id]
        );
        if (open.length > 0) {
            throw businessError(409, { error: 'shipment_in_progress', message: 'El pedido ya tiene un envío en curso.' });
        }

        const id = crypto.randomUUID();
        const packages = Number.isInteger(Number(data.packages)) && Number(data.packages) > 0 ? Number(data.packages) : 1;
        await connection.query(
            `INSERT INTO shipments (
                id, order_id, direction, carrier_id, carrier_name, tracking_code, status,
                recipient_name, recipient_dni, recipient_phone, address_line, city, province, postal_code,
                packages, estimated_delivery, dispatched_by, dispatched_at, notes, created_by
             ) VALUES (?, ?, 'outbound', ?, ?, ?, 'dispatched', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, ?)`,
            [
                id, order.id, carrier.id, carrier.name, clean(data.tracking_number),
                clean(data.recipient_name) || clean(order.customer_name), clean(data.recipient_dni), clean(data.recipient_phone),
                address, clean(data.city), clean(data.province), clean(data.postal_code),
                packages, data.estimated_delivery || null, userId, clean(data.notes), userId,
            ]
        );
        await this._insertEvent(connection, id, {
            status: 'dispatched', description: `Despachado con ${carrier.name}`, source: 'system', userId,
        });
        return { id, carrier_name: carrier.name };
    }

    /** The order was delivered: its shipment on the way ends, with who received it. */
    async markDelivered(connection, { orderId, data, userId = null }) {
        const [rows] = await connection.query(
            "SELECT id FROM shipments WHERE order_id = ? AND direction = 'outbound' AND status NOT IN ('delivered', 'returned_to_sender', 'lost') ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
            [orderId]
        );
        if (rows.length === 0) return null;
        const shipmentId = rows[0].id;
        await connection.query(
            "UPDATE shipments SET status = 'delivered', delivered_at = NOW(), received_by_name = ?, received_by_dni = ? WHERE id = ?",
            [clean(data.recipient_name), clean(data.recipient_dni), shipmentId]
        );
        await this._insertEvent(connection, shipmentId, {
            status: 'delivered',
            description: [`Recibió ${clean(data.recipient_name) || 'sin nombre'}`, clean(data.delivery_notes)].filter(Boolean).join('. '),
            source: 'system',
            userId,
        });
        return shipmentId;
    }

    async _insertEvent(connection, shipmentId, { status, description = null, location = null, source = 'manual', userId = null, occurredAt = null }) {
        await connection.query(
            `INSERT INTO shipment_events (id, shipment_id, status, occurred_at, description, location, source, user_id)
             VALUES (?, ?, ?, COALESCE(?, NOW()), ?, ?, ?, ?)`,
            [crypto.randomUUID(), shipmentId, status, occurredAt, clean(description), clean(location), source, userId]
        );
    }

    // ---- news of a shipment on its way ----

    async addEvent(shipmentId, data, userId = null, ipAddress = null) {
        if (!EVENT_STATUSES.has(data.status)) {
            throw businessError(400, { error: 'invalid_shipment_status', message: 'Estado de envío no válido. La entrega se registra desde el pedido.' });
        }
        const connection = await this.db.getConnection();
        try {
            await connection.beginTransaction();
            const [rows] = await connection.query('SELECT id, status, order_id FROM shipments WHERE id = ? FOR UPDATE', [shipmentId]);
            const shipment = rows[0];
            if (!shipment) throw businessError(404, { error: 'shipment_not_found', message: 'Envío no encontrado.' });
            if (FINAL_STATUSES.has(shipment.status)) {
                throw businessError(409, { error: 'shipment_closed', message: 'El envío ya terminó: no admite más novedades.' });
            }
            await connection.query(
                'UPDATE shipments SET status = ?, estimated_delivery = COALESCE(?, estimated_delivery) WHERE id = ?',
                [data.status, data.estimated_delivery || null, shipmentId]
            );
            await this._insertEvent(connection, shipmentId, {
                status: data.status, description: data.description, location: data.location, userId, occurredAt: data.occurred_at || null,
            });
            await this.audit.log({
                user_id: userId, action: 'SHIPMENT_EVENT', entity_type: 'shipment', entity_id: shipmentId,
                old_values: { status: shipment.status }, new_values: { status: data.status, description: data.description || null },
                ip_address: ipAddress,
            }, connection);
            await connection.commit();
            return { success: true, shipment_id: shipmentId, status: data.status };
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    // ---- reading ----

    async getShipments(filters = {}) {
        const where = ['1=1'];
        const params = [];
        if (filters.status === 'open') where.push("s.status NOT IN ('delivered', 'returned_to_sender', 'lost')");
        else if (filters.status === 'overdue') where.push("s.status NOT IN ('delivered', 'returned_to_sender', 'lost') AND s.estimated_delivery IS NOT NULL AND s.estimated_delivery < NOW()");
        else if (filters.status) { where.push('s.status = ?'); params.push(filters.status); }
        if (filters.carrier_id) { where.push('s.carrier_id = ?'); params.push(filters.carrier_id); }
        if (filters.order_id) { where.push('s.order_id = ?'); params.push(filters.order_id); }
        if (filters.direction) { where.push('s.direction = ?'); params.push(filters.direction); }
        const limit = Math.min(Math.max(Number(filters.limit) || 100, 1), 500);
        const page = Math.max(Number(filters.page) || 1, 1);
        const [rows] = await this.db.query(
            `SELECT s.*, o.customer_name AS order_customer_name, o.status AS order_status, o.external_source,
                    o.created_at AS ordered_at, c.tracking_url_template, u.name AS dispatched_by_name,
                    (s.status NOT IN ('delivered', 'returned_to_sender', 'lost')
                        AND s.estimated_delivery IS NOT NULL AND s.estimated_delivery < NOW()) AS overdue
             FROM shipments s
             JOIN orders o ON o.id = s.order_id
             LEFT JOIN carriers c ON c.id = s.carrier_id
             LEFT JOIN users u ON u.id = s.dispatched_by
             WHERE ${where.join(' AND ')}
             ORDER BY s.created_at DESC LIMIT ? OFFSET ?`,
            [...params, limit, (page - 1) * limit]
        );
        return rows.map((row) => this._present(row));
    }

    async getShipment(id) {
        const [rows] = await this.db.query(
            `SELECT s.*, o.customer_name AS order_customer_name, o.status AS order_status, o.external_source,
                    o.created_at AS ordered_at, o.counter_name AS ordered_through, c.tracking_url_template,
                    u.name AS dispatched_by_name,
                    (s.status NOT IN ('delivered', 'returned_to_sender', 'lost')
                        AND s.estimated_delivery IS NOT NULL AND s.estimated_delivery < NOW()) AS overdue
             FROM shipments s
             JOIN orders o ON o.id = s.order_id
             LEFT JOIN carriers c ON c.id = s.carrier_id
             LEFT JOIN users u ON u.id = s.dispatched_by
             WHERE s.id = ? LIMIT 1`,
            [id]
        );
        if (rows.length === 0) throw businessError(404, { error: 'shipment_not_found', message: 'Envío no encontrado.' });
        const [events] = await this.db.query(
            `SELECT e.id, e.status, e.occurred_at, e.description, e.location, e.source, u.name AS user_name
             FROM shipment_events e LEFT JOIN users u ON u.id = e.user_id
             WHERE e.shipment_id = ? ORDER BY e.occurred_at, e.seq`,
            [id]
        );
        return { ...this._present(rows[0]), events };
    }

    _present(row) {
        const { tracking_url_template: template, ...shipment } = row;
        const trackingUrl = template && shipment.tracking_code
            ? String(template).replace('{code}', encodeURIComponent(shipment.tracking_code))
            : null;
        return { ...shipment, overdue: Number(row.overdue) === 1, tracking_url: trackingUrl };
    }
}

export default new ShipmentService();
