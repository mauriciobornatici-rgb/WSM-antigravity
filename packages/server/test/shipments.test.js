import test from 'node:test';
import assert from 'node:assert/strict';

import { ShipmentService } from '../domains/shipping/ShipmentService.js';

// Plan integral, etapa 2: shipments traced with their carrier.

function connectionWith(answer) {
    const calls = [];
    const connection = {
        calls,
        query: async (sql, params = []) => {
            const statement = String(sql).replace(/\s+/g, ' ').trim();
            calls.push({ statement, params });
            return answer(statement, params);
        },
        beginTransaction: async () => { calls.push({ statement: 'BEGIN' }); },
        commit: async () => { calls.push({ statement: 'COMMIT' }); },
        rollback: async () => { calls.push({ statement: 'ROLLBACK' }); },
        release: () => {},
    };
    return connection;
}
const serviceWith = (connection, audits = []) => new ShipmentService({
    db: { query: connection.query, getConnection: async () => connection },
    audit: { log: async (entry) => { audits.push(entry); } },
});
const order = { id: 'o1', customer_name: 'Ana', shipping_address: 'Calle 1' };

test('a delivery needs an active carrier and a destination, and never a second shipment in progress', async () => {
    const state = { carrier: { id: 'c1', name: 'Andreani', active: 1 }, open: [] };
    const connection = connectionWith((statement) => {
        if (statement.includes('FROM carriers')) return [state.carrier ? [state.carrier] : []];
        if (statement.includes('FROM shipments')) return [state.open];
        return [[]];
    });
    const service = serviceWith(connection);
    const refused = (data, error, orderRow = order) => assert.rejects(
        () => service.createForDispatch(connection, { order: orderRow, data, userId: 'u' }),
        (err) => err.responseBody?.error === error
    );
    await refused({}, 'carrier_required');
    state.carrier = null;
    await refused({ carrier_id: 'c1' }, 'carrier_not_found');
    state.carrier = { id: 'c1', name: 'Andreani', active: 0 };
    await refused({ carrier_id: 'c1' }, 'carrier_not_found');
    state.carrier = { id: 'c1', name: 'Andreani', active: 1 };
    await refused({ carrier_id: 'c1' }, 'shipping_address_required', { id: 'o1' });
    state.open = [{ id: 's0', status: 'in_transit' }];
    await refused({ carrier_id: 'c1' }, 'shipment_in_progress');
    state.open = [{ id: 's0', status: 'lost' }];
    await refused({ carrier_id: 'c1' }, 'shipment_lost');
    // A closed shipment (back at the shop) does not block a new one.
    state.open = [{ id: 's0', status: 'returned_to_sender' }];
    await refused({ carrier_id: 'c1', estimated_delivery: 'mañana' }, 'invalid_date');

    state.open = [];
    const created = await service.createForDispatch(connection, {
        order, userId: 'u',
        data: { carrier_id: 'c1', tracking_number: ' TRK-9 ', city: 'Rosario', province: 'Santa Fe', postal_code: '2000', packages: 2, estimated_delivery: '2026-12-05' },
    });
    assert.equal(created.carrier_name, 'Andreani');
    const insert = connection.calls.find(({ statement }) => statement.startsWith('INSERT INTO shipments'));
    // order, carrier, tracking, recipient (from the order), address (from the order), place, packages, ETA, who.
    assert.deepEqual(insert.params.slice(1), ['o1', 'c1', 'Andreani', 'TRK-9', 'Ana', null, null, 'Calle 1', 'Rosario', 'Santa Fe', '2000', 2, new Date('2026-12-05T00:00:00'), 'u', null, 'u']);
    const event = connection.calls.find(({ statement }) => statement.startsWith('INSERT INTO shipment_events'));
    assert.deepEqual([event.params[1], event.params[2], event.params[6]], [created.id, 'dispatched', 'system']);
});

test('delivering the order ends its shipment with who received it; without a shipment nothing happens', async () => {
    let rows = [{ id: 's1' }];
    const connection = connectionWith((statement) => (statement.startsWith('SELECT id FROM shipments') ? [rows] : [[]]));
    const service = serviceWith(connection);
    assert.equal(await service.markDelivered(connection, { orderId: 'o1', data: { recipient_name: 'Luis', recipient_dni: '30', delivery_notes: 'Portería' }, userId: 'u' }), 's1');
    const update = connection.calls.find(({ statement }) => statement.startsWith('UPDATE shipments'));
    assert.deepEqual(update.params, ['Luis', '30', 's1']);
    const event = connection.calls.find(({ statement }) => statement.startsWith('INSERT INTO shipment_events'));
    assert.equal(event.params[2], 'delivered');
    assert.match(event.params[4], /Recibió Luis\. Portería/);
    rows = [];
    assert.equal(await service.markDelivered(connection, { orderId: 'o2', data: {}, userId: 'u' }), null);
    // The last shipment says it never arrived: the order cannot say delivered.
    const closed = connectionWith((statement) => {
        if (statement.startsWith('SELECT id FROM shipments')) return [[]];
        if (statement.startsWith('SELECT id, status FROM shipments')) return [[{ id: 's9', status: 'lost' }]];
        return [[]];
    });
    await assert.rejects(() => serviceWith(closed).markDelivered(closed, { orderId: 'o3', data: {}, userId: 'u' }), (err) => err.statusCode === 409 && err.responseBody.error === 'shipment_closed_without_delivery');
});

test('news of a shipment: only on its way, never the delivery itself, and audited', async () => {
    let shipment = { id: 's1', status: 'dispatched', order_id: 'o1' };
    const connection = connectionWith((statement) => (statement.startsWith('SELECT id, status, order_id FROM shipments') ? [shipment ? [shipment] : []] : [[]]));
    const audits = [];
    const service = serviceWith(connection, audits);
    const result = await service.addEvent('s1', { status: 'delivery_failed', description: 'No había nadie', location: 'Rosario', estimated_delivery: '2026-12-07' }, 'u');
    assert.deepEqual(result, { success: true, shipment_id: 's1', status: 'delivery_failed' });
    assert.deepEqual(connection.calls.find(({ statement }) => statement.startsWith('UPDATE shipments')).params, ['delivery_failed', new Date('2026-12-07T00:00:00'), 's1']);
    assert.equal(audits[0].action, 'SHIPMENT_EVENT');
    assert.ok(connection.calls.some(({ statement }) => statement === 'COMMIT'));

    await assert.rejects(() => service.addEvent('s1', { status: 'in_transit', occurred_at: new Date(Date.now() + 3600 * 1000).toISOString() }, 'u'), (err) => err.statusCode === 400 && err.responseBody.error === 'invalid_date');
    await assert.rejects(() => service.addEvent('s1', { status: 'delivered' }, 'u'), (err) => err.statusCode === 400 && err.responseBody.error === 'invalid_shipment_status');
    shipment = { id: 's1', status: 'delivered' };
    await assert.rejects(() => service.addEvent('s1', { status: 'in_transit' }, 'u'), (err) => err.statusCode === 409 && err.responseBody.error === 'shipment_closed');
    shipment = null;
    await assert.rejects(() => service.addEvent('s1', { status: 'in_transit' }, 'u'), (err) => err.statusCode === 404);
    assert.ok(connection.calls.some(({ statement }) => statement === 'ROLLBACK'));
});

test('shipments are listed with filters, flagged when overdue and linked to the carrier tracking page', async () => {
    const row = { id: 's1', tracking_code: 'A B/1', tracking_url_template: 'https://carrier.example/track?c={code}', overdue: 1, status: 'in_transit' };
    const connection = connectionWith((statement) => {
        if (statement.includes('FROM shipment_events')) return [[{ id: 'e1', status: 'dispatched' }]];
        if (statement.includes('WHERE s.id = ?')) return [[row]];
        return [[row, { id: 's2', tracking_code: null, tracking_url_template: 'https://x/{code}', overdue: 0 }]];
    });
    const service = serviceWith(connection);
    const list = await service.getShipments({ status: 'overdue', carrier_id: 'c1', order_id: 'o1', direction: 'outbound', limit: 9999, page: 2 });
    assert.deepEqual(list.map(({ id, overdue, tracking_url }) => [id, overdue, tracking_url]), [
        ['s1', true, 'https://carrier.example/track?c=A%20B%2F1'], ['s2', false, null],
    ]);
    assert.equal('tracking_url_template' in list[0], false);
    const listCall = connection.calls[0];
    assert.match(listCall.statement, /estimated_delivery < CURDATE\(\).*s\.carrier_id = \?.*s\.order_id = \?.*s\.direction = \?/);
    assert.deepEqual(listCall.params, ['c1', 'o1', 'outbound', 500, 500]);
    await service.getShipments({ status: 'open' });
    await service.getShipments({ status: 'delivered' });
    assert.deepEqual(connection.calls.at(-1).params, ['delivered', 100, 0]);

    const detail = await service.getShipment('s1');
    assert.equal(detail.events.length, 1);
});

test('the claims filter lists only the claims to the carrier still open', async () => {
    const connection = connectionWith(() => [[]]);
    await serviceWith(connection).getShipments({ status: 'claims' });
    assert.match(connection.calls[0].statement, /s\.carrier_claim_status = 'open'/);
    assert.deepEqual(connection.calls[0].params, [100, 0]);
});

test('the claim to the carrier: only for a lost shipment with a claim; recovering needs the amount; it is audited', async () => {
    const state = { shipment: { id: 's1', status: 'lost', carrier_claim_status: 'open' } };
    const connection = connectionWith((statement) => (statement.startsWith('SELECT id, status, carrier_claim_status') ? [state.shipment ? [state.shipment] : []] : [[]]));
    const audits = [];
    const service = serviceWith(connection, audits);
    const refused = (data, status, error) => assert.rejects(
        () => service.updateCarrierClaim('s1', data, 'u1', '::1'),
        (err) => err.statusCode === status && err.responseBody.error === error
    );

    state.shipment = null;
    await refused({ status: 'dismissed' }, 404, 'shipment_not_found');
    state.shipment = { id: 's1', status: 'in_transit', carrier_claim_status: 'open' };
    await refused({ status: 'dismissed' }, 409, 'no_carrier_claim');
    state.shipment = { id: 's1', status: 'lost', carrier_claim_status: null };
    await refused({ status: 'dismissed' }, 409, 'no_carrier_claim');
    state.shipment = { id: 's1', status: 'lost', carrier_claim_status: 'open' };
    await refused({ status: 'recovered' }, 400, 'claim_amount_required');
    await refused({ status: 'recovered', amount: 0 }, 400, 'claim_amount_required');
    assert.equal(connection.calls.some(({ statement }) => statement.startsWith('UPDATE shipments')), false);
    assert.equal(audits.length, 0);

    const recovered = await service.updateCarrierClaim('s1', { status: 'recovered', amount: 1500, notes: ' Pagó por transferencia ' }, 'u1', '::1');
    assert.deepEqual(recovered, { success: true, shipment_id: 's1', carrier_claim_status: 'recovered', carrier_claim_amount: 1500 });
    const update = connection.calls.find(({ statement }) => statement.startsWith('UPDATE shipments'));
    assert.deepEqual(update.params, ['recovered', 1500, 'Pagó por transferencia', 'u1', 's1']);
    assert.ok(connection.calls.some(({ statement }) => statement.startsWith('INSERT INTO shipment_events')));
    assert.equal(audits[0].action, 'CARRIER_CLAIM');
    assert.deepEqual(audits[0].new_values, { carrier_claim_status: 'recovered', carrier_claim_amount: 1500 });

    // Closing it without collecting keeps no amount, even if one was sent.
    const dismissed = await service.updateCarrierClaim('s1', { status: 'dismissed', amount: 99 }, 'u1', '::1');
    assert.equal(dismissed.carrier_claim_amount, null);
    const second = connection.calls.filter(({ statement }) => statement.startsWith('UPDATE shipments')).at(-1);
    assert.deepEqual(second.params, ['dismissed', null, null, 'u1', 's1']);
    assert.ok(connection.calls.some(({ statement }) => statement === 'ROLLBACK'));
    assert.equal(connection.calls.filter(({ statement }) => statement === 'COMMIT').length, 2);
});

test('a missing shipment is a 404', async () => {
    const service = serviceWith(connectionWith(() => [[]]));
    await assert.rejects(() => service.getShipment('nope'), (err) => err.statusCode === 404 && err.responseBody.error === 'shipment_not_found');
});

test('carriers: listed, created and updated; a repeated name is refused', async () => {
    let fail = null;
    let exists = true;
    const connection = connectionWith((statement) => {
        if (fail && (statement.startsWith('INSERT INTO carriers') || statement.startsWith('UPDATE carriers'))) throw fail;
        if (statement.startsWith('SELECT id FROM carriers')) return [exists ? [{ id: 'c1' }] : []];
        return [[{ id: 'c1', name: 'Andreani' }]];
    });
    const audits = [];
    const service = serviceWith(connection, audits);
    await service.listCarriers();
    await service.listCarriers({ includeInactive: true });
    assert.match(connection.calls[0].statement, /WHERE active = 1/);
    assert.doesNotMatch(connection.calls[1].statement, /WHERE active/);

    const created = await service.createCarrier({ name: ' Andreani ', tracking_url_template: '', phone: '  ', active: undefined }, 'u');
    assert.deepEqual([created.name, created.tracking_url_template, created.phone, created.active], ['Andreani', null, null, 1]);
    const updated = await service.updateCarrier('c1', { name: 'Andreani', active: false }, 'u');
    assert.equal(updated.active, 0);
    assert.deepEqual(audits.map((entry) => entry.action), ['CREATE_CARRIER', 'UPDATE_CARRIER']);

    fail = Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
    await assert.rejects(() => service.createCarrier({ name: 'Andreani' }), (err) => err.statusCode === 409 && err.responseBody.error === 'duplicate_carrier');
    await assert.rejects(() => service.updateCarrier('c1', { name: 'Andreani' }), (err) => err.statusCode === 409);
    fail = new Error('down');
    await assert.rejects(() => service.createCarrier({ name: 'X1' }), /down/);
    exists = false;
    await assert.rejects(() => service.updateCarrier('zz', { name: 'X1' }), (err) => err.statusCode === 404);
});

test('a pickup cannot leave a shipment on its way; a lost shipment blocks cancelling a delivery', async () => {
    let last = null;
    const connection = connectionWith((statement) => (statement.startsWith('SELECT id, status FROM shipments') ? [last ? [last] : []] : [[]]));
    const service = serviceWith(connection);
    await service.assertNoOpenShipment(connection, 'o1');
    last = { id: 's1', status: 'delivered' };
    await service.assertNoOpenShipment(connection, 'o1');
    last = { id: 's1', status: 'in_transit' };
    await assert.rejects(() => service.assertNoOpenShipment(connection, 'o1'), (err) => err.statusCode === 409 && err.responseBody.error === 'shipment_in_progress');

    // Only deliveries are looked at.
    const before = connection.calls.length;
    await service.assertOrderCancellable(connection, { id: 'o1', shipping_method: 'pickup' });
    assert.equal(connection.calls.length, before);
    await service.assertOrderCancellable(connection, { id: 'o1', shipping_method: 'delivery' });
    last = { id: 's1', status: 'lost' };
    await assert.rejects(() => service.assertOrderCancellable(connection, { id: 'o1', shipping_method: 'delivery' }), (err) => err.statusCode === 409 && err.responseBody.error === 'shipment_lost');
});

test('the shipment follows the order status: dispatch creates it, delivery ends it, cancelling closes it', async () => {
    let last = null;
    const connection = connectionWith((statement) => (statement.startsWith('SELECT id, status FROM shipments') ? [last ? [last] : []] : [[]]));
    const service = serviceWith(connection);
    const delivery = { id: 'o1', shipping_method: 'delivery', customer_name: 'Ana', shipping_address: 'Calle 1' };
    const sync = (nextStatus, orderRow = delivery) => service.syncWithOrderStatus(connection, { order: orderRow, nextStatus, userId: 'u', source: 'tiendanube' });
    const statements = () => connection.calls.map(({ statement }) => statement);

    // Not a delivery, or a status that does not concern the shipment: no query at all.
    assert.equal(await sync('dispatched', { id: 'o1', shipping_method: 'pickup' }), null);
    assert.equal(await sync('picking'), null);
    assert.equal(connection.calls.length, 0);

    // Dispatched with no shipment open: one is created without carrier, the order is stamped and the event says its source.
    const created = await sync('dispatched');
    assert.ok(created);
    assert.ok(statements().some((s) => s.startsWith('INSERT INTO shipments') && s.includes("'dispatched'")));
    assert.ok(statements().some((s) => s.startsWith('UPDATE orders SET dispatched_at')));
    const event = connection.calls.find(({ statement }) => statement.startsWith('INSERT INTO shipment_events'));
    assert.deepEqual([event.params[1], event.params[2], event.params[6]], [created, 'dispatched', 'tiendanube']);

    // Already on its way: nothing new.
    last = { id: 's1', status: 'in_transit' };
    connection.calls.length = 0;
    assert.equal(await sync('dispatched'), 's1');
    assert.ok(!statements().some((s) => s.startsWith('INSERT INTO shipments')));

    // Delivered or completed: the open shipment ends and the order is stamped.
    for (const status of ['delivered', 'completed']) {
        connection.calls.length = 0;
        assert.equal(await sync(status), 's1');
        assert.ok(statements().some((s) => s.startsWith("UPDATE shipments SET status = 'delivered'")));
        assert.ok(statements().some((s) => s.startsWith('UPDATE orders SET delivered_at')));
    }

    // Cancelled: the open shipment is cancelled with its event.
    connection.calls.length = 0;
    assert.equal(await sync('cancelled'), 's1');
    assert.ok(statements().some((s) => s.startsWith("UPDATE shipments SET status = 'cancelled'")));
    assert.equal(connection.calls.find(({ statement }) => statement.startsWith('INSERT INTO shipment_events')).params[2], 'cancelled');

    // Nothing open (already delivered): delivery or cancelling change nothing.
    last = { id: 's1', status: 'delivered' };
    connection.calls.length = 0;
    assert.equal(await sync('cancelled'), null);
    assert.equal(await sync('delivered'), null);
    assert.ok(!statements().some((s) => s.startsWith('UPDATE') || s.startsWith('INSERT')));
});