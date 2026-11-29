import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { closePool, pool } from './helpers/qaDb.js';
import { DailyControlService } from '../domains/controls/DailyControlService.js';
import { DAILY_CHECKS } from '../domains/controls/dailyChecks.js';

test.after(async () => {
    await closePool();
});

const byId = (run, id) => run.results.find((result) => result.id === id);

test('every control of the daily control runs on a real database and the run is stored', async () => {
    const service = new DailyControlService();
    const run = await service.run({ trigger: 'manual' });

    assert.equal(run.results.length, DAILY_CHECKS.length);
    // A control in error means a query that does not match the schema.
    assert.deepEqual(run.results.filter((result) => result.status === 'error').map((result) => `${result.id}: ${result.error}`), []);
    assert.ok(['skipped', 'ok', 'failed'].includes(byId(run, 'backup_recent').status));
    assert.equal(byId(run, 'clients_ledger').status, 'info');

    const latest = await service.latest();
    assert.equal(latest.id, run.id);
    assert.equal(latest.results.length, DAILY_CHECKS.length);
    const history = await service.history(5);
    assert.equal(history[0].id, run.id);
    assert.equal(history[0].failed_count, run.failed_count);
    assert.equal(await service.runIfDue(24), null, 'a run just made is not due');
});

test('deviations planted in the database show in red with what to do', async () => {
    const registerId = crypto.randomUUID();
    const shiftId = crypto.randomUUID();
    const closedShiftId = crypto.randomUUID();
    const productId = crypto.randomUUID();
    const inventoryId = crypto.randomUUID();
    const entryId = crypto.randomUUID();
    try {
        // A register left open three days ago, and a count closed 50 short a moment ago.
        await pool.query("INSERT INTO cash_registers (id, name, status, current_shift_id) VALUES (?, 'Caja control QA', 'open', ?)", [registerId, shiftId]);
        await pool.query(
            "INSERT INTO cash_shifts (id, cash_register_id, opening_balance, expected_balance, status, opened_at) VALUES (?, ?, 100, 100, 'open', NOW() - INTERVAL 3 DAY)",
            [shiftId, registerId]);
        await pool.query(
            `INSERT INTO cash_shifts (id, cash_register_id, opening_balance, expected_balance, actual_balance, difference, status, opened_at, closed_at)
             VALUES (?, ?, 100, 100, 50, -50, 'closed', NOW() - INTERVAL 2 HOUR, NOW())`,
            [closedShiftId, registerId]);
        // Stock changed with no movement, and more reserved than there is.
        await pool.query("INSERT INTO products (id, sku, name, sale_price) VALUES (?, ?, 'Producto control QA', 10)", [productId, `CTRL-${productId.slice(0, 8)}`]);
        await pool.query("INSERT INTO inventory (id, product_id, location, quantity, reserved_quantity) VALUES (?, ?, 'QA-CTRL', 3, 5)", [inventoryId, productId]);

        const run = await new DailyControlService().run({ trigger: 'manual' });
        assert.equal(run.ok, false);
        for (const id of ['cash_shifts_stale', 'cash_shift_differences', 'stock_non_negative', 'stock_matches_movements', 'reservations_match_allocations']) {
            const result = byId(run, id);
            assert.equal(result.status, 'failed', `${id}: ${JSON.stringify(result)}`);
            assert.ok(result.hint, `${id} says what to do`);
            assert.ok(result.detail.length > 0, `${id} shows what it found`);
        }
        assert.match(byId(run, 'cash_shift_differences').detail.join(' '), /faltaron/);
        assert.match(byId(run, 'stock_non_negative').detail.join(' '), /CTRL-/);
    } finally {
        await pool.query('DELETE FROM inventory WHERE id = ?', [inventoryId]);
        await pool.query('DELETE FROM products WHERE id = ?', [productId]);
        await pool.query('DELETE FROM cash_shifts WHERE id IN (?, ?)', [shiftId, closedShiftId]);
        await pool.query('DELETE FROM cash_registers WHERE id = ?', [registerId]);
        void entryId;
    }
});