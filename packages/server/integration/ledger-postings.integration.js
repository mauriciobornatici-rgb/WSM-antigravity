import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { closePool, pool, seedClientWithInvoice, seedProduct, stockOf } from './helpers/qaDb.js';
import financeService from '../services/finance.service.js';
import accountingService from '../services/accounting.service.js';
import supplierPaymentService from '../domains/procurement/SupplierPaymentService.js';
import { creditNotesService, warrantiesService } from '../services/warranties.service.js';
import inventoryService from '../services/inventory.service.js';

test.after(async () => {
    await closePool();
});

// Lines posted for a reference, as { account: signed amount (debit − credit) }.
async function postedLines(referenceType, referenceId) {
    const [rows] = await pool.query(
        `SELECT jl.account_code, SUM(jl.debit) - SUM(jl.credit) AS net
         FROM journal_entries je JOIN journal_entry_lines jl ON jl.journal_entry_id = je.id
         WHERE je.reference_type = ? AND je.reference_id = ?
         GROUP BY jl.account_code`,
        [referenceType, referenceId]
    );
    return Object.fromEntries(rows.map((row) => [row.account_code, Number(row.net)]));
}

test('C1: a supplier payment from the suppliers screen is posted and may leave a balance in our favour', async () => {
    const supplierId = crypto.randomUUID();
    await pool.query('INSERT INTO suppliers (id, name, account_balance) VALUES (?, ?, 100)', [supplierId, `Proveedor QA ${supplierId.slice(0, 8)}`]);

    // ADR-014: cash comes out of an open drawer (this test's own register).
    const registerId = crypto.randomUUID();
    const shiftId = crypto.randomUUID();
    await pool.query("INSERT INTO cash_registers (id, name, status, current_shift_id) VALUES (?, 'Caja QA', 'open', ?)", [registerId, shiftId]);
    await pool.query("INSERT INTO cash_shifts (id, cash_register_id, opening_balance, expected_balance, status) VALUES (?, ?, 60, 60, 'open')", [shiftId, registerId]);

    const result = await supplierPaymentService.createSupplierPayment({
        supplier_id: supplierId,
        cash_register_id: registerId,
        payments: [{ amount: 80, payment_method: 'transfer' }, { amount: 50, payment_method: 'Efectivo' }],
    }, null);

    const [[shift]] = await pool.query('SELECT expected_balance FROM cash_shifts WHERE id = ?', [shiftId]);
    assert.equal(Number(shift.expected_balance), 10, 'only the cash line leaves the drawer');
    await assert.rejects(
        () => supplierPaymentService.createSupplierPayment({ supplier_id: supplierId, cash_register_id: registerId, payments: [{ amount: 11, payment_method: 'Efectivo' }] }, null),
        (err) => err.statusCode === 409 && err.responseBody.error === 'insufficient_cash'
    );
    await pool.query("UPDATE cash_shifts SET status = 'closed' WHERE id = ?", [shiftId]);

    assert.deepEqual(await postedLines('supplier_payment', result.ids[0]), { '1.1.02.01': -80, '2.1.01.01': 80 });
    assert.deepEqual(await postedLines('supplier_payment', result.ids[1]), { '1.1.01.01': -50, '2.1.01.01': 50 });
    const [[supplier]] = await pool.query('SELECT account_balance FROM suppliers WHERE id = ?', [supplierId]);
    assert.equal(Number(supplier.account_balance), -30, 'overpayment stays as a credit (ADR-011), not clamped to 0');
});

test('C2/ADR-014: a manual credit note on an invoice lowers sales and VAT in the invoice proportion', async () => {
    const { clientId, invoiceId } = await seedClientWithInvoice({ total: 1210, vat: 210, type: 'A' });

    const note = await creditNotesService.createManualCreditNote({ client_id: clientId, invoice_id: invoiceId, amount: 121, reference_type: 'discount' }, null, null);

    assert.equal(note.credit_note_type, 'A');
    assert.deepEqual(await postedLines('credit_note', note.id), { '1.1.03.01': -121, '2.1.02.02': 21, '4.1.01.01': 100 });
    const [[row]] = await pool.query('SELECT invoice_id, credit_note_type FROM credit_notes WHERE id = ?', [note.id]);
    assert.deepEqual([row.invoice_id, row.credit_note_type], [invoiceId, 'A']);
});

test('ADR-014: a warranty refused by the supplier takes the defective unit through quarantine and writes it off', async () => {
    const productId = await seedProduct({ stock: [] });
    await pool.query('UPDATE products SET purchase_price = 25 WHERE id = ?', [productId]);
    const id = crypto.randomUUID();
    await pool.query("INSERT INTO warranty_claims (id, product_id, issue_description, status) VALUES (?, ?, 'Falla', 'initiated')", [id, productId]);

    await warrantiesService.updateWarrantyStatus(id, { status: 'received' }, null, null);
    await warrantiesService.updateWarrantyStatus(id, { status: 'received' }, null, null); // repeated: no second intake
    const [[quarantined]] = await pool.query("SELECT quantity FROM inventory WHERE product_id = ? AND location = 'Cuarentena'", [productId]);
    assert.equal(Number(quarantined.quantity), 1);

    await warrantiesService.updateWarrantyStatus(id, { status: 'sent_to_supplier' }, null, null);
    await warrantiesService.updateWarrantyStatus(id, { status: 'supplier_rejected' }, null, null);

    assert.equal((await stockOf(productId)).quantity, 0);
    const [movements] = await pool.query('SELECT type, from_location, to_location FROM inventory_movements WHERE reference_id = ? ORDER BY created_at, type', [id]);
    assert.deepEqual(movements.map((m) => m.type).sort(), ['warranty_intake', 'warranty_to_supplier', 'warranty_writeoff']);
    // Intake (Inventario / Costo de garantías) and write-off (Costo de garantías / Inventario) net to zero on inventory.
    assert.deepEqual(await postedLines('warranty_claim', id), { '1.1.04.01': 0, '5.1.02.03': 0 });
});

test('ADR-014: a repaired warranty hands the unit back: no phantom unit stays in quarantine', async () => {
    const productId = await seedProduct({ stock: [] });
    await pool.query('UPDATE products SET purchase_price = 30 WHERE id = ?', [productId]);
    const id = crypto.randomUUID();
    await pool.query("INSERT INTO warranty_claims (id, product_id, issue_description, status) VALUES (?, ?, 'Falla', 'initiated')", [id, productId]);

    await warrantiesService.updateWarrantyStatus(id, { status: 'received' }, null, null);
    // The cost changes meanwhile: the unit in quarantine is revalued with the rest (ADR-027).
    await inventoryService.updateProduct(productId, { purchase_price: 45 }, null, null, 'admin');
    await warrantiesService.updateWarrantyStatus(id, { status: 'resolved', resolution_type: 'repaired' }, null, null);
    await warrantiesService.updateWarrantyStatus(id, { status: 'closed' }, null, null);

    assert.equal((await stockOf(productId)).quantity, 0);
    // Written off at today's cost (45), the value it had in the ledger: in at 30, revalued by 15,
    // out at 45. Inventory nets to zero; the 15 is warranty cost against the holding gain.
    assert.deepEqual(await postedLines('warranty_claim', id), { '1.1.04.01': -15, '5.1.02.03': 15 });
    assert.deepEqual(await postedLines('stock_revaluation', productId), { '1.1.04.01': 15, '4.2.02.01': -15 });
});

test('ADR-014: a refunded warranty keeps the defective unit (ours now) in quarantine at cost', async () => {
    const productId = await seedProduct({ stock: [] });
    await pool.query('UPDATE products SET purchase_price = 30 WHERE id = ?', [productId]);
    const id = crypto.randomUUID();
    await pool.query("INSERT INTO warranty_claims (id, product_id, issue_description, status) VALUES (?, ?, 'Falla', 'initiated')", [id, productId]);

    await warrantiesService.updateWarrantyStatus(id, { status: 'received' }, null, null);
    await warrantiesService.updateWarrantyStatus(id, { status: 'resolved', resolution_type: 'refunded' }, null, null);

    const [[row]] = await pool.query("SELECT quantity FROM inventory WHERE product_id = ? AND location = 'Cuarentena'", [productId]);
    assert.equal(Number(row.quantity), 1);
});

test('ADR-014: a manual note on a cancelled invoice is refused', async () => {
    const { clientId, invoiceId } = await seedClientWithInvoice();
    await pool.query("UPDATE invoices SET status = 'cancelled' WHERE id = ?", [invoiceId]);
    await assert.rejects(
        () => creditNotesService.createManualCreditNote({ client_id: clientId, invoice_id: invoiceId, amount: 10 }, null, null),
        (err) => err.statusCode === 409 && err.responseBody.error === 'invoice_cancelled'
    );
});

test('ADR-014: card settlements move the pending card balance to the bank, never more than pending', async () => {
    // A card collection of 1000 waiting to be deposited.
    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        await accountingService.createJournalEntry(connection, {
            date: new Date(), description: 'QA cobro con tarjeta', reference_type: 'qa', reference_id: crypto.randomUUID(),
            lines: [{ account_code: '1.1.02.03', debit: 1000, credit: 0 }, { account_code: '1.1.03.01', debit: 0, credit: 1000 }],
        });
        await connection.commit();
    } finally {
        connection.release();
    }
    const [[before]] = await pool.query("SELECT COALESCE(SUM(debit),0) - COALESCE(SUM(credit),0) AS v FROM journal_entry_lines WHERE account_code = '1.1.02.03'");
    const pending = Number(before.v);
    await assert.rejects(
        () => financeService.createCardSettlement({ amount: pending + 1000 }, null, null),
        (err) => err.statusCode === 409 && err.responseBody.error === 'exceeds_pending_card_balance'
    );
    const half = Math.floor(pending / 2);
    // Two concurrent settlements of more than half the balance: only one fits.
    const results = await Promise.allSettled([
        financeService.createCardSettlement({ amount: half + 1, fee_amount: 1 }, null, null),
        financeService.createCardSettlement({ amount: half + 1, fee_amount: 1 }, null, null),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const settled = results.find((r) => r.status === 'fulfilled').value;
    // ADR-015: the processor's fee (1, VAT included) splits into 0.83 net + 0.17 VAT fiscal credit.
    assert.deepEqual(await postedLines('card_settlement', settled.id), { '1.1.02.01': half, '1.1.02.03': -(half + 1), '5.1.02.04': 0.83, '1.1.05.02': 0.17 });
});

test('U1: resolving a warranty by replacement takes one unit out of stock at cost, once', async () => {
    const productId = await seedProduct({ stock: [{ location: 'QA-W', quantity: 3 }] });
    await pool.query('UPDATE products SET purchase_price = 40 WHERE id = ?', [productId]);
    const id = crypto.randomUUID();
    await pool.query("INSERT INTO warranty_claims (id, product_id, issue_description, status) VALUES (?, ?, 'Falla', 'in_progress')", [id, productId]);

    await warrantiesService.updateWarrantyStatus(id, { status: 'resolved', resolution_type: 'replaced', notes: 'Unidad nueva' }, null, null);
    // Saving the same resolution again does not hand out a second unit...
    await warrantiesService.updateWarrantyStatus(id, { status: 'resolved', resolution_type: 'replaced' }, null, null);
    // ...nor does moving the claim out of "resolved" from the status form and back again.
    await warrantiesService.updateWarrantyStatus(id, { status: 'sent_to_supplier', notes: 'Reclamo al proveedor' }, null, null);
    await warrantiesService.updateWarrantyStatus(id, { status: 'resolved' }, null, null);

    assert.equal((await stockOf(productId)).quantity, 2);
    const [movements] = await pool.query("SELECT type, from_location, quantity, unit_cost FROM inventory_movements WHERE reference_id = ?", [id]);
    assert.deepEqual(movements.map((m) => [m.type, m.from_location, Number(m.quantity), Number(m.unit_cost)]), [['warranty_replacement', 'QA-W', 1, 40]]);
    assert.deepEqual(await postedLines('warranty_claim', id), { '1.1.04.01': -40, '5.1.02.03': 40 });
    const [[claim]] = await pool.query('SELECT status, resolution_type, resolution_notes FROM warranty_claims WHERE id = ?', [id]);
    assert.deepEqual([claim.status, claim.resolution_type, claim.resolution_notes], ['resolved', 'replaced', 'Reclamo al proveedor']);
});

test('a manual credit note on a return that already has its note is refused', async () => {
    const clientId = crypto.randomUUID();
    await pool.query('INSERT INTO clients (id, name) VALUES (?, ?)', [clientId, `Cliente QA ${clientId.slice(0, 8)}`]);
    const returnId = crypto.randomUUID();
    await pool.query(
        `INSERT INTO credit_notes (id, number, client_id, reference_type, reference_id, amount, status)
         VALUES (?, ?, ?, 'return', ?, 121, 'issued')`,
        [crypto.randomUUID(), `NC-QA-${returnId.slice(0, 8)}`, clientId, returnId]
    );

    await assert.rejects(
        () => creditNotesService.createManualCreditNote({ client_id: clientId, amount: 121, reference_type: 'return', reference_id: returnId }, null, null),
        (err) => err.statusCode === 409 && err.responseBody.error === 'return_already_credited'
    );
});

test('U1: a replacement without stock is refused and changes nothing', async () => {
    const productId = await seedProduct({ stock: [{ location: 'QA-W', quantity: 1, reserved: 1 }] });
    const id = crypto.randomUUID();
    await pool.query("INSERT INTO warranty_claims (id, product_id, issue_description, status) VALUES (?, ?, 'Falla', 'in_progress')", [id, productId]);

    await assert.rejects(
        () => warrantiesService.updateWarrantyStatus(id, { status: 'resolved', resolution_type: 'replaced' }, null, null),
        (err) => err.statusCode === 409
    );
    const [[claim]] = await pool.query('SELECT status FROM warranty_claims WHERE id = ?', [id]);
    assert.equal(claim.status, 'in_progress');
    assert.equal((await stockOf(productId)).quantity, 1);
});

test('ADR-034: closing a shift posts what the count missed or found over, and nothing when it matches', async () => {
    const { default: cashRegisterService } = await import('../services/cashRegister.service.js');
    const { ACCOUNTS } = await import('../utils/paymentAccounts.js');
    const openShift = async () => {
        const registerId = crypto.randomUUID();
        const shiftId = crypto.randomUUID();
        await pool.query("INSERT INTO cash_registers (id, name, status, current_shift_id) VALUES (?, 'Caja cierre QA', 'open', ?)", [registerId, shiftId]);
        await pool.query("INSERT INTO cash_shifts (id, cash_register_id, opening_balance, expected_balance, status) VALUES (?, ?, 100, 100, 'open')", [shiftId, registerId]);
        return shiftId;
    };

    const short = await openShift();
    const shortResult = await cashRegisterService.closeShift(short, { actualBalance: 70.5, closedBy: null });
    assert.equal(shortResult.difference, -29.5);
    assert.deepEqual(await postedLines('cash_shift_close', short), { [ACCOUNTS.CASH_SHORTAGES]: 29.5, [ACCOUNTS.CASH]: -29.5 });

    const over = await openShift();
    await cashRegisterService.closeShift(over, { actualBalance: 112, closedBy: null });
    assert.deepEqual(await postedLines('cash_shift_close', over), { [ACCOUNTS.CASH]: 12, [ACCOUNTS.CASH_SURPLUSES]: -12 });

    const exact = await openShift();
    await cashRegisterService.closeShift(exact, { actualBalance: 100, closedBy: null });
    assert.deepEqual(await postedLines('cash_shift_close', exact), {});
    // Someone who did not open the shift closes it only with the right to (a manager, the books).
    const someoneElse = await openShift();
    const opener = crypto.randomUUID();
    await pool.query('UPDATE cash_shifts SET opened_by = ? WHERE id = ?', [opener, someoneElse]);
    await assert.rejects(
        () => cashRegisterService.closeShift(someoneElse, { actualBalance: 0, closedBy: crypto.randomUUID(), canCloseOthers: false }),
        (err) => err.statusCode === 403 && err.responseBody.error === 'not_your_shift'
    );
    assert.deepEqual(await postedLines('cash_shift_close', someoneElse), {});
    await cashRegisterService.closeShift(someoneElse, { actualBalance: 100, closedBy: opener, canCloseOthers: false });
    // A shift closes once: the difference is never posted twice.
    await assert.rejects(
        () => cashRegisterService.closeShift(short, { actualBalance: 100, closedBy: null }),
        (err) => err.statusCode === 409 && err.responseBody.error === 'already_closed'
    );
    assert.deepEqual(await postedLines('cash_shift_close', short), { [ACCOUNTS.CASH_SHORTAGES]: 29.5, [ACCOUNTS.CASH]: -29.5 });
});

test('ADR-035: a difference above the limit of the business needs a manager, at the close and at the opening', async () => {
    const { default: cashRegisterService } = await import('../services/cashRegister.service.js');
    const { ACCOUNTS } = await import('../utils/paymentAccounts.js');
    const [[inForce]] = await pool.query(`SELECT COALESCE(
        (SELECT lim.difference_limit FROM cash_shifts lim WHERE lim.difference_limit IS NOT NULL ORDER BY lim.opened_at DESC, lim.id LIMIT 1),
        (SELECT cash_difference_approval_limit FROM company_settings LIMIT 1), 5000) AS value`);
    const limit = Number(inForce.value);
    assert.ok(limit > 0, 'the business has a limit');
    const registerId = crypto.randomUUID();
    await pool.query("INSERT INTO cash_registers (id, name, status) VALUES (?, 'Caja límite QA', 'closed')", [registerId]);
    const over = limit + 100;

    // First shift of the register: nothing to compare the opening with.
    const first = await cashRegisterService.openShift(registerId, { openingBalance: over + 1000, openedBy: null, canApproveDifference: false });
    assert.equal(first.opening_difference, 0);
    assert.deepEqual(await postedLines('cash_shift_open', first.id), {});

    // A cashier cannot close with more than the limit missing: nothing changes.
    await assert.rejects(
        () => cashRegisterService.closeShift(first.id, { actualBalance: 1000, closedBy: null, canApproveDifference: false }),
        (err) => err.statusCode === 409 && err.responseBody.error === 'difference_needs_approval' && err.responseBody.limit === limit
    );
    const [[stillOpen]] = await pool.query('SELECT status FROM cash_shifts WHERE id = ?', [first.id]);
    assert.equal(stillOpen.status, 'open');
    // Within the limit the cashier closes, and it is posted to the account of its own.
    await cashRegisterService.closeShift(first.id, { actualBalance: over + 990, closedBy: null, canApproveDifference: false });
    assert.deepEqual(await postedLines('cash_shift_close', first.id), { [ACCOUNTS.CASH_SHORTAGES]: 10, [ACCOUNTS.CASH]: -10 });

    // The next opening is compared with that count: the same amount, no entry.
    const second = await cashRegisterService.openShift(registerId, { openingBalance: over + 990, openedBy: null, canApproveDifference: false });
    assert.equal(second.opening_difference, 0);
    await cashRegisterService.closeShift(second.id, { actualBalance: over + 990, closedBy: null });
    await pool.query('UPDATE cash_shifts SET closed_at = NOW() - INTERVAL 2 HOUR WHERE id = ?', [first.id]);

    // Opening with less than was counted: small, posted as a shortage. Large, only a manager.
    await assert.rejects(
        () => cashRegisterService.openShift(registerId, { openingBalance: 890, openedBy: null, canApproveDifference: false }),
        (err) => err.statusCode === 409 && err.responseBody.error === 'difference_needs_approval'
    );
    const [[register]] = await pool.query('SELECT status FROM cash_registers WHERE id = ?', [registerId]);
    assert.equal(register.status, 'closed', 'the refused opening left the register closed');
    const third = await cashRegisterService.openShift(registerId, { openingBalance: over + 940, openedBy: null, canApproveDifference: false });
    assert.equal(third.opening_difference, -50);
    assert.deepEqual(await postedLines('cash_shift_open', third.id), { [ACCOUNTS.CASH_SHORTAGES]: 50, [ACCOUNTS.CASH]: -50 });
    await cashRegisterService.closeShift(third.id, { actualBalance: over + 940, closedBy: null });
    // Real closes are hours apart. Here they share a second: make the earlier ones older.
    await pool.query('UPDATE cash_shifts SET closed_at = NOW() - INTERVAL 1 HOUR WHERE cash_register_id = ? AND id <> ?', [registerId, third.id]);

    // A manager opens with the large difference, and with more than was counted it is a surplus.
    const fourth = await cashRegisterService.openShift(registerId, { openingBalance: over * 3, openedBy: null, canApproveDifference: true });
    assert.equal(fourth.opening_difference, over * 3 - (over + 940));
    assert.deepEqual(await postedLines('cash_shift_open', fourth.id), { [ACCOUNTS.CASH]: fourth.opening_difference, [ACCOUNTS.CASH_SURPLUSES]: -fourth.opening_difference });
    await cashRegisterService.closeShift(fourth.id, { actualBalance: over * 3, closedBy: null });

    // ADR-036: the limit is set when the shift opens and holds for that shift.
    // Real shifts are hours apart. Here they share a second: make the earlier ones older.
    const settle = (lastId) => pool.query('UPDATE cash_shifts SET closed_at = NOW() - INTERVAL 1 HOUR, opened_at = NOW() - INTERVAL 2 HOUR WHERE cash_register_id = ? AND id <> ?', [registerId, lastId]);
    await settle(fourth.id);
    const strict = await cashRegisterService.openShift(registerId, { openingBalance: over * 3, openedBy: null, canApproveDifference: true, differenceLimit: 100 });
    assert.equal(strict.difference_limit, 100);
    await assert.rejects(
        () => cashRegisterService.closeShift(strict.id, { actualBalance: over * 3 - 150, closedBy: null, canApproveDifference: false }),
        (err) => err.statusCode === 409 && err.responseBody.error === 'difference_needs_approval' && err.responseBody.limit === 100
    );
    await cashRegisterService.closeShift(strict.id, { actualBalance: over * 3, closedBy: null, canApproveDifference: false });
    await settle(strict.id);

    // The next opening comes with that limit, and a cashier cannot change it.
    await assert.rejects(
        () => cashRegisterService.openShift(registerId, { openingBalance: over * 3, openedBy: null, canApproveDifference: false, differenceLimit: 99999 }),
        (err) => err.statusCode === 403 && err.responseBody.error === 'limit_change_not_allowed' && err.responseBody.limit === 100
    );
    // The count is blind: a count that differs is shown and has to be confirmed before it is posted.
    await assert.rejects(
        () => cashRegisterService.openShift(registerId, { openingBalance: over * 3 - 50, openedBy: null, canApproveDifference: false, confirmDifference: false }),
        (err) => err.statusCode === 409 && err.responseBody.error === 'opening_difference_unconfirmed'
            && err.responseBody.difference === -50 && err.responseBody.last_closing_balance === over * 3
    );
    const [[untouched]] = await pool.query('SELECT status FROM cash_registers WHERE id = ?', [registerId]);
    assert.equal(untouched.status, 'closed');
    const inherited = await cashRegisterService.openShift(registerId, { openingBalance: over * 3 - 50, openedBy: null, canApproveDifference: false, confirmDifference: true });
    assert.deepEqual([inherited.difference_limit, inherited.opening_difference], [100, -50]);
    assert.deepEqual(await postedLines('cash_shift_open', inherited.id), { [ACCOUNTS.CASH_SHORTAGES]: 50, [ACCOUNTS.CASH]: -50 });
    const [registers] = await cashRegisterService.listCashRegisters().then((rows) => [rows.filter((row) => row.id === registerId)]);
    assert.deepEqual([Number(registers[0].difference_limit), Number(registers[0].current_difference_limit)], [100, 100]);
    assert.equal(registers[0].last_closing_balance, undefined, 'the list does not tell what the last close counted');
    await cashRegisterService.closeShift(inherited.id, { actualBalance: over * 3 - 50, closedBy: null, canApproveDifference: false });
    await settle(inherited.id);

    // Leave the limit in force as it was for the other tests.
    const restore = await cashRegisterService.openShift(registerId, { openingBalance: over * 3 - 50, openedBy: null, canApproveDifference: true, differenceLimit: limit });
    await cashRegisterService.closeShift(restore.id, { actualBalance: over * 3 - 50, closedBy: null });
    await settle(restore.id);
});
