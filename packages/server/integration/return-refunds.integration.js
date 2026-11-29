import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { closePool, pool, seedProduct } from './helpers/qaDb.js';
import { CreateOrderUseCase } from '../domains/sales/CreateOrderUseCase.js';
import { returnsService } from '../services/warranties.service.js';
import returnRefundService from '../domains/returns/ReturnRefundService.js';

const createOrder = new CreateOrderUseCase({ onStockChanged: async () => {} });

test.after(async () => {
    await closePool();
});

async function seedOpenRegister(cash = 1000) {
    const registerId = crypto.randomUUID();
    const shiftId = crypto.randomUUID();
    await pool.query("INSERT INTO cash_registers (id, name, status, current_shift_id) VALUES (?, ?, 'open', ?)", [registerId, `Caja QA ${registerId.slice(0, 8)}`, shiftId]);
    await pool.query("INSERT INTO cash_shifts (id, cash_register_id, opening_balance, expected_balance, status) VALUES (?, ?, ?, ?, 'open')", [shiftId, registerId, cash, cash]);
    return { registerId, shiftId };
}

async function closeRegister({ registerId, shiftId }) {
    await pool.query("UPDATE cash_shifts SET status = 'closed' WHERE id = ?", [shiftId]);
    await pool.query("UPDATE cash_registers SET status = 'closed', current_shift_id = NULL WHERE id = ?", [registerId]);
}

// A counter sale of 2 units at 100 net (121 final each) and the approved return of one of them.
async function approvedReturn({ clientId = null } = {}) {
    const productId = await seedProduct({ salePrice: 100, stock: [{ location: 'QA-A', quantity: 10 }] });
    const order = await createOrder.execute({
        external_source: 'pos',
        external_id: crypto.randomUUID(),
        client_id: clientId || undefined,
        items: [{ product_id: productId, quantity: 2 }],
    }, null);
    const created = await returnsService.createReturn({
        order_id: order.id,
        client_id: clientId || undefined,
        customer_name: 'Cliente QA',
        reason: 'Talle',
        items: [{ product_id: productId, quantity: 1 }],
    });
    const approved = await returnsService.approveReturn(created.id, null);
    assert.equal(approved.total_amount, 121);
    return created.id;
}

test('a cash refund leaves the drawer, shows in the shift and is posted once', async () => {
    const register = await seedOpenRegister(1000);
    try {
        const returnId = await approvedReturn();
        const refund = await returnRefundService.refundReturn(returnId, { method: 'cash', cash_register_id: register.registerId, idempotency_key: `k-${returnId}` });

        assert.equal(refund.amount, 121);
        assert.equal(refund.remaining_amount, 0);
        const [[shift]] = await pool.query('SELECT expected_balance FROM cash_shifts WHERE id = ?', [register.shiftId]);
        assert.equal(Number(shift.expected_balance), 879);
        const [[payment]] = await pool.query('SELECT type, payment_method, amount FROM shift_payments WHERE id = ?', [refund.shift_payment_id]);
        assert.deepEqual({ ...payment, amount: Number(payment.amount) }, { type: 'refund', payment_method: 'cash', amount: 121 });
        const [entries] = await pool.query("SELECT id FROM journal_entries WHERE reference_type = 'client_return_refund' AND reference_id = ?", [refund.id]);
        assert.equal(entries.length, 1);

        // The same request again answers the refund already recorded.
        const replay = await returnRefundService.refundReturn(returnId, { method: 'cash', cash_register_id: register.registerId, idempotency_key: `k-${returnId}` });
        assert.equal(replay.idempotent_replay, true);
        assert.equal(replay.id, refund.id);
        // And a new one finds nothing left.
        await assert.rejects(
            () => returnRefundService.refundReturn(returnId, { method: 'cash', cash_register_id: register.registerId }),
            (err) => err.statusCode === 409 && err.responseBody.error === 'return_fully_refunded'
        );
        const [[after]] = await pool.query('SELECT expected_balance FROM cash_shifts WHERE id = ?', [register.shiftId]);
        assert.equal(Number(after.expected_balance), 879);
    } finally {
        await closeRegister(register);
    }
});

test('partial refunds add up to the return and never beyond it', async () => {
    const returnId = await approvedReturn();
    const first = await returnRefundService.refundReturn(returnId, { method: 'transfer', amount: 100, reference: 'TRF-1' });
    assert.equal(first.remaining_amount, 21);
    await assert.rejects(
        () => returnRefundService.refundReturn(returnId, { method: 'transfer', amount: 21.01, reference: 'TRF-2' }),
        (err) => err.statusCode === 409 && err.responseBody.error === 'exceeds_return_balance'
    );
    const second = await returnRefundService.refundReturn(returnId, { method: 'transfer', reference: 'TRF-3' });
    assert.equal(second.amount, 21);
    const refunds = await returnRefundService.listRefunds(returnId);
    assert.equal(refunds.length, 2);
    const [returns] = await returnsService.getReturns({}).then((rows) => [rows.filter((row) => row.id === returnId)]);
    assert.equal(Number(returns[0].refunded_amount), 121);
});

test('two refunds of the same return at once pay it only once', async () => {
    const returnId = await approvedReturn();
    const results = await Promise.allSettled([
        returnRefundService.refundReturn(returnId, { method: 'transfer', reference: 'TRF-A' }),
        returnRefundService.refundReturn(returnId, { method: 'transfer', reference: 'TRF-B' }),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const [[sum]] = await pool.query('SELECT SUM(amount) AS total FROM client_return_refunds WHERE return_id = ?', [returnId]);
    assert.equal(Number(sum.total), 121);
});

test('a return that is not approved is not refunded', async () => {
    const productId = await seedProduct({ salePrice: 100, stock: [{ location: 'QA-A', quantity: 10 }] });
    const order = await createOrder.execute({ external_source: 'pos', external_id: crypto.randomUUID(), items: [{ product_id: productId, quantity: 1 }] }, null);
    const created = await returnsService.createReturn({ order_id: order.id, customer_name: 'Cliente QA', reason: 'Talle', items: [{ product_id: productId, quantity: 1 }] });
    await assert.rejects(
        () => returnRefundService.refundReturn(created.id, { method: 'transfer', reference: 'TRF' }),
        (err) => err.statusCode === 409 && err.responseBody.error === 'return_not_approved'
    );
});

test('cash refund without enough cash in the drawer changes nothing', async () => {
    const register = await seedOpenRegister(50);
    try {
        const returnId = await approvedReturn();
        await assert.rejects(
            () => returnRefundService.refundReturn(returnId, { method: 'cash', cash_register_id: register.registerId }),
            (err) => err.statusCode === 409 && err.responseBody.error === 'insufficient_cash'
        );
        assert.equal((await returnRefundService.listRefunds(returnId)).length, 0);
    } finally {
        await closeRegister(register);
    }
});

test('a customer who owes gets no money back: the note only lowered the debt', async () => {
    const clientId = crypto.randomUUID();
    await pool.query('INSERT INTO clients (id, name) VALUES (?, ?)', [clientId, `Cliente QA ${clientId.slice(0, 8)}`]);
    // An unpaid invoice of 500 on the account: after the note of 121 the customer still owes 379.
    await pool.query(
        `INSERT INTO invoices (id, client_id, client_name, invoice_type, point_of_sale, invoice_number, net_amount, vat_amount, total_amount, status)
         VALUES (?, ?, 'Cliente QA', 'B', 99, FLOOR(RAND() * 1000000000), 413.22, 86.78, 500, 'issued')`,
        [crypto.randomUUID(), clientId]
    );
    const returnId = await approvedReturn({ clientId });
    await assert.rejects(
        () => returnRefundService.refundReturn(returnId, { method: 'transfer', reference: 'TRF' }),
        (err) => err.statusCode === 409 && err.responseBody.error === 'exceeds_client_credit'
    );
});

test('a customer holding credit is refunded up to that credit and the account goes back to zero', async () => {
    const clientId = crypto.randomUUID();
    await pool.query('INSERT INTO clients (id, name) VALUES (?, ?)', [clientId, `Cliente QA ${clientId.slice(0, 8)}`]);
    const returnId = await approvedReturn({ clientId });
    const refund = await returnRefundService.refundReturn(returnId, { method: 'transfer', reference: 'TRF' });
    assert.equal(refund.amount, 121);
    const { default: clientService } = await import('../services/client.service.js');
    const client = await clientService.getClientById(clientId);
    assert.equal(client.current_account_balance, 0);
});
