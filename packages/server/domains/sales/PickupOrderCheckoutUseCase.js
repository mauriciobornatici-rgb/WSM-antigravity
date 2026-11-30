import crypto from 'crypto';
import pool from '../../config/db.js';
import auditService from '../../services/audit.service.js';
import salesService from '../../services/sales.service.js';
import { recordShiftSalePayments } from '../../services/cashShift.service.js';
import { resolvePriceOverrides, resolveUnitPrice } from './CreateOrderUseCase.js';
import defaultStockLedger from '../inventory/StockLedger.js';
import defaultValuation from '../inventory/InventoryValuation.js';
import { lineAmounts } from '../../utils/vatMath.js';

export class PickupOrderCheckoutUseCase {
    constructor(dependencies = {}) {
        this.pool = dependencies.pool || pool;
        this.auditService = dependencies.auditService || auditService;
        this.salesService = dependencies.salesService || salesService;
        this.recordShiftSalePayments = dependencies.recordShiftSalePayments || recordShiftSalePayments;
        this.stockLedger = dependencies.stockLedger || defaultStockLedger;
        this.valuation = dependencies.valuation || defaultValuation;
    }

    _normalizeOrderStatus(status) {
        const raw = String(status || '').trim().toLowerCase();
        const alias = {
            confirmed: 'picking',
            paid: 'packed'
        };
        return alias[raw] || raw;
    }

    _buildBusinessError(message, errorCode, statusCode = 400) {
        const err = new Error(message);
        err.statusCode = statusCode;
        err.errorCode = errorCode;
        return err;
    }

    async execute(orderId, payload = {}, userId = null, actor = null) {
        const connection = await this.pool.getConnection();

        try {
            await connection.beginTransaction();

            // The shift is locked before the order, as the POS checkout and the collections do (AUD-022).
            if (payload.shift_id !== undefined && payload.shift_id !== null) {
                const [shifts] = await connection.query(
                    'SELECT id, status FROM cash_shifts WHERE id = ? FOR UPDATE',
                    [payload.shift_id]
                );
                if (shifts.length === 0 || String(shifts[0].status || '').trim().toLowerCase() !== 'open') {
                    throw this._buildBusinessError(
                        'El turno de caja no existe o no está abierto.',
                        'CASH_SHIFT_NOT_OPEN',
                        409
                    );
                }
            }

            const [orders] = await connection.query(
                'SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
                [orderId]
            );

            if (orders.length === 0) {
                const err = new Error('Order not found');
                err.statusCode = 404;
                err.errorCode = 'ORDER_NOT_FOUND';
                throw err;
            }

            const order = orders[0];
            const currentStatus = this._normalizeOrderStatus(order.status);

            if (order.shipping_method !== 'pickup') {
                throw this._buildBusinessError(
                    'El pedido no está configurado para retiro en mostrador.',
                    'ORDER_NOT_PICKUP'
                );
            }

            if (['delivered', 'completed', 'cancelled', 'returned'].includes(currentStatus)) {
                throw this._buildBusinessError(
                    `El pedido ya se encuentra en estado finalizado o anulado (${order.status}).`,
                    'ORDER_ALREADY_FINALIZED'
                );
            }

            if (!['packed', 'dispatched'].includes(currentStatus)) {
                throw this._buildBusinessError(
                    `El pedido no está listo para entrega (estado actual: ${order.status}). Debe estar preparado por almacén.`,
                    'ORDER_NOT_READY_FOR_PICKUP'
                );
            }

            // 1. Process extra items if added at POS counter
            const priceOverrides = [];
            if (Array.isArray(payload.extra_items) && payload.extra_items.length > 0) {
                // Stable lock order (by product) so two counters cannot deadlock each other.
                const extraItems = [...payload.extra_items]
                    .sort((a, b) => String(a.product_id).localeCompare(String(b.product_id)));
                // Extras added at the counter come from the sales floor first (ADR-015).
                const lockedRows = await this.stockLedger.lockSellableRows(connection, extraItems.map((item) => item.product_id), { channel: 'counter' });
                // Price and cost read with a shared lock after the stock (L4 after L3, ADR-027): an
                // exclusive lock per product blocked every other sale of it until this one ended.
                const products = await this.valuation.lockCosts(connection, extraItems.map((item) => item.product_id));
                const exitLines = [];
                for (const item of extraItems) {
                    const qty = parseInt(String(item.quantity), 10);
                    if (!Number.isFinite(qty) || qty <= 0) {
                        const err = new Error('Cantidad inválida para producto extra');
                        err.statusCode = 400;
                        err.errorCode = 'INVALID_QUANTITY';
                        throw err;
                    }

                    const product = products.get(item.product_id);
                    if (!product || product.deleted_at) {
                        const err = new Error(`Producto extra no encontrado: ${item.product_id}`);
                        err.statusCode = 404;
                        err.errorCode = 'PRODUCT_NOT_FOUND';
                        throw err;
                    }

                    // Same price policy as a counter sale (ADR-008): catalog price unless authorized.
                    const { overrides, source: overrideSource } = resolvePriceOverrides(
                        { external_source: 'pos', items: [item] },
                        new Map([[product.id, Number(product.sale_price || 0)]]),
                        new Map([[product.id, product.name]]),
                        actor
                    );
                    priceOverrides.push(...overrides.map((line) => ({ ...line, source: overrideSource })));
                    // Same unit price rule as any sale (catalog's 4 decimals when it is the catalog price).
                    const unitPrice = resolveUnitPrice(item, new Map([[product.id, Number(product.sale_price || 0)]]));

                    // The customer takes it now: deduct unreserved stock, never below zero.
                    const { consumed, movementIds } = await this.stockLedger.consumeAvailable(connection, lockedRows.get(item.product_id) || [], {
                        productId: item.product_id,
                        productName: product.name,
                        quantity: qty,
                        orderId,
                        userId,
                        reason: 'Mostrador POS - agregado a pedido',
                        unitCost: product.cost,
                    });
                    exitLines.push({ quantity: consumed, unitCost: product.cost, movementIds });

                    // Record order item as already physically picked
                    const orderItemId = crypto.randomUUID();
                    const subtotal = Math.round(qty * unitPrice * 100) / 100;
                    await connection.query(
                        `INSERT INTO order_items (id, order_id, product_id, quantity, picked_quantity, unit_price, subtotal, vat_rate)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                        [orderItemId, orderId, item.product_id, qty, qty, unitPrice, subtotal, product.vat_rate == null ? 21 : Number(product.vat_rate)]
                    );

                    // Order totals are gross: quantity × the final price (ADR-008, ADR-015).
                    const grossLine = lineAmounts(qty, unitPrice, product.vat_rate).gross;
                    await connection.query(
                        'UPDATE orders SET total_amount = total_amount + ? WHERE id = ?',
                        [grossLine, orderId]
                    );
                }
                // ADR-027 (D8): the extras left the counter now, so their cost is posted now.
                await this.valuation.postExit(connection, {
                    referenceType: 'order',
                    referenceId: orderId,
                    description: `Costo de mercadería vendida - agregados al retirar el pedido ${String(orderId).slice(0, 8)}`,
                    lines: exitLines,
                });
            }

            // 2. Mark order as delivered with recipient details
            const recipientName = payload.recipient_name || order.customer_name || 'Cliente Mostrador';
            const recipientDni = payload.recipient_dni || null;
            const deliveryNotes = payload.delivery_notes || 'Retiro en mostrador POS';

            await connection.query(
                `UPDATE orders
                 SET status = 'delivered',
                     recipient_name = ?,
                     recipient_dni = ?,
                     delivery_notes = ?,
                     delivered_at = NOW()
                 WHERE id = ?`,
                [recipientName, recipientDni, deliveryNotes, orderId]
            );

            await this.auditService.log({
                user_id: userId,
                action: 'DELIVER_ORDER',
                entity_type: 'order',
                entity_id: orderId,
                old_values: { status: order.status },
                new_values: {
                    status: 'delivered',
                    recipient_name: recipientName,
                    recipient_dni: recipientDni,
                    delivery_notes: deliveryNotes
                }
            }, connection);

            if (priceOverrides.length > 0) {
                await this.auditService.log({
                    user_id: userId,
                    action: 'ORDER_PRICE_OVERRIDE',
                    entity_type: 'order',
                    entity_id: orderId,
                    new_values: { role: actor?.role || null, lines: priceOverrides }
                }, connection);
            }

            // 3. Issue invoice (if not already issued)
            const withShift = payload.shift_id !== undefined && payload.shift_id !== null;
            let payments = (Array.isArray(payload.payments) ? payload.payments : [])
                .filter((payment) => Number(payment?.amount || 0) > 0)
                .map((payment) => ({ ...payment, method: payment.method || 'cash' }));
            let invoice = null;
            if (!order.invoice_id) {
                if (payments.length === 0) {
                    // No payments detailed: the invoice posts the ones planned with the order, so
                    // the shift gets those same ones (it used to get nothing).
                    const [planned] = await connection.query(
                        'SELECT payment_method AS method, amount FROM order_payments WHERE order_id = ? ORDER BY created_at ASC',
                        [orderId]
                    );
                    payments = planned.map((payment) => ({ method: payment.method, amount: Number(payment.amount || 0) }));
                }
                invoice = await this.salesService.createInvoice(orderId, {
                    invoice_type: payload.invoice_type || 'B',
                    point_of_sale: payload.point_of_sale,
                    payments: payload.payments || [],
                    notes: payload.notes || deliveryNotes,
                    cash_register_id: payload.cash_register_id || null
                    // ADR-037: with a shift, the payments are recorded there below. Without one, the
                    // invoice puts the cash in the open register itself.
                }, userId, connection, { cashInShift: withShift });
            } else {
                if (payments.length > 0) {
                    // An invoice already issued is collected as any other: here the money entered
                    // the shift with no collection behind it.
                    throw this._buildBusinessError(
                        'El pedido ya está facturado: registrá el cobro desde Cobranzas y entregalo sin pagos.',
                        'ORDER_ALREADY_INVOICED',
                        409
                    );
                }
                const [invRows] = await connection.query(`
                    SELECT i.*, c.tax_id AS client_tax_id, c.address AS client_address
                    FROM invoices i
                    LEFT JOIN clients c ON i.client_id = c.id
                    WHERE i.id = ?
                `, [order.invoice_id]);
                invoice = invRows[0] || null;
            }

            if (invoice && (!invoice.items || invoice.items.length === 0)) {
                const [invItems] = await connection.query(
                    'SELECT * FROM invoice_items WHERE invoice_id = ? ORDER BY id ASC',
                    [invoice.id]
                );
                if (invItems.length > 0) {
                    invoice.items = invItems;
                }
            }

            // 4. Register payments in cashier's active shift (if shift_id provided)
            if (withShift && payments.length > 0) {
                const recorded = await this.recordShiftSalePayments(connection, { shiftId: payload.shift_id, orderId, payments });
                if (recorded.inserted.length > 0) {
                    await this.auditService.log({
                        user_id: userId,
                        action: 'ADD_SHIFT_PAYMENT',
                        entity_type: 'cash_shift',
                        entity_id: payload.shift_id,
                        new_values: { order_id: orderId, type: 'sale', payments: recorded.inserted }
                    }, connection);
                }
            }

            const [updatedOrders] = await connection.query('SELECT * FROM orders WHERE id = ?', [orderId]);
            const [updatedInvoices] = invoice?.id
                ? await connection.query('SELECT * FROM invoices WHERE id = ?', [invoice.id])
                : [[]];

            const invoiceSnapshot = invoice?.id
                ? {
                    ...invoice,
                    ...(updatedInvoices[0] || {}),
                    items: invoice.items ?? updatedInvoices[0]?.items ?? []
                }
                : invoice;
            const response = {
                order: updatedOrders[0] || order,
                invoice: invoiceSnapshot
            };

            await connection.commit();

            return response;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }
}

export default new PickupOrderCheckoutUseCase();
