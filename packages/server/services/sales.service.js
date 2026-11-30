import crypto from 'crypto';
import BaseService from './base.service.js';
import pool from '../config/db.js';
import auditService from './audit.service.js';
import { nextDocumentSequence } from '../utils/documentSequence.js';
import { businessYear } from '../utils/businessDate.js';
import financeService from './finance.service.js';
import accountingService from './accounting.service.js';
import invoiceAuthorizationUseCase from '../domains/sales/InvoiceAuthorizationUseCase.js';
import createOrderUseCase, { isOfflineReplay } from '../domains/sales/CreateOrderUseCase.js';
import stockLedger from '../domains/inventory/StockLedger.js';
import inventoryValuation, { isValuedLocation } from '../domains/inventory/InventoryValuation.js';
import { grossLineAmounts, lineAmounts } from '../utils/vatMath.js';
import { businessError } from '../utils/businessError.js';
import { isDrawerCash } from '../utils/paymentAccounts.js';
import { lockDrawerShiftFirst } from './cashShift.service.js';
import { CLIENT_TAX_CONDITIONS } from '@wsm/common';
import shipmentService from '../domains/shipping/ShipmentService.js';

// ADR-022: days an invoice ARCA never authorized can still be reissued (ARCA's window for goods).
export const REISSUE_MAX_DAYS = 5;
// Reissues followed back to the original sale; a longer chain counts as expired (fails closed).
export const REISSUE_CHAIN_LIMIT = 50;
// Attempts of a reissue that collides with another write on the same rows (AUD-010).
export const REISSUE_ATTEMPTS = 3;

/**
 * A write that lost a race and was rolled back, safe to run again from the start: a deadlock,
 * a lock wait timeout, or two reversals of the same journal entry (uq_journal_entry_single_reversal).
 */
export function isTransientWriteConflict(error) {
    if (error?.code === 'ER_LOCK_DEADLOCK' || error?.code === 'ER_LOCK_WAIT_TIMEOUT') return true;
    return error?.code === 'ER_DUP_ENTRY' && String(error?.message || '').includes('uq_journal_entry_single_reversal');
}
/**
 * ADR-024 / AUD-011: why an invoice without a CAE is annulled, said truthfully in the internal
 * credit note: ARCA did not authorize it (with the reason recorded), it is a ticket (never
 * informed to ARCA), or it was annulled before it was ever sent to ARCA.
 */
export function annulmentCause(invoice, label) {
    if (invoice.arca_last_error) {
        return {
            referenceType: 'arca_error_annulment',
            text: `anula la factura ${label}, que ARCA no autorizó (error de ARCA en la factura). Motivo registrado: ${String(invoice.arca_last_error).slice(0, 300)}.`,
            ledger: `la factura ${label} no autorizada por ARCA`,
        };
    }
    if (String(invoice.invoice_type || '').toUpperCase() === 'TK') {
        return {
            referenceType: 'ticket_annulment',
            text: `anula el ticket ${label} (comprobante no fiscal, no se informa a ARCA).`,
            ledger: `el ticket ${label}`,
        };
    }
    return {
        referenceType: 'unauthorized_annulment',
        text: `anula la factura ${label}, que no llegó a autorizarse en ARCA (se anuló antes de enviarla).`,
        ledger: `la factura ${label} sin autorizar en ARCA`,
    };
}
import dispatchOrderUseCase from '../domains/sales/DispatchOrderUseCase.js';
import deliverOrderUseCase from '../domains/sales/DeliverOrderUseCase.js';

class SalesService extends BaseService {
    constructor() {
        super('orders');
        dispatchOrderUseCase.normalizeOrderStatus = this._normalizeOrderStatus.bind(this);
        dispatchOrderUseCase.assertOrderTransition = this._assertOrderTransition.bind(this);
        deliverOrderUseCase.assertOrderTransition = this._assertOrderTransition.bind(this);
    }

    _sanitizeOrdersSortColumn(columnName) {
        const allowed = new Set([
            'created_at',
            'updated_at',
            'status',
            'total_amount',
            'customer_name'
        ]);
        const normalized = String(columnName || 'created_at').trim().toLowerCase();
        if (!allowed.has(normalized)) return 'created_at';
        return normalized;
    }

    _buildOrderTransitionError(currentStatus, nextStatus) {
        const err = new Error(`Transicion de estado invalida: ${currentStatus} -> ${nextStatus}`);
        err.statusCode = 409;
        err.status = 'fail';
        err.errorCode = 'INVALID_ORDER_TRANSITION';
        return err;
    }

    _normalizeOrderStatus(status) {
        const raw = String(status || '').trim().toLowerCase();
        const alias = {
            confirmed: 'picking',
            paid: 'packed'
        };
        return alias[raw] || raw;
    }

    _buildStockInvariantError(productId, where) {
        const err = new Error(
            `El stock del producto ${productId} (${where}) no coincide con sus reservas; ` +
            'revisá el inventario (conteo) antes de continuar.'
        );
        err.statusCode = 409;
        err.status = 'fail';
        err.errorCode = 'STOCK_INVARIANT_VIOLATION';
        return err;
    }

    _canTransitionOrder(currentStatus, nextStatus) {
        if (currentStatus === nextStatus) return true;

        const transitions = {
            pending: ['picking', 'cancelled'],
            picking: ['packed', 'cancelled'],
            packed: ['dispatched', 'delivered', 'cancelled'],
            dispatched: ['delivered', 'cancelled'],
            delivered: ['completed', 'returned'],
            completed: ['returned'],
            cancelled: [],
            returned: []
        };

        const allowed = transitions[currentStatus] || [];
        return allowed.includes(nextStatus);
    }

    _assertOrderTransition(currentStatus, nextStatus) {
        const current = this._normalizeOrderStatus(currentStatus);
        const next = this._normalizeOrderStatus(nextStatus);
        if (!this._canTransitionOrder(current, next)) {
            throw this._buildOrderTransitionError(current, next);
        }
        return next;
    }

    _buildStockError(productId, productName, requestedQty, availableQty) {
        const name = productName || productId;
        const err = new Error(`Stock insuficiente para ${name}. Disponible: ${availableQty}, solicitado: ${requestedQty}`);
        err.statusCode = 409;
        err.status = 'fail';
        err.errorCode = 'INSUFFICIENT_STOCK';
        return err;
    }

    async _decreaseInventoryForOrder(connection, payload) {
        return createOrderUseCase._decreaseInventoryForOrder(connection, payload);
    }

    async _restoreInventoryForCancelledOrder(connection, orderId, originalStatus = 'pending', allocationTracked = false) {
        const statusStr = String(originalStatus || '').trim().toLowerCase();
        
        // If order was already packed or dispatched, it had physical stock deductions, so we restore physically
        if (['packed', 'dispatched', 'completed', 'delivered'].includes(statusStr)) {
            const [deductionMovements] = await connection.query(
                `SELECT product_id, from_location, quantity, unit_cost, journal_entry_id
                 FROM inventory_movements
                 WHERE reference_type = 'order'
                   AND reference_id = ?
                   AND type = 'sale'
                 FOR UPDATE`,
                [orderId]
            );
            const moved = deductionMovements.filter((m) => Number(m.quantity || 0) > 0);

            if (moved.length > 0) {
                // ADR-027: the stock of the products (L3), then their cost (L4). The goods come back
                // at today's cost; the cost of goods sold is reversed at the cost they left at.
                const productIds = moved.map((m) => m.product_id);
                await inventoryValuation.lockStock(connection, productIds);
                const costs = await inventoryValuation.lockCosts(connection, productIds);
                const reentries = [];
                for (const m of moved) {
                    const quantity = Number(m.quantity);
                    const location = m.from_location || 'General';
                    const unitCost = isValuedLocation(location) ? (costs.get(m.product_id)?.cost || 0) : 0;
                    await connection.query(
                        `INSERT INTO inventory (id, product_id, location, quantity)
                         VALUES (?, ?, ?, ?)
                         ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)`,
                        [crypto.randomUUID(), m.product_id, location, quantity]
                    );

                    const movementId = crypto.randomUUID();
                    await connection.query(
                        `INSERT INTO inventory_movements (
                            id, type, product_id, to_location, quantity, unit_cost, reason, reference_type, reference_id
                        ) VALUES (?, 'restock', ?, ?, ?, ?, ?, 'order', ?)`,
                        [movementId, m.product_id, location, quantity, unitCost, 'Order cancellation restock', orderId]
                    );
                    // Goods that left without their cost posted (the product had no cost then, or an
                    // order packed before ADR-027) were never valued out: they come back against the
                    // opening adjustment (exitCost 0), so the ledger still follows the stock.
                    reentries.push({
                        quantity,
                        exitCost: m.journal_entry_id ? Number(m.unit_cost || 0) : 0,
                        unitCost,
                        movementIds: [movementId],
                    });
                }
                await inventoryValuation.postReentry(connection, {
                    referenceType: 'order',
                    referenceId: orderId,
                    description: `Reingreso de mercadería por anulación del pedido ${String(orderId).slice(0, 8)}`,
                    lines: reentries,
                });
            }
        } else {
            // Check if exact allocations exist for this order
            const [allocations] = await connection.query(
                `SELECT id, product_id, inventory_id, reserved_quantity
                 FROM order_item_allocations
                 WHERE order_id = ? AND status = 'reserved'
                 FOR UPDATE`,
                [orderId]
            );

            if (allocations.length > 0) {
                for (const alloc of allocations) {
                    const [release] = await connection.query(
                        'UPDATE inventory SET reserved_quantity = reserved_quantity - ? WHERE id = ? AND reserved_quantity >= ?',
                        [alloc.reserved_quantity, alloc.inventory_id, alloc.reserved_quantity]
                    );
                    if (Number(release?.affectedRows) !== 1) {
                        throw this._buildStockInvariantError(alloc.product_id, alloc.inventory_id);
                    }
                    await connection.query(
                        "UPDATE order_item_allocations SET status = 'cancelled' WHERE id = ?",
                        [alloc.id]
                    );
                }
            } else if (!allocationTracked) {
                // Legacy fallback (orders from before allocations existed): release by product
                // reservation. Never for an order tracked by allocations (AUD-007): one that
                // could reserve nothing (an online order without stock) would free the
                // reservations of other orders.
                const [orderItems] = await connection.query(
                    'SELECT product_id, quantity FROM order_items WHERE order_id = ? FOR UPDATE',
                    [orderId]
                );
                for (const item of orderItems) {
                    let remainingRelease = Number(item.quantity || 0);
                    const [reserveRows] = await connection.query(
                        `SELECT id, reserved_quantity 
                         FROM inventory 
                         WHERE product_id = ? AND reserved_quantity > 0 
                         ORDER BY reserved_quantity DESC 
                         FOR UPDATE`,
                        [item.product_id]
                    );

                    for (const r of reserveRows) {
                        if (remainingRelease <= 0) break;
                        const release = Math.min(Number(r.reserved_quantity || 0), remainingRelease);
                        await connection.query(
                            'UPDATE inventory SET reserved_quantity = reserved_quantity - ? WHERE id = ?',
                            [release, r.id]
                        );
                        remainingRelease -= release;
                    }
                    // A reservation that no longer exists is not released from another row.
                }
            }
        }
    }

    /**
     * ADR-027 (D8): the cost of the goods an order takes is posted when it is packed. An order
     * invoiced before that rule had its cost posted by the invoice: its movements are linked to
     * that entry instead of posting the cost twice.
     */
    async _postPackingCost(connection, orderId, exitLines) {
        const movementIds = exitLines.flatMap((line) => line.movementIds || []);
        if (movementIds.length === 0 && !exitLines.some((line) => Number(line.shortage || 0) > 0)) return null;
        const [legacy] = await connection.query(
            `SELECT je.id
             FROM journal_entries je
             JOIN invoices i ON i.id = je.reference_id AND je.reference_type = 'invoice' AND i.deleted_at IS NULL
             JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id AND jel.account_code = '5.1.01.01'
             WHERE i.order_id = ?
               AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of_entry_id = je.id)
             LIMIT 1`,
            [orderId]
        );
        if (legacy.length > 0) {
            await inventoryValuation.linkMovements(connection, movementIds, legacy[0].id);
            return null;
        }
        return inventoryValuation.postExit(connection, {
            referenceType: 'order',
            referenceId: orderId,
            description: `Costo de mercadería vendida - pedido ${String(orderId).slice(0, 8)} armado`,
            lines: exitLines,
        });
    }

    async createOrder(orderData, userId, actor = null) {
        return createOrderUseCase.execute(orderData, userId, actor);
    }

    /**
     * Applies a status reported by an external channel (Tiendanube) through the real
     * transitions, so every step has its stock effect. Never moves an order backwards.
     * cancelled -> releases or restocks; delivered/completed -> the goods left, so the
     * reservation is consumed as fully picked. Remote 'packed' is ignored: packing is local.
     */
    async applyExternalStatus(orderId, externalStatus, userId = null) {
        if (!['cancelled', 'dispatched', 'delivered', 'completed'].includes(externalStatus)) return null;
        const order = await this.findById(orderId);
        if (!order) return null;
        let current = this._normalizeOrderStatus(order.status);

        if (externalStatus === 'cancelled') {
            if (!['pending', 'picking', 'packed', 'dispatched'].includes(current)) return order;
            return this.transitionOrderStatus(orderId, 'cancelled', userId, { external: true });
        }

        const steps = [];
        if (current === 'pending') steps.push('picking');
        if (['pending', 'picking'].includes(current)) steps.push('packed');
        if (externalStatus === 'dispatched') {
            if (['pending', 'picking', 'packed'].includes(current)) steps.push('dispatched');
        } else {
            if (['pending', 'picking', 'packed', 'dispatched'].includes(current)) steps.push('delivered');
            if (externalStatus === 'completed' && current !== 'completed') steps.push('completed');
        }

        let updated = order;
        for (const step of steps) {
            updated = await this.transitionOrderStatus(orderId, step, userId, { assumeFullyPicked: step === 'packed', external: true });
            current = step;
        }
        return updated;
    }

    // external: the change was reported by a sales channel (Tiendanube), not typed at the shop.
    async transitionOrderStatus(orderId, requestedStatus, userId, { assumeFullyPicked = false, external = false } = {}) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            const [orders] = await connection.query(
                'SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
                [orderId]
            );
            if (orders.length === 0) {
                const err = new Error('Order not found');
                err.statusCode = 404;
                err.status = 'fail';
                err.errorCode = 'ORDER_NOT_FOUND';
                throw err;
            }

            const order = orders[0];
            const nextStatus = this._assertOrderTransition(order.status, requestedStatus);
            if (this._normalizeOrderStatus(order.status) === nextStatus) {
                await connection.commit();
                return order;
            }

            if (nextStatus === 'packed' && assumeFullyPicked) {
                // The goods already left through another channel: treat every reserved
                // unit as picked so packing deducts it instead of releasing it as shortage.
                await connection.query('UPDATE order_items SET picked_quantity = quantity WHERE order_id = ?', [orderId]);
                await connection.query(
                    "UPDATE order_item_allocations SET picked_quantity = reserved_quantity WHERE order_id = ? AND status = 'reserved'",
                    [orderId]
                );
            }

            if (nextStatus === 'dispatched' && !external && order.shipping_method === 'delivery') {
                // AUD-019: a delivery leaves with its carrier and destination (plan integral 2.3).
                throw businessError(409, {
                    error: 'dispatch_requires_shipment',
                    message: 'Este pedido va con envío: despachalo con el botón "Despachar" para indicar transportista y destino.',
                });
            }

            let cancellationCreditAmount = 0;
            if (nextStatus === 'cancelled') {
                // AUD-019: annulling gives the stock back. Goods a customer is returning, or that a
                // carrier lost, would come back twice or without existing.
                const [openReturns] = await connection.query(
                    "SELECT id FROM client_returns WHERE order_id = ? AND deleted_at IS NULL AND status NOT IN ('rejected', 'cancelled') LIMIT 1",
                    [orderId]
                );
                if (openReturns.length > 0) {
                    throw businessError(409, {
                        error: 'order_has_returns',
                        message: 'El pedido tiene una devolución cargada: no se puede anular. Rechazá o anulá la devolución primero.',
                    });
                }
                await shipmentService.assertOrderCancellable(connection, order);
                if (order.invoice_id) {
                    const err = new Error('El pedido ya está facturado. Debe anularse mediante una nota de crédito para conservar la trazabilidad fiscal.');
                    err.statusCode = 409;
                    err.status = 'fail';
                    err.errorCode = 'INVOICED_ORDER_REQUIRES_CREDIT_NOTE';
                    throw err;
                }
                const [paymentRows] = await connection.query(
                    `SELECT COALESCE(SUM(amount), 0) AS paid_amount
                     FROM transactions
                     WHERE reference_id = ? AND type = 'sale'`,
                    [orderId]
                );
                cancellationCreditAmount = this._roundMoney(paymentRows[0]?.paid_amount || 0);
                await this._restoreInventoryForCancelledOrder(connection, orderId, order.status, Boolean(Number(order.allocation_tracked || 0)));
            }

            // Automate WMS picking session management
            if (nextStatus === 'picking') {
                const [sessions] = await connection.query(
                    'SELECT id FROM picking_sessions WHERE order_id = ? AND status = "in_progress" LIMIT 1',
                    [orderId]
                );
                if (sessions.length === 0) {
                    const [countRows] = await connection.query(
                        'SELECT COALESCE(SUM(quantity), 0) AS total_items FROM order_items WHERE order_id = ?',
                        [orderId]
                    );
                    const totalItems = countRows[0]?.total_items || 0;
                    const sessionId = crypto.randomUUID();
                    await connection.query(
                        `INSERT INTO picking_sessions (id, order_id, picker_id, status, total_items_requested, total_items_picked, started_at)
                         VALUES (?, ?, ?, 'in_progress', ?, 0, CURRENT_TIMESTAMP)`,
                        [sessionId, orderId, userId || 'unknown_picker', totalItems]
                    );
                }
            } else if (nextStatus === 'packed') {
                const [countRows] = await connection.query(
                    'SELECT COALESCE(SUM(quantity), 0) AS total_items, COALESCE(SUM(picked_quantity), 0) AS total_picked FROM order_items WHERE order_id = ?',
                    [orderId]
                );
                const totalItems = Number(countRows[0]?.total_items || 0);
                const totalPicked = Number(countRows[0]?.total_picked || 0);
                const hasShortage = totalPicked < totalItems;

                await connection.query(
                    `UPDATE picking_sessions 
                     SET status = 'completed', completed_at = CURRENT_TIMESTAMP, total_items_picked = ?, completed_with_shortage = ?
                     WHERE order_id = ? AND status = 'in_progress'`,
                    [totalPicked, hasShortage, orderId]
                );

                // 1. Check if exact allocations exist for this order
                const [allocations] = await connection.query(
                    `SELECT oia.*
                     FROM order_item_allocations oia
                     WHERE oia.order_id = ? AND oia.status = 'reserved'
                     FOR UPDATE`,
                    [orderId]
                );

                // ADR-027 (D8): the goods leave now, and so does their cost. Every stock row of the
                // order's products is locked in one ordered statement (L3) before any update, then
                // their cost (L4): one order for every path, so packing never deadlocks a sale.
                const [orderLines] = await connection.query(
                    'SELECT product_id FROM order_items WHERE order_id = ?',
                    [orderId]
                );
                const packedProducts = [...allocations, ...orderLines].map((row) => row.product_id);
                await inventoryValuation.lockStock(connection, packedProducts);
                const costs = await inventoryValuation.lockCosts(connection, packedProducts);
                const costOf = (productId) => costs.get(productId)?.cost || 0;
                const exitLines = [];

                if (allocations.length > 0 || Number(order.allocation_tracked || 0)) {
                    for (const alloc of allocations) {
                        const reserved = Number(alloc.reserved_quantity || 0);
                        const picked = Math.min(reserved, Math.max(Number(alloc.picked_quantity || 0), 0));

                        // Release the reservation and deduct what was picked in one conditional
                        // update: never clamp, never leave quantity below other orders' reservations.
                        const [stockUpdate] = await connection.query(
                            `UPDATE inventory
                             SET reserved_quantity = reserved_quantity - ?, quantity = quantity - ?
                             WHERE id = ? AND reserved_quantity >= ? AND quantity - ? >= reserved_quantity - ?`,
                            [reserved, picked, alloc.inventory_id, reserved, picked, reserved]
                        );
                        if (Number(stockUpdate?.affectedRows) !== 1) {
                            throw this._buildStockInvariantError(alloc.product_id, alloc.location_code);
                        }

                        if (picked > 0) {
                            const movementId = crypto.randomUUID();
                            await connection.query(
                                `INSERT INTO inventory_movements (
                                    id, type, product_id, from_location, quantity, unit_cost, reason, reference_type, reference_id
                                ) VALUES (?, 'sale', ?, ?, ?, ?, 'Order stock deduction (allocated)', 'order', ?)`,
                                [movementId, alloc.product_id, alloc.location_code || 'General', picked, costOf(alloc.product_id), orderId]
                            );
                            exitLines.push({ quantity: picked, unitCost: costOf(alloc.product_id), movementIds: [movementId] });
                        }

                        await connection.query(
                            "UPDATE order_item_allocations SET status = 'picked', picked_quantity = ?, shortage_quantity = ? WHERE id = ?",
                            [picked, Math.max(0, reserved - picked), alloc.id]
                        );
                    }

                    // AUD-007: units picked beyond what was reserved (an online order that came
                    // without stock and was completed when goods arrived) also leave stock, from
                    // what is free, never below zero. Goods that already left through another
                    // channel (assumeFullyPicked) are recorded even if the system lacked them.
                    const [extras] = await connection.query(
                        `SELECT oi.id, oi.product_id, oi.picked_quantity,
                                COALESCE((SELECT SUM(a.picked_quantity) FROM order_item_allocations a
                                          WHERE a.order_item_id = oi.id AND a.status = 'picked'), 0) AS allocated_picked
                         FROM order_items oi WHERE oi.order_id = ?`,
                        [orderId]
                    );
                    for (const item of extras) {
                        const extra = Number(item.picked_quantity || 0) - Number(item.allocated_picked || 0);
                        if (extra <= 0) continue;
                        const lockedRows = await stockLedger.lockSellableRows(connection, [item.product_id], { channel: 'order' });
                        const { consumed, shortage, movementIds } = await stockLedger.consumeAvailable(connection, lockedRows.get(item.product_id) || [], {
                            productId: item.product_id,
                            productName: item.product_id,
                            quantity: extra,
                            orderId,
                            userId,
                            reason: 'Order stock deduction (beyond reservation)',
                            unitCost: costOf(item.product_id),
                            allowShortage: Boolean(assumeFullyPicked)
                        });
                        // Goods that left through another channel without stock in the system: their
                        // cost goes against inventory differences (they were never in the ledger).
                        exitLines.push({ quantity: consumed, shortage, unitCost: costOf(item.product_id), movementIds });
                    }
                } else {
                    // Legacy fallback: release reservations & deduct physical stock
                    const [orderItems] = await connection.query(
                        'SELECT product_id, quantity, picked_quantity FROM order_items WHERE order_id = ?',
                        [orderId]
                    );

                    for (const item of orderItems) {
                        const reqQty = Number(item.quantity || 0);
                        const pickQty = Number(item.picked_quantity || 0);
                        
                        if (reqQty <= 0) continue;

                        let remainingRelease = reqQty;
                        const [reserveRows] = await connection.query(
                            `SELECT id, location, reserved_quantity 
                             FROM inventory 
                             WHERE product_id = ? AND reserved_quantity > 0 
                             ORDER BY reserved_quantity DESC 
                             FOR UPDATE`,
                            [item.product_id]
                        );

                        for (const r of reserveRows) {
                            if (remainingRelease <= 0) break;
                            const release = Math.min(Number(r.reserved_quantity || 0), remainingRelease);
                            await connection.query(
                                'UPDATE inventory SET reserved_quantity = reserved_quantity - ? WHERE id = ?',
                                [release, r.id]
                            );
                            remainingRelease -= release;
                        }
                        // A reservation that no longer exists is not "released" from some other
                        // row: that would free stock reserved by other orders.

                        // Deduct what was picked from unreserved stock, never below zero.
                        if (pickQty > 0) {
                            const lockedRows = await stockLedger.lockSellableRows(connection, [item.product_id]);
                            const { consumed, movementIds } = await stockLedger.consumeAvailable(connection, lockedRows.get(item.product_id) || [], {
                                productId: item.product_id,
                                productName: item.product_id,
                                quantity: pickQty,
                                orderId,
                                userId,
                                reason: 'Order stock deduction',
                                unitCost: costOf(item.product_id)
                            });
                            exitLines.push({ quantity: consumed, unitCost: costOf(item.product_id), movementIds });
                        }
                    }
                }
                await this._postPackingCost(connection, orderId, exitLines);
            }

            if (nextStatus === 'cancelled') {
                await connection.query(
                    `UPDATE orders
                     SET status = 'cancelled', payment_status = ?
                     WHERE id = ? AND deleted_at IS NULL`,
                    [cancellationCreditAmount > 0 ? 'credit_balance' : 'voided', orderId]
                );
            } else {
                await connection.query(
                    'UPDATE orders SET status = ? WHERE id = ? AND deleted_at IS NULL',
                    [nextStatus, orderId]
                );
            }
            // AUD-019: the shipment follows the order on every path, not only dispatch and deliver.
            await shipmentService.syncWithOrderStatus(connection, { order, nextStatus, userId, source: external ? 'channel' : 'system' });
            const [updated] = await connection.query(
                'SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL',
                [orderId]
            );

            await auditService.log({
                user_id: userId,
                action: 'UPDATE_ORDER_STATUS',
                entity_type: 'order',
                entity_id: orderId,
                old_values: { status: order.status },
                new_values: { status: nextStatus }
            }, connection);
            await connection.commit();
            return nextStatus === 'cancelled'
                ? {
                    ...updated[0],
                    cancellation_credit_amount: cancellationCreditAmount,
                    cancellation_financial_status: cancellationCreditAmount > 0 ? 'client_credit' : 'debt_voided'
                }
                : updated[0];
        } catch (err) {
            await connection.rollback();
            if (err?.code === 'ER_LOCK_DEADLOCK' || err?.code === 'ER_LOCK_WAIT_TIMEOUT') {
                throw businessError(409, { error: 'busy', message: 'Otra operación estaba usando estos productos. Reintentá en unos segundos.' });
            }
            throw err;
        } finally {
            connection.release();
        }
    }

    async getOrders(filters = {}, options = {}) {
        let filteredQuery = `
            SELECT o.*, c.name AS client_name, c.tax_id AS client_tax_id, c.tax_condition_id AS client_tax_condition_id
            FROM orders o
            LEFT JOIN clients c ON o.client_id = c.id
            WHERE (o.deleted_at IS NULL)
        `;
        const filterParams = [];

        if (filters.client_id) {
            filteredQuery += ' AND o.client_id = ?';
            filterParams.push(filters.client_id);
        }
        if (filters.status) {
            filteredQuery += ' AND o.status = ?';
            filterParams.push(filters.status);
        }

        let total = null;
        if (options.includeTotal) {
            const countQuery = `SELECT COUNT(*) AS total FROM (${filteredQuery}) AS filtered_orders`;
            const [countRows] = await pool.query(countQuery, filterParams);
            total = Number(countRows[0]?.total || 0);
        }

        const orderBy = this._sanitizeOrdersSortColumn(options.orderBy);
        const orderDir = options.order === 'ASC' ? 'ASC' : 'DESC';
        let query = `${filteredQuery} ORDER BY o.${orderBy} ${orderDir}`;
        const queryParams = [...filterParams];

        if (options.limit != null) {
            query += ' LIMIT ?';
            queryParams.push(Number(options.limit));
            if (options.offset != null) {
                query += ' OFFSET ?';
                queryParams.push(Number(options.offset));
            }
        }

        const [orders] = await pool.query(query, queryParams);
        if (orders.length === 0) {
            if (options.includeTotal) {
                return { rows: [], total: total ?? 0 };
            }
            return [];
        }

        const orderIds = orders.map((o) => o.id);
        const [items] = await pool.query(`
            SELECT oi.*, p.name AS product_name, p.sku, p.location, p.barcode, COALESCE(oi.vat_rate, p.vat_rate) AS vat_rate
            FROM order_items oi
            LEFT JOIN products p ON oi.product_id = p.id
            WHERE oi.order_id IN (?)
        `, [orderIds]);
        const [paymentRows] = await pool.query(`
            SELECT id, order_id, payment_method AS method, amount
            FROM order_payments
            WHERE order_id IN (?)
            ORDER BY created_at ASC
        `, [orderIds]);
        // Shipping, discounts and surcharges of the order (ADR-016), VAT included.
        const [adjustmentRows] = await pool.query(
            'SELECT order_id, kind, description, amount, vat_rate, billable FROM order_adjustments WHERE order_id IN (?) ORDER BY created_at, id',
            [orderIds]
        );

        const rows = orders.map((o) => ({
            ...o,
            items: items.filter((i) => i.order_id === o.id),
            adjustments: adjustmentRows.filter((row) => row.order_id === o.id).map((row) => ({
                kind: row.kind,
                description: row.description,
                amount: Number(row.amount || 0),
                vat_rate: Number(row.vat_rate || 0),
                // ADR-017: a shipping absorbed by the business is shown but not billed.
                billable: row.billable === undefined ? true : Boolean(Number(row.billable))
            })),
            payments: paymentRows.filter((payment) => payment.order_id === o.id).map((payment) => ({
                id: payment.id,
                method: payment.method,
                amount: Number(payment.amount || 0)
            }))
        }));

        if (options.includeTotal) {
            return { rows, total: total ?? rows.length };
        }

        return rows;
    }

    async dispatchOrder(orderId, data, userId) {
        return dispatchOrderUseCase.execute(orderId, data, userId);
    }

    async deliverOrder(orderId, data, userId) {
        return deliverOrderUseCase.execute(orderId, data, userId);
    }

    async pickOrderItem(itemId, pickedQuantity, userId) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();
            const [items] = await connection.query('SELECT * FROM order_items WHERE id = ? FOR UPDATE', [itemId]);
            if (items.length === 0) throw businessError(404, { error: 'order_item_not_found', message: 'Línea de pedido no encontrada.' });

            const item = items[0];
            const safeQty = Math.max(0, Math.min(Number(pickedQuantity || 0), Number(item.quantity)));
            await connection.query('UPDATE order_items SET picked_quantity = ? WHERE id = ?', [safeQty, itemId]);

            const [allocs] = await connection.query(
                'SELECT * FROM order_item_allocations WHERE order_item_id = ? FOR UPDATE',
                [itemId]
            );
            let firstAllocId = null;
            if (allocs.length > 0) {
                firstAllocId = allocs[0].id;
                let remainingPick = safeQty;
                for (const alloc of allocs) {
                    const thisPick = Math.min(Number(alloc.reserved_quantity || 0), remainingPick);
                    const thisShortage = Math.max(0, Number(alloc.reserved_quantity || 0) - thisPick);
                    await connection.query(
                        'UPDATE order_item_allocations SET picked_quantity = ?, shortage_quantity = ? WHERE id = ?',
                        [thisPick, thisShortage, alloc.id]
                    );
                    remainingPick -= thisPick;
                }
            }

            const [sessions] = await connection.query(
                'SELECT id FROM picking_sessions WHERE order_id = ? AND status = "in_progress" LIMIT 1 FOR UPDATE',
                [item.order_id]
            );
            if (sessions.length > 0) {
                await connection.query(
                    `INSERT INTO picking_session_events (id, session_id, product_id, order_item_id, allocation_id, picker_id, action_type, location_code, quantity)
                     VALUES (?, ?, ?, ?, ?, ?, 'quantity_confirmed', ?, ?)`,
                    [crypto.randomUUID(), sessions[0].id, item.product_id, itemId, firstAllocId, userId || null, item.location || 'General', safeQty]
                );
            }

            await auditService.log({
                user_id: userId,
                action: 'PICK_ORDER_ITEM',
                entity_type: 'order_item',
                entity_id: itemId,
                old_values: { picked_quantity: Number(item.picked_quantity || 0) },
                new_values: { picked_quantity: safeQty }
            }, connection);

            const [updatedRows] = await connection.query('SELECT * FROM order_items WHERE id = ?', [itemId]);
            await connection.commit();
            return updatedRows[0];
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    async recordPickingEvent(orderId, eventData, userId) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();
            const [sessions] = await connection.query(
                'SELECT id FROM picking_sessions WHERE order_id = ? AND status = "in_progress" LIMIT 1 FOR UPDATE',
                [orderId]
            );
            let sessionId;
            if (sessions.length === 0) {
                sessionId = crypto.randomUUID();
                const [countRows] = await connection.query(
                    'SELECT COALESCE(SUM(quantity), 0) AS total_items FROM order_items WHERE order_id = ?',
                    [orderId]
                );
                const totalItems = countRows[0]?.total_items || 0;
                await connection.query(
                    `INSERT INTO picking_sessions (id, order_id, picker_id, status, total_items_requested, total_items_picked, started_at)
                     VALUES (?, ?, ?, 'in_progress', ?, 0, CURRENT_TIMESTAMP)`,
                    [sessionId, orderId, userId || 'unknown_picker', totalItems]
                );
            } else {
                sessionId = sessions[0].id;
            }

            const eventId = crypto.randomUUID();
            await connection.query(
                `INSERT INTO picking_session_events (id, session_id, product_id, action_type, location_code, barcode_scanned, quantity)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [
                    eventId,
                    sessionId,
                    eventData.product_id,
                    eventData.action_type,
                    eventData.location_code || null,
                    eventData.barcode_scanned || null,
                    eventData.quantity || 0
                ]
            );
            await connection.commit();
            return { success: true, event_id: eventId, session_id: sessionId };
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    async getOrderSummary(orderId) {
        const [orders] = await pool.query('SELECT * FROM orders WHERE id = ?', [orderId]);
        if (orders.length === 0) throw businessError(404, { error: 'order_not_found', message: 'Pedido no encontrado.' });

        const [items] = await pool.query(`
            SELECT oi.*, p.name AS product_name, p.sku, p.location, p.barcode, COALESCE(oi.vat_rate, p.vat_rate) AS vat_rate
            FROM order_items oi
            LEFT JOIN products p ON p.id = oi.product_id
            WHERE oi.order_id = ?
        `, [orderId]);
        const [payments] = await pool.query(
            'SELECT id, payment_method AS method, amount FROM order_payments WHERE order_id = ? ORDER BY created_at ASC',
            [orderId]
        );
        const totalItems = items.reduce((sum, i) => sum + Number(i.quantity || 0), 0);
        const totalPicked = items.reduce((sum, i) => sum + Number(i.picked_quantity || 0), 0);

        const [sessions] = await pool.query(
            `SELECT ps.*, u.name AS picker_name 
             FROM picking_sessions ps 
             LEFT JOIN users u ON ps.picker_id = u.id 
             WHERE ps.order_id = ? 
             ORDER BY ps.started_at DESC LIMIT 1`,
            [orderId]
        );

        const [allocations] = await pool.query(
            `SELECT oia.*, inv.location AS inventory_location
             FROM order_item_allocations oia
             LEFT JOIN inventory inv ON inv.id = oia.inventory_id
             WHERE oia.order_id = ?
             ORDER BY oia.location_code ASC`,
            [orderId]
        );

        return {
            order: { ...orders[0], payments: payments.map((payment) => ({ ...payment, amount: Number(payment.amount || 0) })) },
            items,
            allocations,
            summary: {
                total_items: totalItems,
                total_picked: totalPicked,
                completion_percent: totalItems > 0 ? Math.round((totalPicked / totalItems) * 100) : 0
            },
            picking_session: sessions[0] || null
        };
    }

    async _nextInvoiceNumber(connection, invoiceType = 'B', pointOfSale = 1) {
        const [rows] = await connection.query(
            `SELECT MAX(invoice_number) AS max_number
             FROM invoices
             WHERE invoice_type = ? AND point_of_sale = ?`,
            [invoiceType, pointOfSale]
        );
        const maxExisting = Number(rows[0]?.max_number || 0);
        const scope = `invoice:${String(invoiceType).toUpperCase()}:${Number(pointOfSale)}`;
        return nextDocumentSequence(connection, scope, maxExisting);
    }

    /**
     * The customer as printed on the invoice. ADR-021: the VAT condition comes from the
     * customer record; `tax_condition_known` is false when it was never loaded, and then the
     * invoice keeps the previous default (Consumidor Final).
     */
    async _resolveClientSnapshot(connection, clientId, fallbackName = 'Consumidor Final') {
        if (clientId) {
            const [clients] = await connection.query(
                'SELECT id, name, tax_id, address, tax_condition_id FROM clients WHERE id = ? LIMIT 1',
                [clientId]
            );
            if (clients.length > 0) {
                // The names come from the shared list, not from `tax_conditions`: its ids may
                // differ in a database seeded before (AUD-009).
                const conditionName = CLIENT_TAX_CONDITIONS.find((condition) => condition.id === clients[0].tax_condition_id)?.name;
                return {
                    client_id: clients[0].id,
                    client_name: clients[0].name,
                    client_tax_id: clients[0].tax_id || null,
                    client_address: clients[0].address || null,
                    client_tax_condition: conditionName || 'Consumidor Final',
                    tax_condition_known: Boolean(conditionName)
                };
            }
        }

        return {
            client_id: null,
            client_name: fallbackName || 'Consumidor Final',
            client_tax_id: null,
            client_address: null,
            client_tax_condition: 'Consumidor Final',
            tax_condition_known: false
        };
    }

    /**
     * The letter ARCA will accept (RG 5616), decided before numbering. A Factura A always needs
     * the customer's CUIT (ARCA refuses it otherwise, and an invoice that can never be
     * authorized cannot be undone). With the condition loaded, A goes only to a Responsable
     * Inscripto and B to everyone else, a Monotributista included (Argentine rule, user
     * 2026-10-13). Without it only the CUIT is checked
     * (customers created before ADR-021).
     *
     * `correct`: an offline sale being replayed already happened and its number is still
     * provisional, so the letter is fixed instead of refused (AUD-009).
     */
    _resolveInvoiceLetter(invoiceType, client, { correct = false } = {}) {
        const letter = String(invoiceType || 'B').toUpperCase();
        if (letter !== 'A' && letter !== 'B') return letter;
        const hasCuit = String(client?.client_tax_id || '').replace(/\D/g, '').length === 11;
        const known = Boolean(client?.tax_condition_known);
        const condition = String(client?.client_tax_condition || '').toLowerCase();
        const takesA = known && condition.includes('inscripto');
        if (correct) {
            if (letter === 'A' && (!hasCuit || (known && !takesA))) return 'B';
            if (letter === 'B' && takesA && hasCuit) return 'A';
            return letter;
        }
        if (letter === 'A' && !hasCuit) {
            throw businessError(422, {
                error: 'invoice_cuit_required',
                message: 'Una factura A necesita un cliente con CUIT (11 dígitos). Elegí el cliente o emití una factura B.'
            });
        }
        this._assertInvoiceTypeForClient(letter, client);
        return letter;
    }

    _assertInvoiceTypeForClient(invoiceType, client) {
        if (!client?.tax_condition_known) return;
        const letter = String(invoiceType || '').toUpperCase();
        if (letter !== 'A' && letter !== 'B') return;
        const condition = String(client.client_tax_condition || '').toLowerCase();
        const takesA = condition.includes('inscripto');
        if (letter === 'A' && !takesA) {
            throw businessError(422, {
                error: 'invoice_type_mismatch',
                message: `Una factura A solo se emite a un Responsable Inscripto. El cliente es ${client.client_tax_condition}: emití una factura B.`
            });
        }
        if (letter === 'B' && takesA) {
            throw businessError(422, {
                error: 'invoice_type_mismatch',
                message: `El cliente es ${client.client_tax_condition}: corresponde una factura A.`
            });
        }
    }

    _buildValidationError(message, errorCode = 'VALIDATION_ERROR') {
        const err = new Error(message);
        err.statusCode = 400;
        err.status = 'fail';
        err.errorCode = errorCode;
        return err;
    }

    _roundMoney(value) {
        const number = Number(value || 0);
        return Math.round((number + Number.EPSILON) * 100) / 100;
    }

    _resolvePaymentStatus(totalAmount, paidAmount) {
        const safeTotal = this._roundMoney(totalAmount);
        const safePaid = this._roundMoney(paidAmount);

        if (safePaid <= 0) return 'pending';
        if (safePaid + 0.01 < safeTotal) return 'partial';
        return 'paid';
    }

    _normalizePaymentLines(payments, fallbackMethod = 'cash') {
        if (!Array.isArray(payments) || payments.length === 0) {
            throw this._buildValidationError('Debe incluir al menos una linea de pago', 'MISSING_PAYMENTS');
        }

        return payments.map((payment, index) => {
            const amount = this._roundMoney(payment?.amount);
            if (!Number.isFinite(amount) || amount <= 0) {
                throw this._buildValidationError(
                    `Monto de pago invalido en posicion ${index + 1}`,
                    'INVALID_PAYMENT_AMOUNT'
                );
            }

            const method = String(payment?.method || fallbackMethod || 'cash').trim().toLowerCase();
            if (!method) {
                throw this._buildValidationError(
                    `Metodo de pago invalido en posicion ${index + 1}`,
                    'INVALID_PAYMENT_METHOD'
                );
            }

            return { method, amount, ...(payment?.check ? { check: payment.check } : {}) };
        });
    }

    _normalizePayments(payments, totalAmount, fallbackMethod = 'cash') {
        const safeTotal = this._roundMoney(totalAmount);
        const source = Array.isArray(payments) && payments.length > 0
            ? payments
            : (safeTotal > 0 ? [{ method: fallbackMethod, amount: safeTotal }] : []);

        const normalizedPayments = source.map((payment, index) => {
            const amount = this._roundMoney(payment?.amount);
            if (!Number.isFinite(amount) || amount <= 0) {
                throw this._buildValidationError(
                    `Monto de pago invalido en posicion ${index + 1}`,
                    'INVALID_PAYMENT_AMOUNT'
                );
            }

            const method = String(payment?.method || fallbackMethod || 'cash').trim().toLowerCase();
            if (!method) {
                throw this._buildValidationError(
                    `Metodo de pago invalido en posicion ${index + 1}`,
                    'INVALID_PAYMENT_METHOD'
                );
            }

            return { method, amount, ...(payment?.check ? { check: payment.check } : {}) };
        });

        const paidAmount = this._roundMoney(
            normalizedPayments.reduce((sum, payment) => sum + Number(payment.amount || 0), 0)
        );

        if (paidAmount > safeTotal + 0.01) {
            throw this._buildValidationError(
                `El total de pagos (${paidAmount}) supera el total de la factura (${safeTotal})`,
                'PAYMENTS_EXCEED_TOTAL'
            );
        }

        return {
            payments: normalizedPayments,
            paidAmount,
            paymentStatus: this._resolvePaymentStatus(safeTotal, paidAmount),
            primaryMethod: normalizedPayments[0]?.method || String(fallbackMethod || 'cash')
        };
    }

    async _transferOrderReceivablePayments(connection, { orderId, invoiceId, invoiceLabel, totalAmount }) {
        if (!orderId) return 0;
        const [paymentRows] = await connection.query(
            `SELECT COALESCE(SUM(amount), 0) AS paid_amount
             FROM transactions
             WHERE reference_id = ? AND type = 'sale'`,
            [orderId]
        );
        const paidAmount = this._roundMoney(paymentRows[0]?.paid_amount || 0);
        if (paidAmount <= 0) return 0;
        if (paidAmount > this._roundMoney(totalAmount) + 0.01) {
            throw this._buildValidationError(
                'Los cobros anticipados del pedido superan el total de la factura. Revise importes antes de facturar.',
                'ORDER_PAYMENTS_EXCEED_INVOICE'
            );
        }

        await connection.query(
            `UPDATE transactions
             SET reference_id = ?, description = REPLACE(description, 'venta pedido', 'factura')
             WHERE reference_id = ? AND type = 'sale'`,
            [invoiceId, orderId]
        );
        await connection.query(
            `UPDATE customer_check_allocations cca
             JOIN transactions t ON t.id = cca.transaction_id
             SET cca.invoice_id = ?
             WHERE t.reference_id = ? AND cca.invoice_id IS NULL`,
            [invoiceId, invoiceId]
        );
        await accountingService.createJournalEntry(connection, {
            date: new Date(),
            description: `Aplicación de anticipos a factura ${invoiceLabel}`,
            reference_type: 'invoice',
            reference_id: invoiceId,
            lines: [
                { account_code: '2.1.03.01', debit: paidAmount, credit: 0, notes: 'Cancelación de anticipos de clientes' },
                { account_code: '1.1.03.01', debit: 0, credit: paidAmount, notes: `Aplicación a factura ${invoiceLabel}` }
            ]
        });
        return paidAmount;
    }



    /**
     * ADR-017: the shipping of an order made here, charged to the customer or absorbed by the
     * business, until the order is invoiced. The order total follows (products + what is
     * billed). Orders from a channel keep what the channel charged; an order with payments
     * already recorded against its total is not changed under them.
     */
    async updateOrderShipping(orderId, payload, userId = null) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();
            const [orders] = await connection.query('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL FOR UPDATE', [orderId]);
            const order = orders[0];
            if (!order) throw businessError(404, { error: 'not_found', message: 'Pedido no encontrado.' });
            if (order.external_source) {
                throw businessError(409, { error: 'channel_order', message: 'El envío de un pedido de un canal es el que cobró el canal: no se modifica acá.' });
            }
            if (order.invoice_id) {
                throw businessError(409, { error: 'order_invoiced', message: 'El pedido ya está facturado: el envío no se puede cambiar.' });
            }
            if (this._normalizeOrderStatus(order.status) === 'cancelled') {
                throw businessError(409, { error: 'order_cancelled', message: 'El pedido está cancelado.' });
            }
            // Payments planned at the counter (order_payments) and collections against the order
            // on the current account (transactions of type sale) both count (AUD-006).
            const [payments] = await connection.query(
                `SELECT (SELECT COUNT(*) FROM order_payments WHERE order_id = ?)
                      + (SELECT COUNT(*) FROM transactions WHERE reference_id = ? AND type = 'sale') AS n`,
                [orderId, orderId]
            );
            const [returns] = await connection.query(
                "SELECT COUNT(*) AS n FROM client_returns WHERE order_id = ? AND status NOT IN ('rejected', 'cancelled')",
                [orderId]
            );
            if (Number(returns[0]?.n || 0) > 0) {
                throw businessError(409, { error: 'order_has_returns', message: 'El pedido tiene devoluciones: el envío no se puede cambiar.' });
            }
            if (Number(payments[0]?.n || 0) > 0) {
                throw businessError(409, { error: 'order_has_payments', message: 'El pedido ya tiene pagos registrados por su total: no se puede cambiar el envío.' });
            }

            const amount = this._roundMoney(payload.amount);
            const vatRate = payload.vat_rate ?? 21;
            const billable = payload.charge_customer !== false;
            const [previous] = await connection.query(
                "SELECT amount, vat_rate, billable FROM order_adjustments WHERE order_id = ? AND kind = 'shipping'",
                [orderId]
            );
            await connection.query("DELETE FROM order_adjustments WHERE order_id = ? AND kind = 'shipping'", [orderId]);
            if (amount > 0) {
                await connection.query(
                    `INSERT INTO order_adjustments (id, order_id, kind, description, amount, vat_rate, billable)
                     VALUES (?, ?, 'shipping', 'Envío', ?, ?, ?)`,
                    [crypto.randomUUID(), orderId, amount, vatRate, billable ? 1 : 0]
                );
            }

            const [items] = await connection.query(
                `SELECT oi.quantity, oi.unit_price, COALESCE(oi.vat_rate, p.vat_rate) AS vat_rate FROM order_items oi
                 LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ?`,
                [orderId]
            );
            const [billed] = await connection.query(
                'SELECT COALESCE(SUM(amount), 0) AS total FROM order_adjustments WHERE order_id = ? AND billable = 1',
                [orderId]
            );
            const itemsGross = items.reduce((sum, item) => sum + lineAmounts(item.quantity, item.unit_price, item.vat_rate).gross, 0);
            const total = this._roundMoney(itemsGross + Number(billed[0]?.total || 0));
            await connection.query('UPDATE orders SET total_amount = ? WHERE id = ?', [total, orderId]);

            await auditService.log({
                user_id: userId,
                action: 'UPDATE_ORDER_SHIPPING',
                entity_type: 'order',
                entity_id: orderId,
                old_values: { shipping: previous[0] || null, total_amount: Number(order.total_amount || 0) },
                new_values: { amount, vat_rate: vatRate, charge_customer: billable, total_amount: total },
            }, connection);
            await connection.commit();
            return { id: orderId, total_amount: total, shipping: { amount, vat_rate: vatRate, charge_customer: billable } };
        } catch (err) {
            await connection.rollback();
            throw err;
        } finally {
            connection.release();
        }
    }

    // The shift is locked before the order and the numbering (AUD-022) when the invoice will
    // collect cash: its own payments, or the ones planned with the order.
    async _lockShiftForInvoiceCash(connection, orderId, invoiceData) {
        const explicit = Array.isArray(invoiceData?.payments) ? invoiceData.payments : [];
        let cash = explicit.some((payment) => isDrawerCash(payment?.method));
        if (explicit.length === 0 && orderId) {
            const [planned] = await connection.query(
                "SELECT 1 FROM order_payments WHERE order_id = ? AND payment_method = 'cash' LIMIT 1",
                [orderId]
            );
            cash = planned.length > 0;
        }
        if (cash) await lockDrawerShiftFirst(connection, invoiceData?.cash_register_id || null);
    }

    // cashInShift: the caller already put the cash of these payments in a shift (POS, pickup).
    async createInvoice(orderId, invoiceData, userId, existingConnection = null, { checkReceiverCondition = true, cashInShift = false } = {}) {
        const connection = existingConnection || await pool.getConnection();
        const isExternalTx = Boolean(existingConnection);
        try {
            if (!isExternalTx) {
                await connection.beginTransaction();
                if (!cashInShift) await this._lockShiftForInvoiceCash(connection, orderId, invoiceData);
            }

            const [orders] = await connection.query('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
            if (orders.length === 0) throw businessError(404, { error: 'order_not_found', message: 'Pedido no encontrado.' });
            const order = orders[0];

            if (order.invoice_id) throw new Error('Order already invoiced');

            const [items] = await connection.query(`
                SELECT oi.*, p.name AS product_name, p.sku, COALESCE(oi.vat_rate, p.vat_rate) AS vat_rate
                FROM order_items oi
                LEFT JOIN products p ON oi.product_id = p.id
                WHERE oi.order_id = ?
            `, [orderId]);
            if (items.length === 0) throw new Error('Order has no items');

            let netAmount = 0;
            let vatAmount = 0;
            // Once picking started, a line with nothing picked was not delivered: it is not
            // invoiced (it used to be invoiced in full). An order never picked bills what it ordered.
            const anyPicked = items.some((item) => Number(item.picked_quantity || 0) > 0);
            const orderedGrossByRate = new Map();
            for (const item of items) {
                const rate = item.vat_rate != null ? Number(item.vat_rate) : 21.00;
                orderedGrossByRate.set(rate, (orderedGrossByRate.get(rate) || 0) + lineAmounts(item.quantity, item.unit_price, rate).gross);
            }
            const invoiceItems = items
                .map((item) => {
                    const qty = anyPicked ? Number(item.picked_quantity || 0) : Number(item.quantity);
                    const vatRate = item.vat_rate != null ? Number(item.vat_rate) : 21.00;
                    const unitPrice = Number(item.unit_price || 0);

                    // ADR-015: gross first, so the invoice charges exactly what the order showed.
                    const { net: lineNet, vat: lineVat, gross: lineTotal } = lineAmounts(qty, unitPrice, vatRate);

                    netAmount += lineNet;
                    vatAmount += lineVat;

                    return {
                        product_id: item.product_id,
                        product_name: item.product_name,
                        sku: item.sku,
                        quantity: qty,
                        unit_price: unitPrice,
                        vat_rate: vatRate,
                        vat_amount: lineVat,
                        total_line: lineTotal
                    };
                })
                .filter((item) => item.quantity > 0);

            if (invoiceItems.length === 0) throw new Error('No picked items found');

            // Shipping, discounts and surcharges of the order go on the invoice next to the
            // detail (ADR-016), so the invoice adds up to what the customer paid. On a partially
            // picked order a discount keeps its percentage (prorated by what was picked of its
            // VAT rate), and it never exceeds those products. Every change is audited.
            const [adjustments] = await connection.query(
                'SELECT kind, description, amount, vat_rate FROM order_adjustments WHERE order_id = ? AND billable = 1 ORDER BY created_at, id',
                [orderId]
            );
            const productGrossByRate = new Map();
            for (const item of invoiceItems) {
                productGrossByRate.set(item.vat_rate, (productGrossByRate.get(item.vat_rate) || 0) + item.total_line);
            }
            const itemsGross = this._roundMoney([...productGrossByRate.values()].reduce((sum, value) => sum + value, 0));
            const orderedGross = this._roundMoney([...orderedGrossByRate.values()].reduce((sum, value) => sum + value, 0));
            const external = order.external_source && order.external_source !== 'pos';
            if (external && adjustments.length === 0 && Math.abs(itemsGross - orderedGross) < 0.005) {
                // A channel order imported before ADR-016 has no adjustments: the gap between
                // what the customer paid and the products is invoiced so the invoice matches it.
                const gap = this._roundMoney(Number(order.total_amount || 0) - itemsGross);
                if (Math.abs(gap) >= 0.01) {
                    const mainRate = [...productGrossByRate.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 21;
                    adjustments.push(gap > 0
                        ? { kind: 'surcharge', description: 'Envío y otros cargos', amount: gap, vat_rate: 21 }
                        : { kind: 'discount', description: 'Descuento', amount: gap, vat_rate: mainRate });
                }
            }
            const adjustmentChanges = [];
            // Charges first: a discount on the shipping can use the shipping line as room.
            const pickedGrossByRate = new Map(productGrossByRate);
            adjustments.sort((a, b) => Number(b.amount) - Number(a.amount));
            for (const adjustment of adjustments) {
                const vatRate = Number(adjustment.vat_rate);
                const original = this._roundMoney(adjustment.amount);
                let gross = original;
                if (gross > 0) {
                    productGrossByRate.set(vatRate, (productGrossByRate.get(vatRate) || 0) + gross);
                } else if (gross < 0) {
                    const ordered = orderedGrossByRate.get(vatRate) || 0;
                    const picked = pickedGrossByRate.get(vatRate) || 0;
                    const available = this._roundMoney(productGrossByRate.get(vatRate) || 0);
                    // A shipping discount follows the shipping, billed whole on a partial delivery
                    // (ADR-017): only discounts on the products keep their share of what was picked.
                    if (adjustment.kind !== 'shipping_discount' && ordered > 0 && picked < ordered) {
                        gross = this._roundMoney(gross * picked / ordered);
                    }
                    gross = Math.max(gross, -available);
                    productGrossByRate.set(vatRate, available + gross);
                }
                if (gross !== original) adjustmentChanges.push({ description: adjustment.description, ordered: original, invoiced: gross });
                if (gross === 0) continue;
                const { net: lineNet, vat: lineVat } = grossLineAmounts(gross, vatRate);
                netAmount += lineNet;
                vatAmount += lineVat;
                invoiceItems.push({
                    product_id: null,
                    product_name: adjustment.description,
                    sku: null,
                    quantity: 1,
                    unit_price: Math.round((gross / (1 + vatRate / 100)) * 10000) / 10000,
                    vat_rate: vatRate,
                    vat_amount: lineVat,
                    total_line: gross,
                    adjustment_kind: adjustment.kind || (gross < 0 ? 'discount' : 'surcharge')
                });
            }

            netAmount = this._roundMoney(netAmount);
            vatAmount = this._roundMoney(vatAmount);
            const totalAmount = this._roundMoney(netAmount + vatAmount);

            // The letter is settled before numbering (ADR-021, AUD-009).
            const client = await this._resolveClientSnapshot(connection, order.client_id, order.customer_name);
            const invoiceType = this._resolveInvoiceLetter(invoiceData.invoice_type, client, { correct: !checkReceiverCondition });
            let pointOfSale = Number(invoiceData.point_of_sale);
            if (!pointOfSale || isNaN(pointOfSale)) {
                const [compRows] = await connection.query('SELECT billing_pos FROM company_settings LIMIT 1');
                pointOfSale = compRows[0]?.billing_pos ? Number(compRows[0].billing_pos) : 1;
            }
            const invoiceNumber = await this._nextInvoiceNumber(connection, invoiceType, pointOfSale);
            const invoiceId = crypto.randomUUID();

            const [plannedPaymentRows] = await connection.query(
                'SELECT payment_method AS method, amount, check_payload FROM order_payments WHERE order_id = ? ORDER BY created_at ASC',
                [orderId]
            );
            const plannedPayments = plannedPaymentRows
                .filter((payment) => payment.method !== 'credit_account')
                .map((payment) => ({
                    method: payment.method,
                    amount: Number(payment.amount || 0),
                    ...(payment.check_payload ? { check: typeof payment.check_payload === 'string' ? JSON.parse(payment.check_payload) : payment.check_payload } : {})
                }));
            // The part left on account is not a payment (it used to be posted as cash collected,
            // leaving the invoice paid and no debt for the customer).
            const paymentSource = Array.isArray(invoiceData.payments) && invoiceData.payments.length > 0
                ? invoiceData.payments.filter((payment) => payment?.method !== 'credit_account')
                : plannedPayments;
            const hasExplicitPayments = paymentSource.length > 0;
            const paymentData = hasExplicitPayments
                ? this._normalizePayments(
                    paymentSource,
                    totalAmount,
                    order.payment_method || 'cash'
                )
                : {
                    payments: [],
                    paidAmount: 0,
                    paymentStatus: 'pending',
                    primaryMethod: null
                };
            const paymentMethod = paymentData.primaryMethod || null;
            const invoiceLabel = `${invoiceType}-${String(pointOfSale).padStart(4, '0')}-${String(invoiceNumber).padStart(8, '0')}`;

            await connection.query(`
                INSERT INTO invoices (
                    id, order_id, client_id, client_name, client_tax_id, client_address, client_tax_condition,
                    invoice_type, point_of_sale, invoice_number,
                    net_amount, vat_amount, exempt_amount, total_amount, status, notes, created_by,
                    customer_name, subtotal, tax_amount, payment_method, payment_status
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'issued', ?, ?, ?, ?, ?, ?, ?)
            `, [
                invoiceId,
                order.id,
                client.client_id,
                client.client_name,
                client.client_tax_id,
                client.client_address,
                client.client_tax_condition,
                invoiceType,
                pointOfSale,
                invoiceNumber,
                netAmount,
                vatAmount,
                totalAmount,
                invoiceData.notes || null,
                userId || invoiceData.created_by || null,
                order.customer_name || client.client_name,
                netAmount,
                vatAmount,
                paymentMethod,
                paymentData.paymentStatus
            ]);

            for (const item of invoiceItems) {
                await connection.query(`
                    INSERT INTO invoice_items (
                        id, invoice_id, product_id, description, quantity, unit_price,
                        discount_percentage, vat_rate, vat_amount, total_line, product_name, sku, adjustment_kind
                    ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
                `, [
                    crypto.randomUUID(),
                    invoiceId,
                    item.product_id,
                    item.product_name || 'Producto',
                    item.quantity,
                    item.unit_price,
                    item.vat_rate,
                    item.vat_amount,
                    item.total_line,
                    item.product_name || 'Producto',
                    item.sku || null,
                    item.adjustment_kind || null
                ]);
            }

            await accountingService.postInvoiceAccountingEntries(connection, invoiceId);

            const anticipatedAmount = await this._transferOrderReceivablePayments(connection, {
                orderId,
                invoiceId,
                invoiceLabel,
                totalAmount
            });

            await financeService._registerInvoicePayments(connection, {
                invoiceId,
                clientId: client.client_id,
                invoiceLabel,
                payments: paymentData.payments,
                userId,
                // ADR-037: cash collected with the invoice enters the open shift, once.
                cashInShift,
                cashRegisterId: invoiceData.cash_register_id || null,
                orderId
            });

            const totalPaidAmount = this._roundMoney(anticipatedAmount + paymentData.paidAmount);
            const resolvedPaymentStatus = this._resolvePaymentStatus(totalAmount, totalPaidAmount);
            if (anticipatedAmount > 0) {
                await connection.query(
                    'UPDATE invoices SET payment_status = ? WHERE id = ?',
                    [resolvedPaymentStatus, invoiceId]
                );
            }

            if (client.client_id) {
                const outstanding = this._roundMoney(totalAmount - totalPaidAmount);
                if (outstanding > 0) {
                    await connection.query(
                        `UPDATE clients
                         SET current_account_balance = COALESCE(current_account_balance, 0) + ?
                         WHERE id = ?`,
                        [outstanding, client.client_id]
                    );
                }
            }

            // Invoicing only closes a delivered order (counter sales are born completed);
            // any earlier status still has its stock reserved and must go through packing.
            const nextOrderStatus = resolvedPaymentStatus === 'paid' && this._normalizeOrderStatus(order.status) === 'delivered'
                ? 'completed'
                : order.status;
            await connection.query(
                'UPDATE orders SET invoice_id = ?, status = ?, payment_status = ? WHERE id = ?',
                [invoiceId, nextOrderStatus, resolvedPaymentStatus, orderId]
            );

            await auditService.log({
                user_id: userId,
                action: 'GENERATE_INVOICE',
                entity_type: 'invoice',
                entity_id: invoiceId,
                new_values: {
                    ...(adjustmentChanges.length > 0 ? { adjustment_changes: adjustmentChanges } : {}),
                    orderId,
                    invoiceType,
                    pointOfSale,
                    invoiceNumber,
                    totalAmount,
                    paid_amount: totalPaidAmount,
                    payment_status: resolvedPaymentStatus,
                    // An offline sale whose letter was corrected (ADR-021): what was asked for,
                    // and that it was declared offline (security review: the declaration itself
                    // is on record, not only its effect).
                    // (No letter sent means the default B, AUD-013.)
                    ...(String(invoiceData.invoice_type || 'B').toUpperCase() !== invoiceType
                        ? { invoice_type_requested: String(invoiceData.invoice_type || 'B').toUpperCase() }
                        : {}),
                    ...(!checkReceiverCondition
                        ? { offline_replay: true, ...(invoiceData.offline_captured_at ? { offline_captured_at: invoiceData.offline_captured_at } : {}) }
                        : {})
                }
            }, connection);

            if (!isExternalTx) await connection.commit();
            return {
                id: invoiceId,
                order_id: order.id,
                client_id: client.client_id,
                client_name: client.client_name || order.customer_name,
                client_tax_id: client.client_tax_id,
                client_address: client.client_address,
                client_tax_condition: client.client_tax_condition,
                invoice_type: invoiceType,
                point_of_sale: pointOfSale,
                invoice_number: invoiceNumber,
                net_amount: netAmount,
                vat_amount: vatAmount,
                exempt_amount: 0,
                total_amount: totalAmount,
                subtotal: netAmount,
                tax_amount: vatAmount,
                status: 'issued',
                issue_date: new Date().toISOString(),
                payment_method: paymentMethod,
                paid_amount: totalPaidAmount,
                payment_status: resolvedPaymentStatus,
                items: invoiceItems
            };
        } catch (err) {
            if (!isExternalTx) await connection.rollback();
            throw err;
        } finally {
            if (!isExternalTx) connection.release();
        }
    }

    async createManualInvoice(invoiceData, userId) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            await this._lockShiftForInvoiceCash(connection, invoiceData.order_id || null, invoiceData);

            if (invoiceData.order_id) {
                const [orders] = await connection.query(
                    'SELECT id, invoice_id, external_source, shipping_method FROM orders WHERE id = ? FOR UPDATE',
                    [invoiceData.order_id]
                );
                if (orders.length === 0) throw businessError(404, { error: 'order_not_found', message: 'Pedido no encontrado.' });
                if (orders[0].invoice_id) {
                    const [existingInvoices] = await connection.query(
                        'SELECT * FROM invoices WHERE id = ? LIMIT 1',
                        [orders[0].invoice_id]
                    );
                    if (existingInvoices.length > 0) {
                        await connection.commit();
                        return { ...existingInvoices[0], idempotent_replay: true };
                    }
                }
                // Invoicing an order bills what was sold, at the order's prices and the
                // catalog VAT: client-sent items, prices, VAT or discounts are ignored (H4).
                // AUD-009: the old offline queue (sales saved without a shift) invoices its POS
                // order here. As in the POS checkout, an offline sale is never stuck over the
                // letter: it is corrected (its number is still provisional) and audited. Only a
                // counter sale (what the queue holds): an order with shipping is never offline.
                const offlineReplay = !orders[0].shipping_method && isOfflineReplay({
                    external_source: orders[0].external_source,
                    offline_captured_at: invoiceData.offline_captured_at,
                });
                const invoice = await this.createInvoice(invoiceData.order_id, invoiceData, userId, connection, {
                    checkReceiverCondition: !offlineReplay,
                });
                await connection.commit();
                return invoice;
            }

            const items = invoiceData.items || [];
            if (items.length === 0) throw new Error('Invoice must contain items');

            const client = await this._resolveClientSnapshot(
                connection,
                invoiceData.client_id,
                invoiceData.customer_name || 'Consumidor Final'
            );
            const invoiceType = this._resolveInvoiceLetter(invoiceData.invoice_type, client);
            const pointOfSale = Number(invoiceData.point_of_sale || 1);
            const invoiceNumber = await this._nextInvoiceNumber(connection, invoiceType, pointOfSale);
            const invoiceId = crypto.randomUUID();

            let netAmount = 0;
            let vatAmount = 0;
            const parsedItems = items.map((item) => {
                const quantity = Number(item.quantity || 0);
                const unitPrice = Number(item.unit_price || 0);
                const discount = Number(item.discount_percentage ?? item.discount ?? 0);
                const vatRate = Number(item.vat_rate ?? 21);

                // ADR-015: gross first (quantity × final price, after discount), VAT = gross − net.
                const { net: base, vat: lineVat, gross: totalLine } = lineAmounts(quantity, unitPrice * (1 - (discount / 100)), vatRate);

                netAmount += base;
                vatAmount += lineVat;

                return {
                    product_id: item.product_id || null,
                    description: item.description || item.product_name || 'Producto',
                    product_name: item.product_name || item.description || 'Producto',
                    sku: item.sku || null,
                    quantity,
                    unit_price: unitPrice,
                    discount_percentage: discount,
                    vat_rate: vatRate,
                    vat_amount: lineVat,
                    total_line: totalLine
                };
            });

            netAmount = this._roundMoney(netAmount);
            vatAmount = this._roundMoney(vatAmount);
            const totalAmount = this._roundMoney(netAmount + vatAmount);
            const collectiblePayments = Array.isArray(invoiceData.payments)
                ? invoiceData.payments.filter((payment) => payment.method !== 'credit_account')
                : [];
            const paymentData = collectiblePayments.length > 0
                ? this._normalizePayments(collectiblePayments, totalAmount, invoiceData.payment_method || 'cash')
                : { payments: [], paidAmount: 0, paymentStatus: 'pending', primaryMethod: invoiceData.payment_method || null };
            const invoiceLabel = `${invoiceType}-${String(pointOfSale).padStart(4, '0')}-${String(invoiceNumber).padStart(8, '0')}`;

            await connection.query(`
                INSERT INTO invoices (
                    id, order_id, client_id, client_name, client_tax_id, client_address, client_tax_condition,
                    invoice_type, point_of_sale, invoice_number,
                    net_amount, vat_amount, exempt_amount, total_amount, status, notes, created_by,
                    customer_name, subtotal, tax_amount, payment_method, payment_status
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'issued', ?, ?, ?, ?, ?, ?, ?)
            `, [
                invoiceId,
                invoiceData.order_id || null,
                client.client_id,
                client.client_name,
                client.client_tax_id,
                client.client_address,
                client.client_tax_condition,
                invoiceType,
                pointOfSale,
                invoiceNumber,
                netAmount,
                vatAmount,
                totalAmount,
                invoiceData.notes || null,
                userId || invoiceData.created_by || null,
                invoiceData.customer_name || client.client_name,
                netAmount,
                vatAmount,
                paymentData.primaryMethod,
                paymentData.paymentStatus
            ]);

            for (const item of parsedItems) {
                await connection.query(`
                    INSERT INTO invoice_items (
                        id, invoice_id, product_id, description, quantity, unit_price,
                        discount_percentage, vat_rate, vat_amount, total_line, product_name, sku
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `, [
                    crypto.randomUUID(),
                    invoiceId,
                    item.product_id,
                    item.description,
                    item.quantity,
                    item.unit_price,
                    item.discount_percentage,
                    item.vat_rate,
                    item.vat_amount,
                    item.total_line,
                    item.product_name,
                    item.sku
                ]);
            }

            await accountingService.postInvoiceAccountingEntries(connection, invoiceId);

            const anticipatedAmount = await this._transferOrderReceivablePayments(connection, {
                orderId: invoiceData.order_id || null,
                invoiceId,
                invoiceLabel,
                totalAmount
            });

            await financeService._registerInvoicePayments(connection, {
                invoiceId,
                clientId: client.client_id,
                invoiceLabel,
                payments: paymentData.payments,
                userId,
                cashRegisterId: invoiceData.cash_register_id || null,
                orderId: invoiceData.order_id || null
            });

            const totalPaidAmount = this._roundMoney(anticipatedAmount + paymentData.paidAmount);
            const resolvedPaymentStatus = this._resolvePaymentStatus(totalAmount, totalPaidAmount);
            if (anticipatedAmount > 0) {
                await connection.query('UPDATE invoices SET payment_status = ? WHERE id = ?', [resolvedPaymentStatus, invoiceId]);
            }

            if (client.client_id) {
                const outstanding = this._roundMoney(totalAmount - totalPaidAmount);
                if (outstanding > 0) {
                    await connection.query(
                        `UPDATE clients
                         SET current_account_balance = COALESCE(current_account_balance, 0) + ?
                         WHERE id = ?`,
                        [outstanding, client.client_id]
                    );
                }
            }

            if (invoiceData.order_id) {
                await connection.query(
                    `UPDATE orders
                     SET invoice_id = ?,
                         status = CASE WHEN ? = 'paid' AND status = 'delivered' THEN 'completed' ELSE status END,
                         payment_status = ?
                     WHERE id = ?`,
                    [invoiceId, resolvedPaymentStatus, resolvedPaymentStatus, invoiceData.order_id]
                );
            }

            await auditService.log({
                user_id: userId,
                action: 'CREATE_MANUAL_INVOICE',
                entity_type: 'invoice',
                entity_id: invoiceId,
                new_values: {
                    invoiceType,
                    pointOfSale,
                    invoiceNumber,
                    totalAmount,
                    paid_amount: totalPaidAmount,
                    payment_status: resolvedPaymentStatus
                }
            }, connection);

            await connection.commit();
            return {
                id: invoiceId,
                order_id: invoiceData.order_id || null,
                client_id: client.client_id,
                client_name: client.client_name || invoiceData.customer_name,
                client_tax_id: client.client_tax_id,
                client_address: client.client_address,
                client_tax_condition: client.client_tax_condition,
                invoice_type: invoiceType,
                point_of_sale: pointOfSale,
                invoice_number: invoiceNumber,
                net_amount: netAmount,
                vat_amount: vatAmount,
                exempt_amount: 0,
                total_amount: totalAmount,
                subtotal: netAmount,
                tax_amount: vatAmount,
                issue_date: new Date().toISOString(),
                status: 'issued',
                payment_method: paymentData.primaryMethod,
                paid_amount: totalPaidAmount,
                payment_status: resolvedPaymentStatus,
                items: parsedItems
            };
        } catch (err) {
            await connection.rollback();
            throw err;
        } finally {
            connection.release();
        }
    }



    async authorizeInvoice(invoiceId, userId) {
        return invoiceAuthorizationUseCase.execute(invoiceId, userId);
    }

    /**
     * ADR-022: annul an invoice ARCA never authorized and issue it again, with another letter
     * and/or customer, in one transaction. Same lines and amounts, so the money does not move:
     * the collections pass to the new invoice, the order points to it, the sale and cost entries
     * of the old one are reversed and posted again for the new one. The old invoice stays as a
     * record (cancelled, soft deleted) and the new one keeps `replaces_invoice_id`.
     * Only without a CAE and outside any ARCA attempt: 'issued' means ARCA holds no voucher
     * for it (ADR-020 releases a number only after ARCA confirms it does not exist).
     *
     * AUD-010: a deadlock (with a collection, a cheque or a return touching the same rows) or
     * a manual reversal of the same entry at the same moment rolls the whole attempt back, and
     * it is retried: each attempt reads everything again, so it either completes or finds the
     * invoice already annulled. If the rows stay busy, a 409 asks to retry instead of a 500.
     */
    async reissueInvoice(invoiceId, request = {}, userId = null, options = {}) {
        for (let attempt = 1; ; attempt += 1) {
            let newId;
            try {
                newId = await this._reissueInvoiceOnce(invoiceId, request, userId, options);
            } catch (error) {
                if (!isTransientWriteConflict(error)) throw error;
                // A lock held for the whole wait is not waited for again (it would take minutes).
                if (attempt >= REISSUE_ATTEMPTS || error.code === 'ER_LOCK_WAIT_TIMEOUT') {
                    throw businessError(409, {
                        error: 'busy',
                        message: 'Otro usuario está trabajando con esta factura o sus cobros. Reintentá en unos segundos.',
                    });
                }
                continue;
            }
            // Read after the commit and outside the retry: a committed reissue is never repeated.
            return this.getInvoiceById(newId);
        }
    }

    /**
     * The cheques that paid an invoice, locked (AUD-013) before its collections and allocations
     * are touched: a collection locks the cheque before adding an allocation, so both take the
     * locks in the same order.
     */
    async _lockInvoiceChecks(connection, invoiceId) {
        const [allocated] = await connection.query(
            'SELECT DISTINCT check_id FROM customer_check_allocations WHERE invoice_id = ?',
            [invoiceId]
        );
        if (allocated.length === 0) return [];
        const [checks] = await connection.query(
            'SELECT id, client_id, status FROM customer_checks WHERE id IN (?) ORDER BY id FOR UPDATE',
            [allocated.map((row) => row.check_id)]
        );
        return checks;
    }

    /**
     * The cheques that paid a reissued invoice follow its new customer, as its collections do
     * (AUD-010). A cheque that also paid other invoices keeps the previous customer, and so does
     * one reissued to an anonymous buyer (someone to claim it from if it bounces). Either way
     * the cheque's history says what happened. Returns what was done, for the audit.
     */
    async _moveReissuedChecks(connection, { checks, invoiceId, client, oldLabel, newLabel, userId }) {
        const customerName = client.client_name || 'Consumidor Final';
        const result = [];
        for (const check of checks) {
            // A locking read: an allocation another collection committed meanwhile is counted
            // (the transaction's snapshot is older).
            const [[others]] = await connection.query(
                'SELECT COUNT(*) AS count FROM customer_check_allocations WHERE check_id = ? AND (invoice_id IS NULL OR invoice_id <> ?) FOR SHARE',
                [check.id, invoiceId]
            );
            const shared = Number(others?.count || 0) > 0;
            const moved = !shared && Boolean(client.client_id);
            if (moved && check.client_id !== client.client_id) {
                await connection.query('UPDATE customer_checks SET client_id = ? WHERE id = ?', [client.client_id, check.id]);
            }
            const why = shared
                ? 'El cheque también pagó otras facturas: sigue a nombre del cliente anterior.'
                : (moved ? 'El cheque pasa a ese cliente.' : 'Sin cliente registrado: el cheque sigue a nombre de quien lo entregó.');
            await connection.query(
                `INSERT INTO customer_check_events (id, check_id, status, notes, performed_by)
                 VALUES (?, ?, ?, ?, ?)`,
                [
                    crypto.randomUUID(), check.id, check.status,
                    `Factura ${oldLabel} anulada y emitida de nuevo como ${newLabel} a nombre de ${customerName}. ${why}`,
                    userId || null,
                ]
            );
            result.push({ check_id: check.id, previous_client_id: check.client_id || null, moved });
        }
        return result;
    }

    async _reissueInvoiceOnce(invoiceId, { invoice_type: requestedType, client_id: requestedClientId } = {}, userId = null, { allowLate = false } = {}) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();
            const [rows] = await connection.query('SELECT * FROM invoices WHERE id = ? AND deleted_at IS NULL FOR UPDATE', [invoiceId]);
            const old = rows[0];
            if (!old) throw businessError(404, { error: 'not_found', message: 'Factura no encontrada.' });
            // 'issued' without a CAE and without a pending number: ARCA holds nothing for it (ADR-020).
            if (old.cae || old.status !== 'issued' || old.arca_expected_number) {
                throw businessError(409, {
                    error: 'invoice_not_reissuable',
                    message: old.cae
                        ? 'La factura ya tiene CAE: se corrige con una nota de crédito, no se anula.'
                        : 'La factura está en trámite con ARCA: esperá a que termine la verificación.',
                });
            }
            // ADR-022 (user: "lo que se estile"): ARCA admits a sale of goods dated up to 5 days
            // back, so that is the usual window to correct an invoice. Later only an administrator,
            // and it is audited. Counted from the original sale: reissuing again does not restart it
            // (AUD-011, it follows replaces_invoice_id back to the first invoice).
            const [[age]] = await connection.query(
                `WITH RECURSIVE chain (id, replaces_invoice_id, issued, depth) AS (
                     SELECT id, replaces_invoice_id, COALESCE(issue_date, created_at), 0 FROM invoices WHERE id = ?
                     UNION ALL
                     SELECT i.id, i.replaces_invoice_id, COALESCE(i.issue_date, i.created_at), c.depth + 1
                     FROM invoices i JOIN chain c ON i.id = c.replaces_invoice_id
                     WHERE c.depth < ?
                 )
                 SELECT DATEDIFF(CURDATE(), DATE(MIN(issued))) AS days,
                        SUM(depth = ? AND replaces_invoice_id IS NOT NULL) AS truncated
                 FROM chain`,
                [invoiceId, REISSUE_CHAIN_LIMIT, REISSUE_CHAIN_LIMIT]
            );
            // Fails closed (security review): a chain longer than the limit never restarts the
            // window, it counts as expired and needs an administrator.
            const chainTruncated = Number(age?.truncated || 0) > 0;
            const ageDays = Number(age?.days || 0);
            if ((chainTruncated || ageDays > REISSUE_MAX_DAYS) && !allowLate) {
                throw businessError(409, {
                    error: 'reissue_too_old',
                    message: chainTruncated
                        ? 'La factura ya se volvió a emitir demasiadas veces: solo un administrador puede hacerlo de nuevo.'
                        : `La factura tiene ${ageDays} días: pasó el plazo de ${REISSUE_MAX_DAYS} días para volver a emitirla. Solo un administrador puede hacerlo.`,
                });
            }
            const [notes] = await connection.query(
                "SELECT id FROM credit_notes WHERE invoice_id = ? AND deleted_at IS NULL AND (status IS NULL OR status != 'cancelled') LIMIT 1",
                [invoiceId]
            );
            if (notes.length > 0) {
                throw businessError(409, { error: 'invoice_has_credit_notes', message: 'La factura tiene notas de crédito: no se puede anular.' });
            }
            // A return in progress was opened against the current customer and invoice (AUD-010).
            // The order is locked first, as creating a return does, so one cannot slip in meanwhile.
            if (old.order_id) {
                await connection.query('SELECT id FROM orders WHERE id = ? FOR UPDATE', [old.order_id]);
                const [returns] = await connection.query(
                    "SELECT id FROM client_returns WHERE order_id = ? AND status IN ('draft', 'initiated', 'pending') LIMIT 1",
                    [old.order_id]
                );
                if (returns.length > 0) {
                    throw businessError(409, { error: 'invoice_has_pending_returns', message: 'El pedido tiene una devolución en curso: resolvela antes de volver a emitir la factura.' });
                }
            }
            const paidChecks = await this._lockInvoiceChecks(connection, invoiceId);

            const clientId = requestedClientId === undefined ? old.client_id : requestedClientId;
            if (clientId && clientId !== old.client_id) {
                const [found] = await connection.query('SELECT id FROM clients WHERE id = ? AND deleted_at IS NULL', [clientId]);
                if (found.length === 0) throw businessError(404, { error: 'client_not_found', message: 'Cliente no encontrado.' });
            }
            const client = await this._resolveClientSnapshot(connection, clientId, old.customer_name || old.client_name);
            if (clientId && !client.client_id) throw businessError(404, { error: 'client_not_found', message: 'Cliente no encontrado.' });

            const oldLetter = String(old.invoice_type || '').toUpperCase();
            const invoiceType = this._resolveInvoiceLetter(requestedType || oldLetter, client);
            this._assertReissueLetter(oldLetter, invoiceType);

            const sameClient = (client.client_id || null) === (old.client_id || null);
            const sameSnapshot = sameClient
                && (client.client_tax_id || null) === (old.client_tax_id || null)
                && (client.client_tax_condition || null) === (old.client_tax_condition || null);
            if (invoiceType === oldLetter && sameSnapshot) {
                throw businessError(422, { error: 'nothing_to_change', message: 'Elegí otra letra u otro cliente para volver a emitir.' });
            }

            // What is still owed moves with the sale: it can never be left without a debtor.
            const [paid] = await connection.query(
                "SELECT COALESCE(SUM(amount), 0) AS paid FROM transactions WHERE reference_id = ? AND type = 'sale'",
                [invoiceId]
            );
            const outstanding = this._roundMoney(Number(old.total_amount || 0) - Number(paid[0]?.paid || 0));
            if (outstanding > 0 && old.client_id && !client.client_id) {
                throw businessError(409, {
                    error: 'outstanding_requires_client',
                    message: 'La factura tiene saldo pendiente en cuenta corriente: elegí el cliente que lo debe.',
                });
            }

            const pointOfSale = Number(old.point_of_sale || 1);
            const invoiceNumber = await this._nextInvoiceNumber(connection, invoiceType, pointOfSale);
            const newId = crypto.randomUUID();
            // Annulled first: it frees its order (one invoice per order, uq_invoices_order_id). The
            // link stays in the audit and in the new invoice's replaces_invoice_id.
            const oldLabel = `${old.invoice_type}-${String(old.point_of_sale).padStart(4, '0')}-${String(old.invoice_number).padStart(8, '0')}`;
            const newLabel = `${invoiceType}-${String(pointOfSale).padStart(4, '0')}-${String(invoiceNumber).padStart(8, '0')}`;
            // ADR-024: the internal credit note that documents the annulment (own numbering).
            const year = businessYear();
            const [[noteMax]] = await connection.query(
                "SELECT MAX(CAST(SUBSTRING_INDEX(number, '-', -1) AS UNSIGNED)) AS max_seq FROM credit_notes WHERE number LIKE ?",
                [`NCI-${year}-%`]
            );
            const noteSequence = await nextDocumentSequence(connection, `credit_note_internal:${year}`, Number(noteMax?.max_seq || 0));
            const cause = annulmentCause(old, oldLabel);
            const noteNumber = `NCI-${year}-${String(noteSequence).padStart(4, '0')}`;
            await connection.query(
                "UPDATE invoices SET status = 'cancelled', deleted_at = NOW(), order_id = NULL, annulled_label = ? WHERE id = ?",
                [oldLabel, invoiceId]
            );

            await connection.query(`
                INSERT INTO invoices (
                    id, order_id, client_id, client_name, client_tax_id, client_address, client_tax_condition,
                    invoice_type, point_of_sale, invoice_number, issue_date, due_date,
                    net_amount, vat_amount, exempt_amount, total_amount, status, notes, created_by,
                    customer_name, subtotal, tax_amount, payment_method, payment_status, replaces_invoice_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, ?, ?, ?, ?, 'issued', ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                newId, old.order_id, client.client_id, client.client_name, client.client_tax_id, client.client_address,
                client.client_tax_condition, invoiceType, pointOfSale, invoiceNumber, old.due_date || null,
                old.net_amount, old.vat_amount, old.exempt_amount || 0, old.total_amount, old.notes || null, userId || null,
                client.client_id ? client.client_name : (old.customer_name || client.client_name),
                old.subtotal, old.tax_amount, old.payment_method, old.payment_status, invoiceId,
            ]);
            await connection.query(`
                INSERT INTO invoice_items (
                    id, invoice_id, product_id, description, quantity, unit_price,
                    discount_percentage, vat_rate, vat_amount, total_line, product_name, sku, adjustment_kind
                )
                SELECT UUID(), ?, product_id, description, quantity, unit_price,
                       discount_percentage, vat_rate, vat_amount, total_line, product_name, sku, adjustment_kind
                FROM invoice_items WHERE invoice_id = ?
            `, [newId, invoiceId]);

            // The ledger: counter-entries for the old sale and cost; the sale is posted again for
            // the new invoice and the cost copied as it was (today's product cost may differ).
            const [costLines] = await connection.query(
                `SELECT jel.account_code, jel.debit, jel.credit, jel.notes
                 FROM journal_entries je
                 JOIN journal_entry_lines jel ON jel.journal_entry_id = je.id
                 WHERE je.reference_type = 'invoice' AND je.reference_id = ?
                   AND je.id IN (SELECT journal_entry_id FROM journal_entry_lines WHERE account_code = '5.1.01.01')
                   AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of_entry_id = je.id)`,
                [invoiceId]
            );
            await accountingService.reverseDocumentEntries(connection, {
                referenceType: 'invoice',
                referenceId: invoiceId,
                accountCodes: ['4.1.01.01', '5.1.01.01'],
                description: `Nota de crédito interna ${noteNumber}: anulación de ${cause.ledger} (reemplazada por ${newLabel})`,
            });
            await accountingService.postInvoiceAccountingEntries(connection, newId, { includeCost: costLines.length === 0 });
            if (costLines.length > 0) {
                await accountingService.createJournalEntry(connection, {
                    date: new Date(),
                    description: `Costo de Mercadería Vendida - Factura ${newLabel}`,
                    reference_type: 'invoice',
                    reference_id: newId,
                    lines: costLines.map((line) => ({
                        account_code: line.account_code, debit: Number(line.debit || 0), credit: Number(line.credit || 0), notes: line.notes,
                    })),
                });
            }

            // The collections go with the sale, and with the customer when it changed.
            await connection.query(
                "UPDATE transactions SET reference_id = ?, client_id = ? WHERE reference_id = ? AND type = 'sale'",
                [newId, client.client_id, invoiceId]
            );
            await connection.query('UPDATE customer_check_allocations SET invoice_id = ? WHERE invoice_id = ?', [newId, invoiceId]);
            const checks = sameClient ? [] : await this._moveReissuedChecks(connection, {
                checks: paidChecks, invoiceId: newId, client, oldLabel, newLabel, userId,
            });
            if (outstanding > 0 && !sameClient) {
                if (old.client_id) {
                    await connection.query(
                        'UPDATE clients SET current_account_balance = GREATEST(COALESCE(current_account_balance, 0) - ?, 0) WHERE id = ?',
                        [outstanding, old.client_id]
                    );
                }
                if (client.client_id) {
                    await connection.query(
                        'UPDATE clients SET current_account_balance = COALESCE(current_account_balance, 0) + ? WHERE id = ?',
                        [outstanding, client.client_id]
                    );
                }
            }
            if (old.order_id) {
                // The order follows the invoice's customer (returns are opened from the order).
                await connection.query(
                    `UPDATE orders SET invoice_id = ?${sameClient ? '' : ', client_id = ?'} WHERE id = ? AND invoice_id = ?`,
                    sameClient ? [newId, old.order_id, invoiceId] : [newId, client.client_id, old.order_id, invoiceId]
                );
            }
            // ADR-024 (user): an internal credit note documents the annulment. It says why, it is
            // never fiscal (type INT, status internal: no CAE is ever asked for it, and the
            // database refuses one), and it does not count again in the customer's account (the
            // annulled invoice is already out of it).
            const noteId = crypto.randomUUID();
            await connection.query(
                `INSERT INTO credit_notes (
                    id, number, client_id, point_of_sale, credit_note_type, customer_name,
                    reference_type, reference_id, invoice_id, amount, status, notes
                ) VALUES (?, ?, ?, ?, 'INT', ?, ?, ?, ?, ?, 'internal', ?)`,
                [
                    noteId, noteNumber, old.client_id || null, pointOfSale, old.customer_name || old.client_name || null,
                    cause.referenceType, invoiceId, invoiceId, old.total_amount,
                    `Nota de crédito interna, no fiscal: ${cause.text} Reemplazada por ${newLabel}. No se informa a ARCA ni tiene CAE.`,
                ]
            );

            await auditService.log({
                user_id: userId,
                action: 'REISSUE_INVOICE',
                entity_type: 'invoice',
                entity_id: newId,
                old_values: {
                    invoice_id: invoiceId, label: oldLabel, order_id: old.order_id, client_id: old.client_id,
                    client_tax_id: old.client_tax_id, client_tax_condition: old.client_tax_condition, arca_last_error: old.arca_last_error,
                    age_days: ageDays, ...(ageDays > REISSUE_MAX_DAYS ? { late_by_administrator: true } : {}),
                },
                new_values: {
                    invoice_id: newId, label: newLabel, client_id: client.client_id, internal_credit_note: noteNumber,
                    client_tax_id: client.client_tax_id, client_tax_condition: client.client_tax_condition,
                    ...(checks.length > 0 ? { checks } : {}),
                },
            }, connection);

            await connection.commit();
            return newId;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    /**
     * ADR-022 / AUD-010: a reissue keeps the VAT treatment. A, B and the ticket (all three post
     * output VAT) are interchangeable (the user allowed A/B to ticket, 2026-10-14), and a C
     * (monotributo, no output VAT) stays a C.
     */
    _assertReissueLetter(oldLetter, newLetter) {
        const allowed = {
            A: ['A', 'B', 'TK'],
            B: ['A', 'B', 'TK'],
            TK: ['TK', 'A', 'B'],
            C: ['C'],
        }[oldLetter] || [oldLetter];
        if (!allowed.includes(newLetter)) {
            const names = { A: 'factura A', B: 'factura B', C: 'factura C', TK: 'ticket' };
            throw businessError(422, {
                error: 'reissue_letter_not_allowed',
                message: `Un comprobante ${names[oldLetter] ? `de tipo ${names[oldLetter]}` : oldLetter} solo se vuelve a emitir como ${allowed.map((letter) => names[letter] || letter).join(' o ')}.`,
            });
        }
    }

    async getInvoices(filters = {}) {
        let query = `
            SELECT i.*, COALESCE(i.client_tax_id, c.tax_id) AS client_tax_id, COALESCE(i.client_address, c.address) AS client_address,
                   (SELECT COALESCE(r.annulled_label, CONCAT(r.invoice_type, '-', LPAD(r.point_of_sale, 4, '0'), '-', LPAD(r.invoice_number, 8, '0')))
                    FROM invoices r WHERE r.id = i.replaces_invoice_id) AS replaces_label
            FROM invoices i
            LEFT JOIN clients c ON i.client_id = c.id
            WHERE (i.deleted_at IS NULL)
        `;
        const params = [];

        if (filters.client_id) {
            query += ' AND i.client_id = ?';
            params.push(filters.client_id);
        }
        if (filters.status) {
            query += ' AND i.status = ?';
            params.push(filters.status);
        }
        if (filters.start_date) {
            query += ' AND DATE(i.issue_date) >= DATE(?)';
            params.push(filters.start_date);
        }
        if (filters.end_date) {
            query += ' AND DATE(i.issue_date) <= DATE(?)';
            params.push(filters.end_date);
        }

        query += ' ORDER BY i.issue_date DESC, i.created_at DESC';

        const [rows] = await pool.query(query, params);
        return rows.map((row) => ({
            ...row,
            client_name: row.client_name || row.customer_name
        }));
    }

    async getInvoiceById(invoiceId) {
        const [rows] = await pool.query(`
            SELECT i.*, COALESCE(i.client_tax_id, c.tax_id) AS client_tax_id, COALESCE(i.client_address, c.address) AS client_address,
                   (SELECT COALESCE(r.annulled_label, CONCAT(r.invoice_type, '-', LPAD(r.point_of_sale, 4, '0'), '-', LPAD(r.invoice_number, 8, '0')))
                    FROM invoices r WHERE r.id = i.replaces_invoice_id) AS replaces_label
            FROM invoices i
            LEFT JOIN clients c ON i.client_id = c.id
            WHERE i.id = ? AND (i.deleted_at IS NULL)
        `, [invoiceId]);
        if (rows.length === 0) return null;
        const invoice = {
            ...rows[0],
            client_name: rows[0].client_name || rows[0].customer_name
        };
        invoice.items = await this.getInvoiceItems(invoiceId);
        return invoice;
    }

    async getInvoiceItems(invoiceId) {
        const [rows] = await pool.query(
            'SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY id ASC',
            [invoiceId]
        );
        if (rows.length === 0) {
            const [fallbackRows] = await pool.query(`
                SELECT oi.id, ? AS invoice_id, oi.product_id,
                       COALESCE(p.name, 'Producto') AS description,
                       COALESCE(p.name, 'Producto') AS product_name,
                       p.sku, oi.quantity, oi.unit_price,
                       COALESCE(p.vat_rate, 21) AS vat_rate,
                       ROUND(oi.quantity * oi.unit_price, 2) AS total_line
                FROM invoices i
                JOIN order_items oi ON oi.order_id = i.order_id
                LEFT JOIN products p ON p.id = oi.product_id
                WHERE i.id = ?
                ORDER BY oi.id ASC
            `, [invoiceId, invoiceId]);
            return fallbackRows;
        }
        return rows;
    }

    async getTaxConditions() {
        try {
            const [rows] = await pool.query('SELECT * FROM tax_conditions ORDER BY code ASC');
            return rows;
        } catch (err) {
            if (err.code === 'ER_NO_SUCH_TABLE') {
                return [
                    { id: 'tc_RespInscripto', name: 'Responsable Inscripto', code: '01' },
                    { id: 'tc_Monotributo', name: 'Monotributista', code: '06' },
                    { id: 'tc_ConsFinal', name: 'Consumidor Final', code: '05' },
                    { id: 'tc_Exento', name: 'Exento', code: '04' }
                ];
            }
            throw err;
        }
    }
}

export default new SalesService();
