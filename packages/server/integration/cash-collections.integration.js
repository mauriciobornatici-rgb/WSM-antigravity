import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { closePool, closeRegister, pool, seedClientWithInvoice, seedOpenRegister, seedProduct } from './helpers/qaDb.js';
import financeService from '../services/finance.service.js';
import salesService from '../services/sales.service.js';
import cashRegisterService from '../services/cashRegister.service.js';
import { CreateOrderUseCase } from '../domains/sales/CreateOrderUseCase.js';
import { PosCheckoutUseCase } from '../domains/sales/PosCheckoutUseCase.js';

const createOrderUseCase = new CreateOrderUseCase({ onStockChanged: async () => {} });
const posCheckout = new PosCheckoutUseCase({ createOrderUseCase });

test.after(async () => {
    await closePool();
});

// ADR-037: every collection in cash needs an open register and stays in its shift.
const OPENING = 1000;

async function shiftLines(shiftId) {
    const [rows] = await pool.query(
        'SELECT order_id, payment_method, type, amount FROM shift_payments WHERE shift_id = ? ORDER BY created_at, id',
        [shiftId]
    );
    return rows.map((row) => ({ ...row, amount: Number(row.amount) }));
}

async function expectedBalanceOf(shiftId) {
    const [[row]] = await pool.query('SELECT expected_balance FROM cash_shifts WHERE id = ?', [shiftId]);
    return Number(row.expected_balance);
}

async function collectionRecordsOf(invoiceId) {
    const [[{ transactions }]] = await pool.query("SELECT COUNT(*) AS transactions FROM transactions WHERE reference_id = ? AND type = 'sale'", [invoiceId]);
    const [[{ entries }]] = await pool.query("SELECT COUNT(*) AS entries FROM journal_entries WHERE reference_type = 'invoice' AND reference_id = ?", [invoiceId]);
    return { transactions: Number(transactions), entries: Number(entries) };
}

test('a cash collection of an invoice stays in the open shift and the count closes with no difference', async (t) => {
    const register = await seedOpenRegister(OPENING);
    t.after(() => closeRegister(register));
    const { invoiceId } = await seedClientWithInvoice({ total: 1210, vat: 210 });

    await financeService.registerInvoicePayments(invoiceId, { payments: [{ method: 'cash', amount: 300 }], cash_register_id: register.registerId }, null);

    assert.deepEqual(await shiftLines(register.shiftId), [{ order_id: null, payment_method: 'cash', type: 'collection', amount: 300 }]);
    assert.equal(await expectedBalanceOf(register.shiftId), OPENING + 300);

    const closed = await cashRegisterService.closeShift(register.shiftId, { actualBalance: OPENING + 300, closedBy: null });
    assert.equal(closed.difference, 0);
    const [entries] = await pool.query("SELECT id FROM journal_entries WHERE reference_type = 'cash_shift_close' AND reference_id = ?", [register.shiftId]);
    assert.equal(entries.length, 0, 'nothing to adjust: the cash counted is the cash expected');
});

test('with no open shift in the register the cash collection is refused and nothing of it stays', async (t) => {
    const closedRegister = await seedOpenRegister(OPENING);
    await closeRegister(closedRegister);
    const neverOpened = crypto.randomUUID();
    await pool.query('INSERT INTO cash_registers (id, name) VALUES (?, ?)', [neverOpened, `Caja QA ${neverOpened.slice(0, 8)}`]);
    const { invoiceId } = await seedClientWithInvoice({ total: 500, vat: 0 });
    const refused = (error) => error.statusCode === 409 && error.errorCode === 'no_open_cash_register';

    await assert.rejects(
        () => financeService.registerInvoicePayments(invoiceId, { payments: [{ method: 'cash', amount: 100 }], cash_register_id: closedRegister.registerId }, null),
        refused
    );
    await assert.rejects(
        () => financeService.registerInvoicePayments(invoiceId, { payments: [{ method: 'cash', amount: 100 }], cash_register_id: neverOpened }, null),
        refused
    );

    // The transaction and the entry written before the check were rolled back.
    assert.deepEqual(await collectionRecordsOf(invoiceId), { transactions: 0, entries: 0 });
    assert.deepEqual(await shiftLines(closedRegister.shiftId), []);
    const [[invoice]] = await pool.query('SELECT payment_status FROM invoices WHERE id = ?', [invoiceId]);
    assert.notEqual(invoice.payment_status, 'paid');
});

test('a transfer collection does not touch the shift', async (t) => {
    const register = await seedOpenRegister(OPENING);
    t.after(() => closeRegister(register));
    const { invoiceId } = await seedClientWithInvoice({ total: 1210, vat: 210 });

    await financeService.registerInvoicePayments(invoiceId, { payments: [{ method: 'transfer', amount: 400 }], cash_register_id: register.registerId }, null);

    assert.deepEqual(await shiftLines(register.shiftId), []);
    assert.equal(await expectedBalanceOf(register.shiftId), OPENING);
    assert.deepEqual(await collectionRecordsOf(invoiceId), { transactions: 1, entries: 1 });
    // And it needs no register at all.
    const other = await seedClientWithInvoice({ total: 100, vat: 0 });
    await financeService.registerInvoicePayments(other.invoiceId, { payments: [{ method: 'transfer', amount: 100 }] }, null);
    assert.deepEqual(await collectionRecordsOf(other.invoiceId), { transactions: 1, entries: 1 });
});

test('a collection on account with several allocations leaves one cash line per document', async (t) => {
    const register = await seedOpenRegister(OPENING);
    t.after(() => closeRegister(register));
    const first = await seedClientWithInvoice({ total: 1210, vat: 210 });
    const second = await seedClientWithInvoice({ total: 605, vat: 105 });
    // One client owning both invoices.
    await pool.query('UPDATE invoices SET client_id = ? WHERE id = ?', [first.clientId, second.invoiceId]);

    await financeService.registerBulkInvoicePayments({
        clientId: first.clientId,
        allocations: [
            { invoiceId: first.invoiceId, payments: [{ method: 'cash', amount: 200 }, { method: 'transfer', amount: 50 }] },
            { invoiceId: second.invoiceId, payments: [{ method: 'cash', amount: 100 }] },
        ],
        cash_register_id: register.registerId,
    }, null);

    // Lines of the same second have no fixed order: compare by amount.
    const lines = (await shiftLines(register.shiftId)).sort((a, b) => a.amount - b.amount);
    assert.deepEqual(lines, [
        { order_id: null, payment_method: 'cash', type: 'collection', amount: 100 },
        { order_id: null, payment_method: 'cash', type: 'collection', amount: 200 },
    ]);
    assert.equal(await expectedBalanceOf(register.shiftId), OPENING + 300);
});

test('a POS checkout with invoice and cash leaves a single cash line for the order in the shift', async (t) => {
    const register = await seedOpenRegister(OPENING);
    t.after(() => closeRegister(register));
    const productId = await seedProduct({ stock: [{ location: 'QA-A', quantity: 5 }] });

    const result = await posCheckout.execute({
        idempotency_key: crypto.randomUUID(),
        shift_id: register.shiftId,
        customer_name: 'Consumidor final',
        items: [{ product_id: productId, quantity: 2, unit_price: 100 }],
        // 2 x 100 net + 21 % = 242, paid in two cash lines.
        payments: [{ method: 'cash', amount: 100 }, { method: 'cash', amount: 142 }],
        emit_invoice: true,
        invoice_type: 'B',
        point_of_sale: 99,
    }, null, { role: 'cashier' });

    assert.ok(result.invoice?.id);
    assert.deepEqual(await shiftLines(register.shiftId), [{ order_id: result.order_id, payment_method: 'cash', type: 'sale', amount: 242 }]);
    assert.equal(await expectedBalanceOf(register.shiftId), OPENING + 242);
    // The collection of the invoice was posted once all the same.
    const [[{ collected }]] = await pool.query("SELECT COALESCE(SUM(amount), 0) AS collected FROM transactions WHERE reference_id = ? AND type = 'sale'", [result.invoice.id]);
    assert.equal(Number(collected), 242);
});

test('an invoice of an order with two cash payments puts both in the shift, in one line of the order', async (t) => {
    const register = await seedOpenRegister(OPENING);
    t.after(() => closeRegister(register));
    const productId = await seedProduct({ stock: [{ location: 'QA-A', quantity: 3 }] });
    const order = await createOrderUseCase.execute({
        shipping_method: 'delivery',
        external_source: 'qa',
        external_id: crypto.randomUUID(),
        payment_status: 'paid',
        items: [{ product_id: productId, quantity: 1 }],
    }, null);

    await salesService.createInvoice(order.id, {
        invoice_type: 'B', point_of_sale: 99,
        payments: [{ method: 'cash', amount: 60 }, { method: 'cash', amount: 61 }],
        cash_register_id: register.registerId,
    }, null);

    assert.equal(await expectedBalanceOf(register.shiftId), OPENING + 121, 'both cash payments are in the drawer');
    assert.deepEqual(await shiftLines(register.shiftId), [{ order_id: order.id, payment_method: 'cash', type: 'sale', amount: 121 }]);
});

test('a counter sale in cash invoiced later does not put its cash in a shift twice', async (t) => {
    const register = await seedOpenRegister(OPENING);
    t.after(() => closeRegister(register));
    const productId = await seedProduct({ stock: [{ location: 'QA-A', quantity: 5 }] });
    const sale = await posCheckout.execute({
        idempotency_key: crypto.randomUUID(),
        shift_id: register.shiftId,
        customer_name: 'Consumidor final',
        items: [{ product_id: productId, quantity: 1, unit_price: 100 }],
        payments: [{ method: 'cash', amount: 121 }],
        emit_invoice: false,
    }, null, { role: 'cashier' });
    assert.equal(await expectedBalanceOf(register.shiftId), OPENING + 121);

    // Invoiced afterwards from the order: the planned cash payment is posted, the drawer already has it.
    const invoice = await salesService.createInvoice(sale.order_id, { invoice_type: 'B', point_of_sale: 99, cash_register_id: register.registerId }, null);

    assert.equal(await expectedBalanceOf(register.shiftId), OPENING + 121);
    assert.deepEqual(await shiftLines(register.shiftId), [{ order_id: sale.order_id, payment_method: 'cash', type: 'sale', amount: 121 }]);
    assert.deepEqual(await collectionRecordsOf(invoice.id), { transactions: 1, entries: 2 });
});

test('a counter sale on account with invoice leaves the debt, not cash collected', async (t) => {
    const register = await seedOpenRegister(OPENING);
    t.after(() => closeRegister(register));
    const productId = await seedProduct({ stock: [{ location: 'QA-A', quantity: 5 }] });
    const { clientId } = await seedClientWithInvoice({ total: 100, vat: 0 });
    const [[before]] = await pool.query('SELECT current_account_balance AS balance FROM clients WHERE id = ?', [clientId]);

    const result = await posCheckout.execute({
        idempotency_key: crypto.randomUUID(),
        shift_id: register.shiftId,
        client_id: clientId,
        customer_name: 'Cliente QA',
        items: [{ product_id: productId, quantity: 2, unit_price: 100 }],
        payments: [{ method: 'cash', amount: 42 }, { method: 'credit_account', amount: 200 }],
        emit_invoice: true,
        invoice_type: 'B',
        point_of_sale: 99,
    }, null, { role: 'cashier' });

    // Only the cash is collected: one transaction of 42 and Caja debited 42.
    const [collected] = await pool.query("SELECT payment_method, amount FROM transactions WHERE reference_id = ? AND type = 'sale'", [result.invoice.id]);
    assert.deepEqual(collected.map((row) => [row.payment_method, Number(row.amount)]), [['cash', 42]]);
    const [[cashDebit]] = await pool.query(
        `SELECT COALESCE(SUM(l.debit), 0) AS debit
         FROM journal_entry_lines l
         JOIN journal_entries e ON e.id = l.journal_entry_id
         WHERE e.reference_type = 'invoice' AND e.reference_id = ? AND l.account_code = '1.1.01.01'`,
        [result.invoice.id]
    );
    assert.equal(Number(cashDebit.debit), 42);
    const [[invoice]] = await pool.query('SELECT payment_status FROM invoices WHERE id = ?', [result.invoice.id]);
    assert.equal(invoice.payment_status, 'partial');
    const [[after]] = await pool.query('SELECT current_account_balance AS balance FROM clients WHERE id = ?', [clientId]);
    assert.equal(Number(after.balance) - Number(before.balance), 200, 'the customer owes what was left on account, once');
    assert.equal(await expectedBalanceOf(register.shiftId), OPENING + 42);
});

test('"cuenta corriente" is refused as a way to collect an invoice', async () => {
    const { invoiceId } = await seedClientWithInvoice({ total: 500, vat: 0 });
    await assert.rejects(
        () => financeService.registerInvoicePayments(invoiceId, { payments: [{ method: 'credit_account', amount: 100 }] }, null),
        (error) => error.statusCode === 400 && error.errorCode === 'INVALID_PAYMENT_METHOD'
    );
    assert.deepEqual(await collectionRecordsOf(invoiceId), { transactions: 0, entries: 0 });
});

// AUD-022: every cash movement locks the shift first, so a counter sale, a collection and an
// invoice of an order running at once wait for each other instead of deadlocking.
test('a counter sale, a cash collection and an invoice with cash at the same time all go through', async (t) => {
    const register = await seedOpenRegister(OPENING);
    t.after(() => closeRegister(register));
    const productId = await seedProduct({ stock: [{ location: 'QA-A', quantity: 40 }] });
    const ROUNDS = 6;
    let expected = OPENING;

    for (let round = 0; round < ROUNDS; round += 1) {
        const { invoiceId } = await seedClientWithInvoice({ total: 500, vat: 0 });
        const order = await createOrderUseCase.execute({
            shipping_method: 'delivery',
            external_source: 'qa',
            external_id: crypto.randomUUID(),
            payment_status: 'paid',
            items: [{ product_id: productId, quantity: 1 }],
        }, null);

        const results = await Promise.allSettled([
            posCheckout.execute({
                idempotency_key: crypto.randomUUID(),
                shift_id: register.shiftId,
                customer_name: 'Consumidor final',
                items: [{ product_id: productId, quantity: 1, unit_price: 100 }],
                payments: [{ method: 'cash', amount: 121 }],
                emit_invoice: true,
                invoice_type: 'B',
                point_of_sale: 99,
            }, null, { role: 'cashier' }),
            financeService.registerInvoicePayments(invoiceId, { payments: [{ method: 'cash', amount: 50 }], cash_register_id: register.registerId }, null),
            salesService.createInvoice(order.id, {
                invoice_type: 'B', point_of_sale: 99,
                payments: [{ method: 'cash', amount: 121 }],
                cash_register_id: register.registerId,
            }, null),
        ]);
        assert.deepEqual(results.filter((result) => result.status === 'rejected').map((result) => result.reason?.code || result.reason?.message), []);
        expected += 121 + 50 + 121;
    }

    assert.equal(await expectedBalanceOf(register.shiftId), expected);
});
