import test from 'node:test';
import assert from 'node:assert/strict';

import * as controller from '../controllers/shippingController.js';
import shipmentService from '../domains/shipping/ShipmentService.js';

function run(handler, req = {}) {
    return new Promise((resolve, reject) => {
        let status = 200;
        const res = { status(code) { status = code; return this; }, json(body) { resolve({ status, body }); return this; } };
        handler({ params: {}, query: {}, body: {}, headers: {}, ip: '127.0.0.1', ...req }, res, (error) => (error ? reject(error) : resolve({ status })));
    });
}
function stub(t, name, fn) {
    const calls = [];
    const original = shipmentService[name];
    shipmentService[name] = async (...args) => { calls.push(args); return fn(...args); };
    t.after(() => { shipmentService[name] = original; });
    return calls;
}

test('shipping endpoints hand the request to the service with the user and answer its result', async (t) => {
    const carriers = stub(t, 'listCarriers', () => [{ id: 'c1' }]);
    const created = stub(t, 'createCarrier', () => ({ id: 'c2' }));
    const updated = stub(t, 'updateCarrier', () => ({ id: 'c2' }));
    const list = stub(t, 'getShipments', () => [{ id: 's1' }]);
    const detail = stub(t, 'getShipment', () => ({ id: 's1', events: [] }));
    const event = stub(t, 'addEvent', () => ({ success: true }));
    const user = { id: 'u1' };

    assert.deepEqual((await run(controller.getCarriers, { query: { all: 'true' } })).body, [{ id: 'c1' }]);
    assert.deepEqual(carriers[0], [{ includeInactive: true }]);
    assert.equal((await run(controller.createCarrier, { body: { name: 'Andreani' }, user })).status, 201);
    assert.deepEqual(created[0], [{ name: 'Andreani' }, 'u1', '127.0.0.1']);
    await run(controller.updateCarrier, { params: { id: 'c2' }, body: { name: 'OCA' }, user });
    assert.deepEqual(updated[0], ['c2', { name: 'OCA' }, 'u1', '127.0.0.1']);
    // The parsed query (numbers already converted) is the one used.
    await run(controller.getShipments, { query: { limit: '5' }, validatedQuery: { limit: 5 } });
    assert.deepEqual(list[0], [{ limit: 5 }]);
    assert.deepEqual((await run(controller.getShipment, { params: { id: 's1' } })).body, { id: 's1', events: [] });
    assert.deepEqual(detail[0], ['s1']);
    assert.equal((await run(controller.addShipmentEvent, { params: { id: 's1' }, body: { status: 'in_transit' } })).status, 201);
    assert.deepEqual(event[0], ['s1', { status: 'in_transit' }, null, '127.0.0.1']);
});