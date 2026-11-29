import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { closePool, pool, seedProduct, stockOf } from './helpers/qaDb.js';
import { CreateOrderUseCase } from '../domains/sales/CreateOrderUseCase.js';
import salesService from '../services/sales.service.js';
import shipmentService from '../domains/shipping/ShipmentService.js';
import { returnsService } from '../services/warranties.service.js';

const createOrder = new CreateOrderUseCase({ onStockChanged: async () => {} });

test.after(async () => {
    await closePool();
});

async function seedCarrier() {
    const carrier = await shipmentService.createCarrier({ name: `Transporte QA ${crypto.randomUUID().slice(0, 8)}` });
    return carrier.id;
}

// A delivery order picked and packed: its stock already left.
async function packedDeliveryOrder(quantity = 2) {
    const productId = await seedProduct({ salePrice: 100, stock: [{ location: 'QA-A', quantity: 10 }] });
    const order = await createOrder.execute({
        shipping_method: 'delivery',
        customer_name: 'Cliente QA',
        shipping_address: 'Calle Falsa 123',
        items: [{ product_id: productId, quantity }],
    }, null);
    await pool.query('UPDATE order_items SET picked_quantity = quantity WHERE order_id = ?', [order.id]);
    await pool.query('UPDATE order_item_allocations SET picked_quantity = reserved_quantity WHERE order_id = ?', [order.id]);
    await salesService.transitionOrderStatus(order.id, 'picking', null);
    await salesService.transitionOrderStatus(order.id, 'packed', null);
    return { orderId: order.id, productId };
}

async function shipmentsOf(orderId) {
    const [rows] = await pool.query('SELECT id, status, carrier_id, delivered_at FROM shipments WHERE order_id = ? ORDER BY created_at, id', [orderId]);
    return rows;
}

async function eventsOf(shipmentId) {
    const [rows] = await pool.query('SELECT status FROM shipment_events WHERE shipment_id = ? ORDER BY occurred_at, seq', [shipmentId]);
    return rows.map((row) => row.status);
}

test('a delivery is dispatched with its carrier once, and delivering it closes the shipment', async () => {
    const carrierId = await seedCarrier();
    const { orderId } = await packedDeliveryOrder();
    const data = { shipping_method: 'delivery', carrier_id: carrierId, tracking_number: 'QA-1', estimated_delivery: '2026-12-10' };

    // Two dispatches at once: one shipment.
    const results = await Promise.allSettled([
        salesService.dispatchOrder(orderId, data, null),
        salesService.dispatchOrder(orderId, data, null),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const [shipment] = await shipmentsOf(orderId);
    assert.equal((await shipmentsOf(orderId)).length, 1);
    assert.equal(shipment.status, 'dispatched');

    await shipmentService.addEvent(shipment.id, { status: 'in_transit', location: 'Centro de distribución' });
    await salesService.deliverOrder(orderId, { recipient_name: 'Ana QA', recipient_dni: '30111222' }, null);

    const [delivered] = await shipmentsOf(orderId);
    assert.equal(delivered.status, 'delivered');
    assert.ok(delivered.delivered_at);
    assert.deepEqual(await eventsOf(shipment.id), ['dispatched', 'in_transit', 'delivered']);
    await assert.rejects(
        () => shipmentService.addEvent(shipment.id, { status: 'in_transit' }),
        (err) => err.statusCode === 409 && err.responseBody.error === 'shipment_closed'
    );
});

test('a delivery cannot be marked dispatched by a plain status change', async () => {
    const { orderId } = await packedDeliveryOrder();
    await assert.rejects(
        () => salesService.transitionOrderStatus(orderId, 'dispatched', null),
        (err) => err.statusCode === 409 && err.responseBody.error === 'dispatch_requires_shipment'
    );
    assert.equal((await shipmentsOf(orderId)).length, 0);
});

test('a dispatch and a delivery reported by the online shop create and close the shipment', async () => {
    const { orderId } = await packedDeliveryOrder();
    await salesService.transitionOrderStatus(orderId, 'dispatched', null, { external: true });
    const [shipment] = await shipmentsOf(orderId);
    assert.equal(shipment.status, 'dispatched');
    assert.equal(shipment.carrier_id, null);

    await salesService.transitionOrderStatus(orderId, 'delivered', null, { external: true });
    assert.equal((await shipmentsOf(orderId))[0].status, 'delivered');
    assert.deepEqual(await eventsOf(shipment.id), ['dispatched', 'delivered']);
    const [[order]] = await pool.query('SELECT dispatched_at, delivered_at FROM orders WHERE id = ?', [orderId]);
    assert.ok(order.dispatched_at && order.delivered_at);
});

test('annulling a dispatched order closes its shipment and gives the stock back once', async () => {
    const carrierId = await seedCarrier();
    const { orderId, productId } = await packedDeliveryOrder(2);
    await salesService.dispatchOrder(orderId, { shipping_method: 'delivery', carrier_id: carrierId }, null);
    assert.deepEqual(await stockOf(productId), { quantity: 8, reserved: 0 });

    await salesService.transitionOrderStatus(orderId, 'cancelled', null);
    assert.equal((await shipmentsOf(orderId))[0].status, 'cancelled');
    assert.deepEqual(await stockOf(productId), { quantity: 10, reserved: 0 });
});

test('a lost shipment: no delivery, no second dispatch, and annulling does not bring the goods back', async () => {
    const carrierId = await seedCarrier();
    const { orderId, productId } = await packedDeliveryOrder(2);
    await salesService.dispatchOrder(orderId, { shipping_method: 'delivery', carrier_id: carrierId }, null);
    const [shipment] = await shipmentsOf(orderId);
    await shipmentService.addEvent(shipment.id, { status: 'lost', description: 'El transportista no lo encuentra' });

    await assert.rejects(
        () => salesService.deliverOrder(orderId, { recipient_name: 'Ana QA', recipient_dni: '30111222' }, null),
        (err) => err.statusCode === 409 && err.responseBody.error === 'shipment_closed_without_delivery'
    );
    await assert.rejects(
        () => salesService.dispatchOrder(orderId, { shipping_method: 'delivery', carrier_id: carrierId }, null),
        (err) => err.statusCode === 409 && err.responseBody.error === 'shipment_lost'
    );
    await assert.rejects(
        () => salesService.transitionOrderStatus(orderId, 'cancelled', null),
        (err) => err.statusCode === 409 && err.responseBody.error === 'shipment_lost'
    );
    assert.deepEqual(await stockOf(productId), { quantity: 8, reserved: 0 });
    const [[order]] = await pool.query('SELECT status FROM orders WHERE id = ?', [orderId]);
    assert.equal(order.status, 'dispatched');
});

test('ADR-032: a lost shipment is written off as a loss and the customer is credited the whole order once', async () => {
    const { default: lostShipment } = await import('../domains/shipping/LostShipmentUseCase.js');
    const carrierId = await seedCarrier();
    const { orderId, productId } = await packedDeliveryOrder(2);
    await salesService.dispatchOrder(orderId, { shipping_method: 'delivery', carrier_id: carrierId }, null);
    const [shipment] = await shipmentsOf(orderId);

    await assert.rejects(
        () => lostShipment.execute(shipment.id),
        (err) => err.statusCode === 409 && err.responseBody.error === 'shipment_not_lost'
    );
    await shipmentService.addEvent(shipment.id, { status: 'lost', description: 'El transportista no lo encuentra' });
    // AUD-020: the credit note corrects an invoice, so there has to be one.
    await assert.rejects(
        () => lostShipment.execute(shipment.id),
        (err) => err.statusCode === 409 && err.responseBody.error === 'invoice_required'
    );
    const invoice = await salesService.createInvoice(orderId, { invoice_type: 'B', point_of_sale: 95 }, null);
    // The online shop cannot turn a lost parcel into a delivered order.
    await assert.rejects(
        () => salesService.transitionOrderStatus(orderId, 'delivered', null, { external: true }),
        (err) => err.statusCode === 409 && err.responseBody.error === 'shipment_closed_without_delivery'
    );

    const result = await lostShipment.execute(shipment.id);
    // 2 units at 100 net + 21 %.
    assert.equal(result.total_amount, 242);
    assert.ok(result.credit_note_number);
    // The goods do not come back: stock stays as it left.
    assert.deepEqual(await stockOf(productId), { quantity: 8, reserved: 0 });
    const [[order]] = await pool.query('SELECT status FROM orders WHERE id = ?', [orderId]);
    assert.equal(order.status, 'returned');
    const [[ret]] = await pool.query('SELECT status, channel, total_amount FROM client_returns WHERE id = ?', [result.return_id]);
    assert.deepEqual({ ...ret, total_amount: Number(ret.total_amount) }, { status: 'approved', channel: 'lost_shipment', total_amount: 242 });
    const [damage] = await pool.query("SELECT quantity, to_location FROM inventory_movements WHERE reference_id = ? AND type = 'damage'", [result.return_id]);
    assert.equal(damage.reduce((sum, row) => sum + Number(row.quantity), 0), 2);
    assert.ok(damage.every((row) => !row.to_location));

    await assert.rejects(
        () => lostShipment.execute(shipment.id),
        (err) => err.statusCode === 409 && err.responseBody.error === 'shipment_loss_resolved'
    );
    const [notes] = await pool.query("SELECT id, invoice_id FROM credit_notes WHERE reference_type = 'return' AND reference_id = ?", [result.return_id]);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].invoice_id, invoice.id, 'the note corrects the invoice of the order');

    // ADR-035: written off as a loss, with the claim to the carrier followed until it closes.
    const claimOf = async () => (await shipmentService.getShipment(shipment.id)).carrier_claim_status;
    assert.equal(await claimOf(), 'open');
    assert.ok((await shipmentService.getShipments({ status: 'claims' })).some((row) => row.id === shipment.id));
    await assert.rejects(
        () => shipmentService.updateCarrierClaim(shipment.id, { status: 'recovered' }),
        (err) => err.statusCode === 400 && err.responseBody.error === 'claim_amount_required'
    );
    await shipmentService.updateCarrierClaim(shipment.id, { status: 'recovered', amount: 200, notes: 'Reclamo 123' });
    const claimed = await shipmentService.getShipment(shipment.id);
    assert.deepEqual([claimed.carrier_claim_status, Number(claimed.carrier_claim_amount), claimed.carrier_claim_notes], ['recovered', 200, 'Reclamo 123']);
    assert.ok(!(await shipmentService.getShipments({ status: 'claims' })).some((row) => row.id === shipment.id));
    // The claim only records: the stock and the ledger of the write-off stay as they were.
    assert.deepEqual(await stockOf(productId), { quantity: 8, reserved: 0 });
});

test('AUD-020: two write-offs of the same lost shipment at once credit the customer once', async () => {
    const { default: lostShipment } = await import('../domains/shipping/LostShipmentUseCase.js');
    const carrierId = await seedCarrier();
    const { orderId } = await packedDeliveryOrder(1);
    await salesService.dispatchOrder(orderId, { shipping_method: 'delivery', carrier_id: carrierId }, null);
    await salesService.createInvoice(orderId, { invoice_type: 'B', point_of_sale: 95 }, null);
    const [shipment] = await shipmentsOf(orderId);
    await shipmentService.addEvent(shipment.id, { status: 'lost', description: 'Sin rastro' });

    const results = await Promise.allSettled([lostShipment.execute(shipment.id), lostShipment.execute(shipment.id)]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const [returns] = await pool.query("SELECT id FROM client_returns WHERE order_id = ? AND status = 'approved'", [orderId]);
    assert.equal(returns.length, 1);
    const [notes] = await pool.query("SELECT id FROM credit_notes WHERE reference_type = 'return' AND reference_id = ?", [returns[0].id]);
    assert.equal(notes.length, 1);
});

test('a shipment that came back to the shop can go out again', async () => {
    const carrierId = await seedCarrier();
    const { orderId } = await packedDeliveryOrder();
    await salesService.dispatchOrder(orderId, { shipping_method: 'delivery', carrier_id: carrierId }, null);
    const [first] = await shipmentsOf(orderId);
    await shipmentService.addEvent(first.id, { status: 'returned_to_sender', description: 'Domicilio cerrado tres veces' });

    await salesService.dispatchOrder(orderId, { shipping_method: 'delivery', carrier_id: carrierId }, null);
    const all = await shipmentsOf(orderId);
    assert.deepEqual(all.map((row) => row.status).sort(), ['dispatched', 'returned_to_sender']);
});

test('an order with a return loaded cannot be annulled, and a return of an annulled order is not approved', async () => {
    const carrierId = await seedCarrier();
    const { orderId, productId } = await packedDeliveryOrder(2);
    await assert.rejects(
        () => returnsService.createReturn({ order_id: orderId, reason: 'Talle', items: [{ product_id: productId, quantity: 1 }] }),
        (err) => err.statusCode === 409 && err.responseBody.error === 'order_not_returnable'
    );
    await salesService.dispatchOrder(orderId, { shipping_method: 'delivery', carrier_id: carrierId }, null);
    const created = await returnsService.createReturn({ order_id: orderId, reason: 'Talle', items: [{ product_id: productId, quantity: 1 }] });

    await assert.rejects(
        () => salesService.transitionOrderStatus(orderId, 'cancelled', null),
        (err) => err.statusCode === 409 && err.responseBody.error === 'order_has_returns'
    );
    // Once the return is annulled the order can be annulled: stock comes back once.
    await returnsService.closeReturn(created.id, 'cancelled', 'Cargada por error');
    await salesService.transitionOrderStatus(orderId, 'cancelled', null);
    assert.deepEqual(await stockOf(productId), { quantity: 10, reserved: 0 });
});

test('a return belongs to the customer of its sale', async () => {
    const carrierId = await seedCarrier();
    const { orderId, productId } = await packedDeliveryOrder(1);
    await salesService.dispatchOrder(orderId, { shipping_method: 'delivery', carrier_id: carrierId }, null);
    const otherClient = crypto.randomUUID();
    await pool.query('INSERT INTO clients (id, name) VALUES (?, ?)', [otherClient, `Otro QA ${otherClient.slice(0, 8)}`]);
    await assert.rejects(
        () => returnsService.createReturn({ order_id: orderId, client_id: otherClient, reason: 'Talle', items: [{ product_id: productId, quantity: 1 }] }),
        (err) => err.statusCode === 409 && err.responseBody.error === 'return_client_mismatch'
    );
});
