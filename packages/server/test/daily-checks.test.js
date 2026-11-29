import test from 'node:test';
import assert from 'node:assert/strict';
import { DAILY_CHECKS } from '../domains/controls/dailyChecks.js';

// A database where every figure asked for is the given one and every list has the given rows.
function fakeDb({ figure = 0, list = [] } = {}) {
    const row = new Proxy({}, { get: (_target, key) => (typeof key === 'string' ? figure : undefined) });
    return {
        queries: [],
        async query(sql) {
            this.queries.push(String(sql));
            const isList = /LIMIT 10|LIMIT 100/.test(String(sql));
            return [isList ? list : [row]];
        },
    };
}

test('each control has an id, a label in Spanish and a group, and ids do not repeat', () => {
    const ids = DAILY_CHECKS.map((check) => check.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const check of DAILY_CHECKS) {
        assert.match(check.id, /^[a-z_]+$/);
        assert.ok(check.label.length > 10 && check.group.length > 3, check.id);
    }
});

test('with nothing out of place no control is red, and none writes', async () => {
    for (const check of DAILY_CHECKS) {
        const db = fakeDb();
        const found = await check.run(db);
        assert.ok(found.ok === true || found.skip === true || found.info === true, `${check.id}: ${JSON.stringify(found)}`);
        assert.ok(db.queries.every((sql) => /^\s*(SELECT|WITH)/i.test(sql)), `${check.id} only reads`);
    }
});

test('with figures that do not match and rows to show, the controls that compare turn red and say what they found', async () => {
    const problem = {
        sku: 'SKU-1', name: 'Producto', quantity: -2, reserved_quantity: 5, location: 'Depósito', stock: 3, movements: 1, allocated: 0,
        entry_number: 10, date: '2026-11-01', total_debit: 100, total_credit: 90, remito_number: 'R-1', pending: 50,
        invoice_number: 'F-1', supplier: 'Proveedor', credit_expected_amount: 100, applied: 40, account_balance: 10,
        register_name: 'Caja 1', opened_at: '2026-11-20', opened_by_name: 'Ana', closed_at: '2026-11-28', difference: -50, closed_by_name: 'Ana',
        event: 'order/created', status: 'failed', error: 'timeout', created_at: '2026-11-27',
        recipient_name: 'Cliente', carrier_name: 'Transporte', tracking_code: 'T-1', estimated_delivery: '2026-11-20', order_id: 'abcdef123456', updated_at: '2026-11-25',
    };
    const red = [];
    for (const check of DAILY_CHECKS) {
        // Every figure is 7: ledgers and subledgers agree, counts are above zero.
        const found = await check.run(fakeDb({ figure: 7, list: [problem] }));
        if (found.ok === false) {
            red.push(check.id);
            assert.ok(found.value, `${check.id} says how much`);
        }
    }
    for (const id of ['journal_balanced', 'stock_non_negative', 'stock_matches_movements', 'reservations_match_allocations',
        'cash_shifts_stale', 'cash_shift_differences', 'tiendanube_webhooks', 'tiendanube_stock', 'shipments_overdue', 'shipments_lost_unresolved']) {
        assert.ok(red.includes(id), `${id} should be red`);
    }
});

test('rows with missing names still read as a sentence, with one row or several', async () => {
    for (const check of DAILY_CHECKS) {
        // Figure 1: singular wording. Empty rows: every fallback text.
        const one = await check.run(fakeDb({ figure: 1, list: [{ difference: 30 }] }));
        const many = await check.run(fakeDb({ figure: 7, list: [{}, { status: 'received' }] }));
        for (const found of [one, many]) {
            for (const line of found.detail || []) {
                assert.equal(typeof line, 'string');
                assert.doesNotMatch(line, /undefined|null|NaN/, `${check.id}: ${line}`);
            }
        }
    }
});

test('the online shop: not connected does not apply, connected but down is red', async () => {
    const byId = (id) => DAILY_CHECKS.find((check) => check.id === id);
    const settings = (row) => ({ async query() { return [[row]]; } });
    for (const id of ['tiendanube_webhooks', 'tiendanube_stock']) {
        assert.equal((await byId(id).run(settings({}))).skip, true, id);
        assert.equal((await byId(id).run(settings({ tiendanube_store_id: 1 }))).skip, true, id);
    }
    const down = await byId('tiendanube_webhooks').run(settings({ tiendanube_store_id: 1, tiendanube_access_token: 'x', tiendanube_connection_status: 'error' }));
    assert.equal(down.ok, false);
    assert.match(down.hint, /conectar/);
    // Connected with nothing pending.
    const quiet = { async query(sql) { return [[String(sql).includes('company_settings') ? { tiendanube_store_id: 1, tiendanube_access_token: 'x' } : {}]]; } };
    assert.equal((await byId('tiendanube_webhooks').run(quiet)).ok, true);
    assert.equal((await byId('tiendanube_stock').run(quiet)).ok, true);
});

test('ARCA: configured with nothing pending is green, not configured does not apply', async () => {
    const arca = DAILY_CHECKS.find((check) => check.id === 'arca_alerts');
    const db = (settings) => ({ async query(sql) { return [[String(sql).includes('company_settings') ? settings : {}]]; } });
    assert.equal((await arca.run(db({ arca_configured_at: '2026-01-01', billing_afip_crt: 'c', billing_afip_key: 'k' }))).ok, true);
    assert.equal((await arca.run(db({}))).skip, true);
    // With alerts: the kind of document and what happened, never the customer.
    const alerts = {
        async query(sql) {
            const text = String(sql);
            if (text.includes('company_settings')) return [[{ arca_configured_at: '2026-01-01' }]];
            if (text.includes("'invoice' AS document_kind")) return [[{ document_kind: 'invoice', letter: 'B', point_of_sale: 3, number: 12, alert: 'conflict', customer: 'Cliente secreto', amount: 10 }]];
            if (text.includes("'credit_note' AS document_kind")) return [[{ document_kind: 'credit_note', alert: 'otro' }]];
            return [[{ conflict: 1, stuck: 1, rejected: 1, unauthorized: 1 }]];
        },
    };
    const found = await arca.run(alerts);
    assert.equal(found.ok, false);
    assert.match(found.value, /2 en conflicto · 2 sin autorizar · 2 rechazadas · 2 esperando/);
    assert.match(found.detail[0], /Factura B 0003-00000012: en conflicto con ARCA/);
    assert.match(found.detail[1], /Nota de crédito .*para revisar/);
    assert.doesNotMatch(found.detail.join(' '), /secreto/);
});

test('a ledger that differs from what it stands for is red with both figures', async () => {
    const byId = (id) => DAILY_CHECKS.find((check) => check.id === id);
    // The ledger balance answers 100; every other figure answers 40.
    const db = {
        async query(sql) {
            const text = String(sql);
            if (/LIMIT 10/.test(text)) return [[]];
            if (text.includes('FROM journal_entry_lines WHERE account_code')) return [[{ balance: 100 }]];
            return [[{ value: 40, total: 40, since: '2026-01-01' }]];
        },
    };
    for (const id of ['inventory_valuation', 'goods_to_invoice', 'credit_notes_to_receive', 'suppliers_ledger']) {
        const found = await byId(id).run(db);
        assert.equal(found.ok, false, id);
        assert.match(found.value, /diferencia \$ 60,00/, id);
    }
});

test('open claims to carriers are informative: none in progress, or how many', async () => {
    const claims = DAILY_CHECKS.find((check) => check.id === 'carrier_claims_open');
    const none = await claims.run(fakeDb());
    assert.equal(none.info, true);
    assert.equal(none.value, 'Ninguno en gestión');
    const some = await claims.run(fakeDb({ list: [{ carrier_name: 'Andreani', tracking_code: 'T-1', recipient_name: 'Ana', carrier_claim_updated_at: '2026-11-20' }, {}] }));
    assert.equal(some.info, true);
    assert.equal(some.value, '2 en gestión');
    assert.match(some.detail[0], /Andreani \(T-1\), envío de Ana: en gestión desde el/);
});

test('the backup: recent is green, old is red, never is red only where people work', async () => {
    const backup = DAILY_CHECKS.find((check) => check.id === 'backup_recent');
    const db = (row) => ({ async query() { return [[row]]; } });
    assert.equal((await backup.run(db({ finished_at: '2026-11-29T03:00:00', hours: 5 }))).ok, true);
    const old = await backup.run(db({ finished_at: '2026-11-26T03:00:00', hours: 80 }));
    assert.equal(old.ok, false);
    assert.match(old.value, /hace 3 días/);
    assert.match((await backup.run(db({ finished_at: '2026-11-28T03:00:00', hours: 30 }))).value, /hace 1 día\)/);
    assert.equal((await backup.run(db(undefined), { production: false })).skip, true);
    assert.equal((await backup.run(db(undefined), { production: true })).ok, false);
});
