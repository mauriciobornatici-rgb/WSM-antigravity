import test from 'node:test';
import assert from 'node:assert/strict';
import { LostShipmentUseCase } from '../domains/shipping/LostShipmentUseCase.js';

// A fake database answering by the table each query reads.
function build({ shipment = { id: 's1', order_id: 'o1', status: 'lost' }, order = { id: 'o1', status: 'dispatched', invoice_id: 'i1', payment_method: 'cash' },
    lines = [{ product_id: 'p1', quantity: 2 }], returned = [], approveError = null, updateError = null,
    waiting = [], lockFree = true, closed = 1 } = {}) {
    const calls = { created: [], approved: [], closed: [], writes: [], audit: [], committed: 0, rolledBack: 0, released: 0 };
    const connection = {
        beginTransaction: async () => {},
        query: async (sql, params) => {
            // The operation holds a lock by name while it runs.
            if (sql.includes('GET_LOCK')) { calls.locked = params[0]; return [[{ acquired: lockFree ? 1 : 0 }]]; }
            if (sql.includes('RELEASE_LOCK')) { calls.unlocked = true; return [[]]; }
            if (updateError && sql.includes('UPDATE orders')) throw updateError;
            calls.writes.push({ sql, params });
            return [{ affectedRows: sql.includes('UPDATE orders') ? closed : 1 }];
        },
        commit: async () => { calls.committed += 1; },
        rollback: async () => { calls.rolledBack += 1; },
        release: () => { calls.released += 1; },
    };
    const db = {
        query: async (sql) => {
            if (sql.includes('FROM shipments')) return [shipment ? [shipment] : []];
            if (sql.includes("status = 'pending'")) return [waiting];
            if (sql.includes('FROM orders')) return [order ? [order] : []];
            if (sql.includes('FROM client_return_items')) return [returned];
            if (sql.includes('JOIN invoice_items')) return [lines];
            throw new Error(`unexpected query: ${sql}`);
        },
        getConnection: async () => connection,
    };
    const returns = {
        createReturn: async (data, options) => { calls.created.push({ data, options }); return { id: 'r1' }; },
        approveReturn: async (id) => {
            if (approveError) throw approveError;
            calls.approved.push(id);
            return { credit_note_id: 'cn1', credit_note_number: 'NC-1', total_amount: 242 };
        },
        closeReturn: async (id, status) => { calls.closed.push({ id, status }); },
    };
    const audit = { log: async (entry) => { calls.audit.push(entry); } };
    return { useCase: new LostShipmentUseCase({ db, returns, audit }), calls };
}

const rejects = (promise, status, error) => assert.rejects(promise, (err) => err.statusCode === status && err.responseBody.error === error);

test('a lost shipment becomes a return of everything left, as a loss, with the shipping, and the order ends returned', async () => {
    const { useCase, calls } = build({ lines: [{ product_id: 'p1', quantity: 2 }, { product_id: 'p2', quantity: 1 }], returned: [{ product_id: 'p2', quantity: 1 }] });
    const result = await useCase.execute('s1', { userId: 'u1', ipAddress: '::1' });

    assert.deepEqual(calls.created[0].data.items, [{ product_id: 'p1', quantity: 2, condition_status: 'loss', reason_code: 'other', item_condition: 'damaged' }]);
    assert.equal(calls.created[0].data.channel, 'lost_shipment');
    assert.equal(calls.created[0].data.refund_shipping, true);
    assert.deepEqual(calls.approved, ['r1']);
    assert.match(calls.writes[0].sql, /UPDATE orders SET status = 'returned'/);
    // The claim to the carrier is opened (only if there was none) before the event is logged.
    assert.match(calls.writes[1].sql, /UPDATE shipments SET carrier_claim_status = 'open'.*carrier_claim_status IS NULL/);
    assert.deepEqual(calls.writes[1].params, ['u1', 's1']);
    assert.match(calls.writes[2].params[1], /NC-1/);
    assert.equal(calls.audit[0].action, 'RESOLVE_LOST_SHIPMENT');
    assert.equal(calls.committed, 1);
    assert.equal(calls.released, 1);
    assert.equal(calls.locked, 'lost_shipment:s1');
    assert.equal(calls.unlocked, true);
    assert.deepEqual(result, { shipment_id: 's1', order_id: 'o1', return_id: 'r1', credit_note_id: 'cn1', credit_note_number: 'NC-1', total_amount: 242 });
});

test('only a lost shipment of a dispatched order is written off, and only once', async () => {
    await rejects(build({ shipment: null }).useCase.execute('s1'), 404, 'shipment_not_found');
    await rejects(build({ shipment: { id: 's1', order_id: 'o1', status: 'in_transit' } }).useCase.execute('s1'), 409, 'shipment_not_lost');
    await rejects(build({ order: null }).useCase.execute('s1'), 404, 'order_not_found');
    await rejects(build({ order: { id: 'o1', status: 'returned' } }).useCase.execute('s1'), 409, 'shipment_loss_resolved');
    await rejects(build({ order: { id: 'o1', status: 'cancelled' } }).useCase.execute('s1'), 409, 'order_not_dispatched');
});

test('an order that was never invoiced has to be invoiced first, however it was paid', async () => {
    for (const payment_method of ['credit_account', 'cash', 'transfer']) {
        const { useCase, calls } = build({ order: { id: 'o1', status: 'dispatched', invoice_id: null, payment_method } });
        await rejects(useCase.execute('s1'), 409, 'invoice_required');
        assert.equal(calls.created.length, 0);
    }
});

test('two write-offs at once: the second is told to wait; an order that changed meanwhile is not logged as written off', async () => {
    const busy = build({ lockFree: false });
    await rejects(busy.useCase.execute('s1'), 409, 'busy');
    assert.equal(busy.calls.created.length, 0);
    const changed = build({ closed: 0 });
    await rejects(changed.useCase.execute('s1'), 409, 'order_changed');
    assert.equal(changed.calls.audit.length, 0);
    assert.equal(changed.calls.rolledBack, 1);
});

test('a return waiting for its decision blocks the write-off', async () => {
    const pending = build({ waiting: [{ id: 'r9' }] });
    await rejects(pending.useCase.execute('s1'), 409, 'return_pending');
    assert.equal(pending.calls.created.length, 0);
    assert.equal(pending.calls.rolledBack, 1);
});

test('a return that cannot be approved is annulled and the error surfaces', async () => {
    const { useCase, calls } = build({ approveError: new Error('approve failed') });
    await assert.rejects(useCase.execute('s1'), /approve failed/);
    assert.deepEqual(calls.closed, [{ id: 'r1', status: 'cancelled' }]);
    assert.equal(calls.writes.length, 0);
});

test('an attempt that stopped after the return only closes the order; a failed closing rolls back', async () => {
    // Also the order the customer had already returned whole: nothing to credit, only to close.
    const done = build({ returned: [{ product_id: 'p1', quantity: 2 }] });
    const result = await done.useCase.execute('s1');
    assert.equal(done.calls.created.length, 0);
    assert.equal(result.return_id, null);
    assert.equal(done.calls.writes[2].params[1], 'Dado de baja como pérdida.');

    const failing = build({ updateError: new Error('update failed') });
    await assert.rejects(failing.useCase.execute('s1'), /update failed/);
    assert.equal(failing.calls.rolledBack, 1);
    assert.equal(failing.calls.released, 1);
});
