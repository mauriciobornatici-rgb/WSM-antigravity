import crypto from 'crypto';
import pool from '../../config/db.js';
import auditService from '../../services/audit.service.js';
import { businessError } from '../../utils/businessError.js';

// Plan integral, etapa 2: a shipment and its history. A shipment that is on its way can report
// news; once it ended (delivered, back at the shop, lost) it takes no more events.
export const SHIPMENT_STATUSES = Object.freeze([
    'dispatched', 'in_transit', 'at_branch', 'out_for_delivery', 'delivery_failed', 'delayed',
    'returned_to_sender', 'lost', 'delivered', 'cancelled',
]);
// 'cancelled': the order was annulled while the shipment was on its way.
const FINAL_STATUSES = new Set(['delivered', 'returned_to_sender', 'lost', 'cancelled']);
// 'delivered' goes through the order's delivery (it records who received it).
const EVENT_STATUSES = new Set(SHIPMENT_STATUSES.filter((status) => !['dispatched', 'delivered', 'cancelled'].includes(status)));
const ADDRESS_MAX = 500;

// A date typed by the user or sent by a client: a real date, or null. Never an unparsed string
// for MySQL to reject (AUD-019).
const toDate = (value) => {
    if (value == null || value === '') return null;
    const text = String(value);
    // A day without a time is that day at the shop, not midnight UTC.
    const date = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00`) : new Date(text);
    if (Number.isNaN(date.getTime())) {
        throw businessError(400, { error: 'invalid_date', message: 'La fecha indicada no es válida.' });
    }
    return date;
};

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
        const address = (clean(data.shipping_address) || clean(order.shipping_address) || '').slice(0, ADDRESS_MAX);
        if (!address) {
            throw businessError(400, { error: 'shipping_address_required', message: 'Indicá la dirección de entrega del envío.' });
        }
        const last = await this._lastOutbound(connection, order.id);
        if (last && !FINAL_STATUSES.has(last.status)) {
            throw businessError(409, { error: 'shipment_in_progress', message: 'El pedido ya tiene un envío en curso.' });
        }
        if (last?.status === 'lost') {
            // The goods of a lost shipment are gone: sending again takes new units, which this
            // dispatch would not deduct from stock.
            throw businessError(409, {
                error: 'shipment_lost',
                message: 'El envío de este pedido figura extraviado: dalo de baja desde Envíos (se acredita al cliente) y cargá un pedido nuevo para reponerlo.',
            });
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
                packages, toDate(data.estimated_delivery), userId, clean(data.notes), userId,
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
            "SELECT id FROM shipments WHERE order_id = ? AND direction = 'outbound' AND status NOT IN ('delivered', 'returned_to_sender', 'lost', 'cancelled') ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
            [orderId]
        );
        if (rows.length === 0) {
            const last = await this._lastOutbound(connection, orderId);
            if (last && (last.status === 'lost' || last.status === 'returned_to_sender')) {
                // AUD-019: the order would say "delivered" while its shipment says it never arrived.
                throw businessError(409, {
                    error: 'shipment_closed_without_delivery',
                    message: last.status === 'lost'
                        ? 'El envío de este pedido figura extraviado: no se puede registrar la entrega. Dalo de baja desde Envíos.'
                        : 'El envío de este pedido volvió al local: despachalo de nuevo antes de registrar la entrega.',
                });
            }
            return null;
        }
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

    async _lastOutbound(connection, orderId) {
        const [rows] = await connection.query(
            "SELECT id, status FROM shipments WHERE order_id = ? AND direction = 'outbound' ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE",
            [orderId]
        );
        return rows[0] || null;
    }

    /** A pickup at the shop cannot leave a shipment on its way behind. */
    async assertNoOpenShipment(connection, orderId) {
        const last = await this._lastOutbound(connection, orderId);
        if (last && !FINAL_STATUSES.has(last.status)) {
            throw businessError(409, { error: 'shipment_in_progress', message: 'El pedido tiene un envío en curso: registrá primero qué pasó con ese envío.' });
        }
    }

    /** Annulling an order gives its stock back: not when its goods were lost on the way. */
    async assertOrderCancellable(connection, order) {
        if (order.shipping_method !== 'delivery') return;
        const last = await this._lastOutbound(connection, order.id);
        if (last?.status === 'lost') {
            throw businessError(409, {
                error: 'shipment_lost',
                message: 'El envío de este pedido figura extraviado: anularlo devolvería al stock mercadería que no está. Dalo de baja desde Envíos.',
            });
        }
    }

    /**
     * Keeps the shipment in step with an order whose status changed outside dispatch and
     * deliver (a status change at the shop, or one reported by a sales channel). The order row
     * is locked by the caller.
     */
    async syncWithOrderStatus(connection, { order, nextStatus, userId = null, source = 'system' }) {
        if (order.shipping_method !== 'delivery') return null;
        if (!['dispatched', 'delivered', 'completed', 'cancelled'].includes(nextStatus)) return null;
        const last = await this._lastOutbound(connection, order.id);
        const open = Boolean(last) && !FINAL_STATUSES.has(last.status);

        if (nextStatus === 'dispatched') {
            if (open) return last.id;
            // Dispatched by the channel: the shipment exists even if the carrier is not known yet.
            const id = crypto.randomUUID();
            await connection.query(
                `INSERT INTO shipments (id, order_id, direction, tracking_code, status, recipient_name, recipient_dni,
                                        address_line, estimated_delivery, dispatched_by, dispatched_at, notes, created_by)
                 VALUES (?, ?, 'outbound', ?, 'dispatched', ?, ?, ?, ?, ?, NOW(), ?, ?)`,
                [
                    id, order.id, clean(order.tracking_number), clean(order.recipient_name) || clean(order.customer_name),
                    clean(order.recipient_dni), (clean(order.shipping_address) || '').slice(0, ADDRESS_MAX) || null,
                    order.estimated_delivery || null, userId, 'Despacho informado sin transportista', userId,
                ]
            );
            await connection.query('UPDATE orders SET dispatched_at = COALESCE(dispatched_at, NOW()) WHERE id = ?', [order.id]);
            await this._insertEvent(connection, id, { status: 'dispatched', description: 'Despacho informado en el pedido', source, userId });
            return id;
        }
        if (!open) {
            if (last?.status === 'lost' && nextStatus !== 'cancelled') {
                // AUD-020: the online shop saying "delivered" does not find a lost parcel.
                throw businessError(409, {
                    error: 'shipment_closed_without_delivery',
                    message: 'El envío de este pedido figura extraviado: no se puede marcar como entregado. Dalo de baja desde Envíos.',
                });
            }
            return null;
        }
        if (nextStatus === 'cancelled') {
            await connection.query("UPDATE shipments SET status = 'cancelled' WHERE id = ?", [last.id]);
            await this._insertEvent(connection, last.id, { status: 'cancelled', description: 'El pedido se anuló', source, userId });
            return last.id;
        }
        await connection.query("UPDATE shipments SET status = 'delivered', delivered_at = NOW() WHERE id = ?", [last.id]);
        await connection.query('UPDATE orders SET delivered_at = COALESCE(delivered_at, NOW()) WHERE id = ?', [order.id]);
        await this._insertEvent(connection, last.id, { status: 'delivered', description: 'Entrega informada en el pedido', source, userId });
        return last.id;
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
            const occurredAt = toDate(data.occurred_at);
            if (occurredAt && occurredAt.getTime() > Date.now() + 5 * 60 * 1000) {
                throw businessError(400, { error: 'invalid_date', message: 'La novedad no puede tener una fecha futura.' });
            }
            await connection.query(
                'UPDATE shipments SET status = ?, estimated_delivery = COALESCE(?, estimated_delivery) WHERE id = ?',
                [data.status, toDate(data.estimated_delivery), shipmentId]
            );
            await this._insertEvent(connection, shipmentId, {
                status: data.status, description: data.description, location: data.location, userId, occurredAt,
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

    // ---- the claim to the carrier for a lost shipment (ADR-035) ----

    /**
     * Follows the claim: still open, recovered (with what the carrier paid) or dismissed. It
     * only records the claim. The money a carrier pays is entered where it comes in (a cash or
     * bank income): no entry is posted here.
     */
    async updateCarrierClaim(shipmentId, data, userId = null, ipAddress = null) {
        const connection = await this.db.getConnection();
        try {
            await connection.beginTransaction();
            const [rows] = await connection.query('SELECT id, status, carrier_claim_status FROM shipments WHERE id = ? FOR UPDATE', [shipmentId]);
            const shipment = rows[0];
            if (!shipment) throw businessError(404, { error: 'shipment_not_found', message: 'Envío no encontrado.' });
            if (shipment.status !== 'lost' || !shipment.carrier_claim_status) {
                throw businessError(409, { error: 'no_carrier_claim', message: 'Este envío no tiene un reclamo al transportista: primero dalo de baja como extraviado.' });
            }
            const amount = data.status === 'recovered' ? Number(data.amount || 0) : null;
            if (data.status === 'recovered' && !(amount > 0)) {
                throw businessError(400, { error: 'claim_amount_required', message: 'Indicá cuánto pagó el transportista.' });
            }
            await connection.query(
                'UPDATE shipments SET carrier_claim_status = ?, carrier_claim_amount = ?, carrier_claim_notes = ?, carrier_claim_updated_at = NOW(), carrier_claim_updated_by = ? WHERE id = ?',
                [data.status, amount, clean(data.notes), userId, shipmentId]
            );
            const text = { open: 'Reclamo al transportista: en gestión', recovered: `Reclamo al transportista: pagó $ ${Number(amount).toFixed(2)}`, dismissed: 'Reclamo al transportista: cerrado sin cobrar' }[data.status];
            await this._insertEvent(connection, shipmentId, { status: 'lost', description: [text, clean(data.notes)].filter(Boolean).join('. '), userId });
            await this.audit.log({
                user_id: userId, action: 'CARRIER_CLAIM', entity_type: 'shipment', entity_id: shipmentId,
                old_values: { carrier_claim_status: shipment.carrier_claim_status },
                new_values: { carrier_claim_status: data.status, carrier_claim_amount: amount },
                ip_address: ipAddress,
            }, connection);
            await connection.commit();
            return { success: true, shipment_id: shipmentId, carrier_claim_status: data.status, carrier_claim_amount: amount };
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
        if (filters.status === 'open') where.push("s.status NOT IN ('delivered', 'returned_to_sender', 'lost', 'cancelled')");
        else if (filters.status === 'overdue') where.push("s.status NOT IN ('delivered', 'returned_to_sender', 'lost', 'cancelled') AND s.estimated_delivery IS NOT NULL AND s.estimated_delivery < CURDATE()");
        else if (filters.status === 'claims') where.push("s.carrier_claim_status = 'open'");
        else if (filters.status) { where.push('s.status = ?'); params.push(filters.status); }
        if (filters.carrier_id) { where.push('s.carrier_id = ?'); params.push(filters.carrier_id); }
        if (filters.order_id) { where.push('s.order_id = ?'); params.push(filters.order_id); }
        if (filters.direction) { where.push('s.direction = ?'); params.push(filters.direction); }
        if (filters.q) {
            const like = `%${String(filters.q).replace(/[\\%_]/g, '\\$&')}%`;
            where.push('(s.recipient_name LIKE ? OR o.customer_name LIKE ? OR s.tracking_code LIKE ? OR s.carrier_name LIKE ?)');
            params.push(like, like, like, like);
        }
        if (filters.from) { where.push('s.dispatched_at >= ?'); params.push(`${filters.from} 00:00:00`); }
        if (filters.to) { where.push('s.dispatched_at < DATE_ADD(?, INTERVAL 1 DAY)'); params.push(`${filters.to} 00:00:00`); }
        const limit = Math.min(Math.max(Number(filters.limit) || 100, 1), 500);
        const page = Math.max(Number(filters.page) || 1, 1);
        const [rows] = await this.db.query(
            `SELECT s.*, o.customer_name AS order_customer_name, o.status AS order_status, o.external_source,
                    o.created_at AS ordered_at, c.tracking_url_template, u.name AS dispatched_by_name,
                    (s.status NOT IN ('delivered', 'returned_to_sender', 'lost', 'cancelled')
                        AND s.estimated_delivery IS NOT NULL AND s.estimated_delivery < CURDATE()) AS overdue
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
                    (s.status NOT IN ('delivered', 'returned_to_sender', 'lost', 'cancelled')
                        AND s.estimated_delivery IS NOT NULL AND s.estimated_delivery < CURDATE()) AS overdue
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
        // Only a web address becomes a link, whatever the template holds (AUD-019).
        const trackingUrl = template && shipment.tracking_code && /^https?:\/\//i.test(String(template))
            ? String(template).replace('{code}', encodeURIComponent(shipment.tracking_code))
            : null;
        return { ...shipment, overdue: Number(row.overdue) === 1, tracking_url: trackingUrl };
    }
}

export default new ShipmentService();
