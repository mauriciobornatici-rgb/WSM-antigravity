import test from 'node:test';
import assert from 'node:assert/strict';
import { LostShipmentUseCase } from '../domains/shipping/LostShipmentUseCase.js';

// A fake database answering by the table each query reads.
function build({ shipment = { id: 's1', order_id: 'o1', status: 'lost' }, order = { id: 'o1', status: 'dispatched', invoice_id: 'i1', payment_method: 'cash' },
    creditSplits = [], lines = [{ product_id: 'p1', quantity: 2 }], returned = [], approveError = null, updateError = null,
    waiting = [], earlier = [] } = {}) {
    const calls = { created: [], approved: [], closed: [], writes: [], audit: [], committed: 0, rolledBack: 0, released: 0 };
    const connection = {
        beginTransaction: async () => {},
        query: async (sql, params) => {
            // The shipment row is read and locked on the connection that holds the operation.
            if (sql.includes('FROM shipments')) { calls.locked = /FOR UPDATE/.test(sql); return [shipment ? [shipment] : []]; }
            if (updateError && sql.includes('UPDATE orders')) throw updateError;
            calls.writes.push({ sql, params });
            return [[]];
        },
        commit: async () => { calls.committed += 1; },
        rollback: async () => { calls.rolledBack += 1; },
        release: () => { calls.released += 1; },
    };
    const db = {
        query: async (sql) => {
            if (sql.includes("status = 'pending'")) return [waiting];
            if (sql.includes("status = 'approved' AND channel")) return [earlier];
            if (sql.includes('FROM orders')) return [order ? [order] : []];
            if (sql.includes('FROM order_payments')) return [creditSplits];
            if (sql.includes('FROM client_return_items')) return [returned];
            if (sql.includes('FROM order_items')) return [lines];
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
    assert.match(calls.writes[1].params[1], /NC-1/);
    assert.equal(calls.audit[0].action, 'RESOLVE_LOST_SHIPMENT');
    assert.equal(calls.committed, 1);
    assert.equal(calls.released, 1);
    assert.equal(calls.locked, true);
    assert.deepEqual(result, { shipment_id: 's1', order_id: 'o1', return_id: 'r1', credit_note_id: 'cn1', credit_note_number: 'NC-1', total_amount: 242 });
});

test('only a lost shipment of a dispatched order is written off, and only once', async () => {
    await rejects(build({ shipment: null }).useCase.execute('s1'), 404, 'shipment_not_found');
    await rejects(build({ shipment: { id: 's1', order_id: 'o1', status: 'in_transit' } }).useCase.execute('s1'), 409, 'shipment_not_lost');
    await rejects(build({ order: null }).useCase.execute('s1'), 404, 'order_not_found');
    await rejects(build({ order: { id: 'o1', status: 'returned' } }).useCase.execute('s1'), 409, 'shipment_loss_resolved');
    await rejects(build({ order: { id: 'o1', status: 'cancelled' } }).useCase.execute('s1'), 409, 'order_not_dispatched');
});

test('a sale on account that was never invoiced has to be invoiced first', async () => {
    await rejects(build({ order: { id: 'o1', status: 'dispatched', invoice_id: null, payment_method: 'credit_account' } }).useCase.execute('s1'), 409, 'invoice_required');
    await rejects(build({ order: { id: 'o1', status: 'dispatched', invoice_id: null, payment_method: 'cash' }, creditSplits: [{}] }).useCase.execute('s1'), 409, 'invoice_required');
    // Paid in cash without an invoice: nothing is owed through the order.
    const { useCase, calls } = build({ order: { id: 'o1', status: 'dispatched', invoice_id: null, payment_method: 'cash' } });
    await useCase.execute('s1');
    assert.equal(calls.approved.length, 1);
});

test('a return waiting for its decision blocks the write-off, and so does an order the customer returned whole', async () => {
    const pending = build({ waiting: [{ id: 'r9' }] });
    await rejects(pending.useCase.execute('s1'), 409, 'return_pending');
    assert.equal(pending.calls.created.length, 0);
    assert.equal(pending.calls.rolledBack, 1);
    const whole = build({ returned: [{ product_id: 'p1', quantity: 2 }] });
    await rejects(whole.useCase.execute('s1'), 409, 'nothing_to_write_off');
    assert.equal(whole.calls.writes.length, 0);
});

test('a return that cannot be approved is annulled and the error surfaces', async () => {
    const { useCase, calls } = build({ approveError: new Error('approve failed') });
    await assert.rejects(useCase.execute('s1'), /approve failed/);
    assert.deepEqual(calls.closed, [{ id: 'r1', status: 'cancelled' }]);
    assert.equal(calls.writes.length, 0);
});

test('an attempt that stopped after the return only closes the order; a failed closing rolls back', async () => {
    const done = build({ returned: [{ product_id: 'p1', quantity: 2 }], earlier: [{ id: 'r0' }] });
    const result = await done.useCase.execute('s1');
    assert.equal(done.calls.created.length, 0);
    assert.equal(result.return_id, null);
    assert.equal(done.calls.writes[1].params[1], 'Dado de baja como pérdida.');

    const failing = build({ updateError: new Error('update failed') });
    await assert.rejects(failing.useCase.execute('s1'), /update failed/);
    assert.equal(failing.calls.rolledBack, 1);
    assert.equal(failing.calls.released, 1);
});
