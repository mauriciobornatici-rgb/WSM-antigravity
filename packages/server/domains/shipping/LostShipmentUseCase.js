import pool from '../../config/db.js';
import auditService from '../../services/audit.service.js';
import { returnsService } from '../../services/warranties.service.js';
import { businessError } from '../../utils/businessError.js';

// How the return created for a lost shipment is told apart from one the customer brought.
export const LOST_SHIPMENT_CHANNEL = 'lost_shipment';

/**
 * A shipment the carrier lost (usuario, 2026-11-29, ADR-032): the goods are written off as a
 * loss and the customer is credited for everything the order charged, shipping included. The
 * credit note stays as credit in the account or is paid out with a refund.
 *
 * It is a return of the whole order with every unit as a loss, so stock, cost, credit note and
 * entries follow the same audited path as any return. The order ends as "returned".
 */
class LostShipmentUseCase {
    constructor({ db = pool, returns = returnsService, audit = auditService } = {}) {
        this.db = db;
        this.returns = returns;
        this.audit = audit;
    }

    async execute(shipmentId, options = {}) {
        // The shipment row stays locked from the first check to the last write: a second request
        // (a double click) waits and then finds the order already returned.
        const connection = await this.db.getConnection();
        try {
            await connection.beginTransaction();
            const result = await this._writeOff(connection, shipmentId, options);
            await connection.commit();
            return result;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    async _writeOff(connection, shipmentId, { userId = null, ipAddress = null } = {}) {
        const [shipments] = await connection.query('SELECT id, order_id, status FROM shipments WHERE id = ? FOR UPDATE', [shipmentId]);
        const shipment = shipments[0];
        if (!shipment) throw businessError(404, { error: 'shipment_not_found', message: 'Envío no encontrado.' });
        if (shipment.status !== 'lost') {
            throw businessError(409, { error: 'shipment_not_lost', message: 'Solo se da de baja un envío que figura extraviado.' });
        }
        const [orders] = await this.db.query(
            'SELECT id, status, invoice_id, payment_method, client_id FROM orders WHERE id = ? AND deleted_at IS NULL LIMIT 1',
            [shipment.order_id]
        );
        const order = orders[0];
        if (!order) throw businessError(404, { error: 'order_not_found', message: 'Pedido no encontrado.' });
        if (order.status === 'returned') {
            throw businessError(409, { error: 'shipment_loss_resolved', message: 'Este envío extraviado ya se dio de baja.' });
        }
        if (order.status !== 'dispatched') {
            throw businessError(409, { error: 'order_not_dispatched', message: 'El pedido de este envío ya no está despachado.' });
        }
        // A sale on account that was never invoiced is debt carried by the order itself: closing
        // the order would drop the debt and the credit note would credit it a second time.
        const [creditSplits] = await this.db.query(
            "SELECT 1 FROM order_payments WHERE order_id = ? AND payment_method = 'credit_account' LIMIT 1",
            [order.id]
        );
        if (!order.invoice_id && (order.payment_method === 'credit_account' || creditSplits.length > 0)) {
            throw businessError(409, {
                error: 'invoice_required',
                message: 'El pedido se vendió en cuenta corriente y no está facturado: facturalo antes de dar de baja el envío.',
            });
        }

        // A return still waiting for its decision would be left behind for good: the order ends
        // as returned and a return of a returned order can no longer be approved.
        const [waiting] = await this.db.query(
            "SELECT id FROM client_returns WHERE order_id = ? AND deleted_at IS NULL AND status = 'pending' LIMIT 1",
            [order.id]
        );
        if (waiting.length > 0) {
            throw businessError(409, {
                error: 'return_pending',
                message: 'Este pedido tiene una devolución pendiente: aprobala, rechazala o anulala antes de dar de baja el envío.',
            });
        }

        // What is left to give back of each product (earlier returns already count).
        const [lines] = await this.db.query(
            `SELECT oi.product_id, SUM(oi.quantity) AS quantity FROM order_items oi WHERE oi.order_id = ? GROUP BY oi.product_id`,
            [order.id]
        );
        const [returned] = await this.db.query(
            `SELECT ri.product_id, SUM(ri.quantity) AS quantity
             FROM client_return_items ri JOIN client_returns r ON r.id = ri.return_id
             WHERE r.order_id = ? AND r.deleted_at IS NULL AND r.status NOT IN ('rejected', 'cancelled')
               AND LOWER(COALESCE(ri.condition_status, '')) <> 'rejected'
             GROUP BY ri.product_id`,
            [order.id]
        );
        const returnedByProduct = new Map(returned.map((row) => [row.product_id, Number(row.quantity || 0)]));
        const items = lines
            .map((line) => ({ product_id: line.product_id, quantity: Number(line.quantity || 0) - (returnedByProduct.get(line.product_id) || 0) }))
            .filter((item) => item.quantity > 0)
            .map((item) => ({ ...item, condition_status: 'loss', reason_code: 'other', item_condition: 'damaged' }));
        // Nothing left to give back. Either an earlier attempt made the return and stopped before
        // closing the order (only the closing is left), or the customer already returned everything:
        // then nothing was lost and there is nothing to write off.
        if (items.length === 0) {
            const [earlier] = await this.db.query(
                "SELECT id FROM client_returns WHERE order_id = ? AND deleted_at IS NULL AND status = 'approved' AND channel = ? LIMIT 1",
                [order.id, LOST_SHIPMENT_CHANNEL]
            );
            if (earlier.length === 0) {
                throw businessError(409, {
                    error: 'nothing_to_write_off',
                    message: 'Todo lo de este pedido ya figura devuelto por el cliente: no queda mercadería para dar de baja.',
                });
            }
        }
        let created = { id: null };
        let approved = { credit_note_id: null, credit_note_number: null, total_amount: 0 };
        if (items.length > 0) {
            // The checks above are repeated under lock by the return itself (order status, quantities).
            created = await this.returns.createReturn({
                order_id: order.id,
                reason: 'Envío extraviado por el transportista',
                channel: LOST_SHIPMENT_CHANNEL,
                refund_shipping: true,
                items,
            }, { userId, ipAddress });
            try {
                approved = await this.returns.approveReturn(created.id, userId, ipAddress);
            } catch (error) {
                // Nothing was moved yet: leave no half-made return behind.
                await this.returns.closeReturn(created.id, 'cancelled', 'No se pudo dar de baja el envío extraviado', userId, ipAddress).catch(() => {});
                throw error;
            }
        }

        await connection.query("UPDATE orders SET status = 'returned' WHERE id = ? AND status = 'dispatched'", [order.id]);
            await connection.query(
                `INSERT INTO shipment_events (id, shipment_id, status, occurred_at, description, source, user_id)
                 VALUES (UUID(), ?, 'lost', NOW(), ?, 'system', ?)`,
                [shipmentId, approved.credit_note_number
                    ? `Dado de baja como pérdida. Nota de crédito ${approved.credit_note_number} al cliente.`
                    : 'Dado de baja como pérdida.', userId]
            );
            await this.audit.log({
                user_id: userId,
                action: 'RESOLVE_LOST_SHIPMENT',
                entity_type: 'shipment',
                entity_id: shipmentId,
                new_values: { order_id: order.id, return_id: created.id, credit_note_id: approved.credit_note_id, total_amount: approved.total_amount },
                ip_address: ipAddress,
            }, connection);
        return {
            shipment_id: shipmentId,
            order_id: order.id,
            return_id: created.id,
            credit_note_id: approved.credit_note_id,
            credit_note_number: approved.credit_note_number,
            total_amount: approved.total_amount,
        };
    }
}

export { LostShipmentUseCase };
export default new LostShipmentUseCase();
