import pool from '../../config/db.js';
import auditService from '../../services/audit.service.js';
import { businessError } from '../../utils/businessError.js';
import defaultShipments from '../shipping/ShipmentService.js';

export class DispatchOrderUseCase {
    constructor(dependencies = {}) {
        this.pool = dependencies.pool || pool;
        this.auditService = dependencies.auditService || auditService;
        this.shipments = dependencies.shipments || defaultShipments;
        this.normalizeOrderStatus = dependencies.normalizeOrderStatus;
        this.assertOrderTransition = dependencies.assertOrderTransition;
    }

    async execute(orderId, data, userId) {
        const connection = await this.pool.getConnection();
        try {
            await connection.beginTransaction();

            const [orders] = await connection.query('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
            if (orders.length === 0) throw businessError(404, { error: 'order_not_found', message: 'Pedido no encontrado.' });
            const currentStatus = typeof this.normalizeOrderStatus === 'function'
                ? this.normalizeOrderStatus(orders[0].status)
                : orders[0].status;

            const isPickup = data.shipping_method === 'pickup';
            const requestedNextStatus = isPickup ? 'delivered' : 'dispatched';
            const nextStatus = typeof this.assertOrderTransition === 'function'
                ? this.assertOrderTransition(currentStatus, requestedNextStatus)
                : requestedNextStatus;

            // Plan integral, etapa 2: a delivery is a shipment with its carrier, destination and history.
            if (isPickup) await this.shipments.assertNoOpenShipment(connection, orderId);
            const shipment = isPickup
                ? null
                : await this.shipments.createForDispatch(connection, { order: orders[0], data, userId });

            await connection.query(`
                UPDATE orders
                SET
                    status = ?,
                    shipping_method = ?,
                    tracking_number = ?,
                    estimated_delivery = ?,
                    -- What the dispatch does not say stays as the order had it (AUD-019).
                    shipping_address = COALESCE(?, shipping_address),
                    recipient_name = COALESCE(?, recipient_name),
                    recipient_dni = COALESCE(?, recipient_dni),
                    dispatched_at = NOW(),
                    delivered_at = CASE WHEN ? = 1 THEN NOW() ELSE delivered_at END
                WHERE id = ?
            `, [
                nextStatus,
                data.shipping_method || null,
                data.tracking_number || null,
                data.estimated_delivery || null,
                data.shipping_address || null,
                data.recipient_name || null,
                data.recipient_dni || null,
                isPickup ? 1 : 0,
                orderId
            ]);

            await this.auditService.log({
                user_id: userId,
                action: 'DISPATCH_ORDER',
                entity_type: 'order',
                entity_id: orderId,
                new_values: { status: nextStatus, ...data, ...(shipment ? { shipment_id: shipment.id, carrier: shipment.carrier_name } : {}) }
            }, connection);

            await connection.commit();
            const [updated] = await connection.query('SELECT * FROM orders WHERE id = ?', [orderId]);
            return updated[0];
        } catch (err) {
            await connection.rollback();
            throw err;
        } finally {
            connection.release();
        }
    }
}

export default new DispatchOrderUseCase();
