import test from 'node:test';
import assert from 'node:assert/strict';

import { addShiftPayment, closeShift, createCashTransaction, openShift } from '../controllers/financeController.js';
import pool from '../config/db.js';
import auditService from '../services/audit.service.js';
import { calculateShiftExpectedBalance } from '../services/cashShift.service.js';

function normalizeSql(sql) {
    return String(sql).replace(/\s+/g, ' ').trim();
}

function runHandler(handler, overrides = {}) {
    const req = {
        params: {},
        query: {},
        body: {},
        headers: {},
        ip: '127.0.0.1',
        ...overrides
    };

    return new Promise((resolve, reject) => {
        let statusCode = 200;
        let settled = false;
        const res = {
            status(code) {
                statusCode = code;
                return this;
            },
            json(body) {
                settled = true;
                resolve({ status: statusCode, body });
                return this;
            }
        };
        const next = (error) => {
            if (settled) return;
            settled = true;
            if (error) reject(error);
            else resolve({ status: statusCode, body: undefined });
        };

        try {
            handler(req, res, next);
        } catch (error) {
            next(error);
        }
    });
}

function createTrackedConnection(queryMock) {
    const calls = [];
    let beginCount = 0;
    let commitCount = 0;
    let rollbackCount = 0;
    let releaseCount = 0;
    const connection = {
        async beginTransaction() {
            beginCount += 1;
        },
        async commit() {
            commitCount += 1;
        },
        async rollback() {
            rollbackCount += 1;
        },
        release() {
            releaseCount += 1;
        },
        async query(sql, params = []) {
            const statement = normalizeSql(sql);
            calls.push({ statement, params });
            return queryMock(statement, params);
        }
    };

    return {
        connection,
        calls,
        counts: () => ({
            begin: beginCount,
            commit: commitCount,
            rollback: rollbackCount,
            release: releaseCount
        })
    };
}

function installPool(t, tracked) {
    const previousQuery = pool.query;
    const previousGetConnection = pool.getConnection;
    pool.query = async (sql) => {
        throw new Error(`Unexpected pool SQL: ${normalizeSql(sql)}`);
    };
    pool.getConnection = async () => tracked.connection;
    t.after(() => {
        pool.query = previousQuery;
        pool.getConnection = previousGetConnection;
    });
}

function installAudit(t, logMock) {
    const previousLog = auditService.log;
    auditService.log = logMock;
    t.after(() => {
        auditService.log = previousLog;
    });
}

function unexpectedSql(statement) {
    throw new Error(`Unexpected SQL: ${statement}`);
}

test('cash-shift expected balance only includes cash movements', async () => {
    const queries = [];
    const connection = {
        async query(sql) {
            const statement = String(sql);
            queries.push(statement);
            if (statement.includes('FROM shift_payments')) {
                return [[{ inflow: 350, outflow: 20 }]];
            }
            if (statement.includes('SELECT opening_balance')) {
                return [[{ opening_balance: 100 }]];
            }
            throw new Error(`Unexpected SQL: ${statement}`);
        }
    };

    const result = await calculateShiftExpectedBalance(connection, 'shift-1');

    assert.equal(result.expected_balance, 430);
    assert.match(queries[0], /payment_method = 'cash'/);
});

test('cash-shift expected balance defaults missing shift and aggregates to zero', async () => {
    const connection = {
        async query(sql) {
            const statement = String(sql);
            if (statement.includes('FROM shift_payments')) return [[]];
            if (statement.includes('SELECT opening_balance')) return [[]];
            return unexpectedSql(normalizeSql(statement));
        }
    };
    assert.deepEqual(await calculateShiftExpectedBalance(connection, 'missing'), {
        opening_balance: 0, inflow: 0, outflow: 0, expected_balance: 0
    });
});

test('openShift rolls back and returns 404 when the register does not exist', async (t) => {
    const tracked = createTrackedConnection((statement) => {
        if (statement === 'SELECT * FROM cash_registers WHERE id = ? FOR UPDATE') return [[]];
        return unexpectedSql(statement);
    });
    installPool(t, tracked);

    const response = await runHandler(openShift, {
        params: { id: 'register-missing' },
        body: { opening_balance: 100 }
    });

    assert.equal(response.status, 404);
    assert.equal(response.body.error, 'not_found');
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('INSERT') || statement.startsWith('UPDATE')), false);
});

test('openShift rolls back and returns 409 when the register is already open', async (t) => {
    const tracked = createTrackedConnection((statement) => {
        if (statement === 'SELECT * FROM cash_registers WHERE id = ? FOR UPDATE') {
            return [[{ id: 'register-open', status: 'open' }]];
        }
        return unexpectedSql(statement);
    });
    installPool(t, tracked);

    const response = await runHandler(openShift, {
        params: { id: 'register-open' },
        body: { opening_balance: 100 }
    });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, 'already_open');
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('INSERT') || statement.startsWith('UPDATE')), false);
});

test('openShift inserts the shift, updates the register, audits, and commits', async (t) => {
    let auditCall;
    const tracked = createTrackedConnection((statement) => {
        if (statement === 'SELECT * FROM cash_registers WHERE id = ? FOR UPDATE') {
            return [[{ id: 'register-1', status: 'closed' }]];
        }
        // The close before counted the same amount: no difference (a register without closes starts from zero, ADR-037).
        if (statement.startsWith('SELECT actual_balance FROM cash_shifts')) return [[{ actual_balance: 1250 }]];
        if (statement.includes('lim.difference_limit')) return [[{ difference_limit: 5000 }]];
        if (statement.startsWith('INSERT INTO cash_shifts')) return [{ affectedRows: 1 }];
        if (statement === 'UPDATE cash_registers SET status = "open", current_shift_id = ? WHERE id = ?') {
            return [{ affectedRows: 1 }];
        }
        return unexpectedSql(statement);
    });
    installPool(t, tracked);
    installAudit(t, async (data, executor) => {
        auditCall = { data, executor };
    });

    const response = await runHandler(openShift, {
        params: { id: 'register-1' },
        body: { opening_balance: 1250, opened_by: 'operator-1' },
        user: { id: 'user-1' }
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    assert.match(response.body.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 1, rollback: 0, release: 1 });
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('INSERT INTO cash_shifts')), true);
    assert.deepEqual(
        tracked.calls.find(({ statement }) => statement.startsWith('UPDATE cash_registers'))?.params,
        [response.body.id, 'register-1']
    );
    assert.equal(auditCall.executor, tracked.connection);
    assert.equal(auditCall.data.action, 'OPEN_SHIFT');
    assert.equal(auditCall.data.new_values.opening_balance, 1250);
    assert.equal(auditCall.data.new_values.opening_difference, 0);
    assert.equal(auditCall.data.new_values.difference_posted, false);
    assert.equal(response.body.opening_difference, 0);
    assert.equal(response.body.difference_limit, 5000);
    const insert = tracked.calls.find(({ statement }) => statement.startsWith('INSERT INTO cash_shifts'));
    assert.deepEqual(insert.params.slice(-2), [0, 5000]);
    assert.equal(auditCall.data.new_values.difference_limit, 5000);
});

function openShiftWithPreviousClose(actualBalance, limit) {
    return createTrackedConnection((statement) => {
        if (statement === 'SELECT * FROM cash_registers WHERE id = ? FOR UPDATE') {
            return [[{ id: 'register-1', status: 'closed' }]];
        }
        if (statement.startsWith('SELECT actual_balance FROM cash_shifts')) return [[{ actual_balance: actualBalance }]];
        if (statement.includes('AS total FROM cash_shifts')) return [[{ total: 0 }]];
        if (statement.includes('lim.difference_limit')) return [[{ difference_limit: limit }]];
        if (statement.startsWith('INSERT INTO cash_shifts')) return [{ affectedRows: 1 }];
        if (statement.startsWith('UPDATE cash_registers')) return [{ affectedRows: 1 }];
        return unexpectedSql(statement);
    });
}

test('openShift posts the difference with the previous close as a shortage within the limit', async (t) => {
    let auditCall;
    const tracked = openShiftWithPreviousClose(1000, 5000);
    installPool(t, tracked);
    installAudit(t, async (data) => {
        auditCall = data;
    });
    const { default: accountingService } = await import('../services/accounting.service.js');
    const posted = t.mock.method(accountingService, 'createJournalEntryIfAny', async () => ({ id: 'entry-1' }));

    const response = await runHandler(openShift, {
        params: { id: 'register-1' },
        body: { opening_balance: 900, confirm_difference: true },
        user: { id: 'user-1' }
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.opening_difference, -100);
    const insert = tracked.calls.find(({ statement }) => statement.startsWith('INSERT INTO cash_shifts'));
    // Last two params: opening_difference and the limit the shift opens with.
    assert.deepEqual(insert.params.slice(-2), [-100, 5000]);
    // ADR-037: the two transfers declared at opening (0 here) go first; the difference is the third.
    const [postedOn, entry] = posted.mock.calls[2].arguments;
    assert.equal(postedOn, tracked.connection);
    assert.deepEqual([entry.reference_type, entry.reference_id], ['cash_shift_open', response.body.id]);
    assert.deepEqual(entry.lines.map((line) => [line.account_code, line.debit, line.credit]), [['5.1.02.07', 100, 0], ['1.1.01.01', 0, 100]]);
    assert.equal(auditCall.new_values.opening_difference, -100);
    assert.equal(auditCall.new_values.difference_posted, true);
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 1, rollback: 0, release: 1 });
});

test('openShift posts a surplus against the previous close to the surplus account', async (t) => {
    const tracked = openShiftWithPreviousClose(1000, 5000);
    installPool(t, tracked);
    installAudit(t, async () => {});
    const { default: accountingService } = await import('../services/accounting.service.js');
    const posted = t.mock.method(accountingService, 'createJournalEntryIfAny', async () => ({ id: 'entry-2' }));

    const response = await runHandler(openShift, {
        params: { id: 'register-1' },
        body: { opening_balance: 1030, confirm_difference: true },
        user: { id: 'user-1' }
    });

    assert.equal(response.body.opening_difference, 30);
    const [, entry] = posted.mock.calls[2].arguments;
    assert.deepEqual(entry.lines.map((line) => [line.account_code, line.debit, line.credit]), [['1.1.01.01', 30, 0], ['4.2.01.02', 0, 30]]);
});

test('openShift above the limit without permission answers 409 and rolls back', async (t) => {
    const tracked = openShiftWithPreviousClose(1000, 50);
    installPool(t, tracked);
    installAudit(t, async () => {});

    const response = await runHandler(openShift, {
        params: { id: 'register-1' },
        body: { opening_balance: 900 },
        user: { id: 'user-1' }
    });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, 'difference_needs_approval');
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('INSERT')), false);
});

test('openShift over HTTP with a difference and no confirm_difference answers 409 and rolls back', async (t) => {
    const tracked = openShiftWithPreviousClose(1000, 5000);
    installPool(t, tracked);
    installAudit(t, async () => {});
    const { default: accountingService } = await import('../services/accounting.service.js');
    const posted = t.mock.method(accountingService, 'createJournalEntryIfAny', async () => ({ id: 'entry-x' }));

    const response = await runHandler(openShift, {
        params: { id: 'register-1' },
        body: { opening_balance: 900 },
        user: { id: 'user-1' }
    });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, 'opening_difference_unconfirmed');
    assert.equal(response.body.difference, -100);
    assert.equal(response.body.last_closing_balance, 1000);
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('INSERT')), false);
    assert.equal(posted.mock.calls.length, 0);
});

test('openShift over HTTP with confirm_difference true opens and posts the difference', async (t) => {
    const tracked = openShiftWithPreviousClose(1000, 5000);
    installPool(t, tracked);
    installAudit(t, async () => {});
    const { default: accountingService } = await import('../services/accounting.service.js');
    const posted = t.mock.method(accountingService, 'createJournalEntryIfAny', async () => ({ id: 'entry-y' }));

    const response = await runHandler(openShift, {
        params: { id: 'register-1' },
        body: { opening_balance: 900, confirm_difference: true },
        user: { id: 'user-1' }
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.opening_difference, -100);
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('INSERT INTO cash_shifts')), true);
    // Two transfers (nothing declared, so nothing posted) plus the difference.
    assert.equal(posted.mock.calls.length, 3);
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 1, rollback: 0, release: 1 });
});

test('openShift with a difference_limit other than the one in force is refused to a user without permission', async (t) => {
    const tracked = openShiftWithPreviousClose(1000, 5000);
    installPool(t, tracked);
    installAudit(t, async () => {});

    const response = await runHandler(openShift, {
        params: { id: 'register-1' },
        body: { opening_balance: 1000, difference_limit: 100 },
        user: { id: 'user-1' }
    });

    assert.equal(response.status, 403);
    assert.equal(response.body.error, 'limit_change_not_allowed');
    assert.equal(response.body.limit, 5000);
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('INSERT')), false);
});

test('openShift by an administrator can set the difference_limit the shift opens with', async (t) => {
    let auditCall;
    const tracked = openShiftWithPreviousClose(1000, 5000);
    installPool(t, tracked);
    installAudit(t, async (data) => {
        auditCall = data;
    });

    const response = await runHandler(openShift, {
        params: { id: 'register-1' },
        body: { opening_balance: 1000, difference_limit: 100 },
        user: { id: 'admin-1', role: 'admin' }
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.difference_limit, 100);
    const insert = tracked.calls.find(({ statement }) => statement.startsWith('INSERT INTO cash_shifts'));
    assert.deepEqual(insert.params.slice(-2), [0, 100]);
    assert.equal(auditCall.new_values.difference_limit, 100);
});

test('closeShift rolls back and returns 404 when the shift does not exist', async (t) => {
    const tracked = createTrackedConnection((statement) => {
        if (statement === 'SELECT * FROM cash_shifts WHERE id = ? FOR UPDATE') return [[]];
        return unexpectedSql(statement);
    });
    installPool(t, tracked);

    const response = await runHandler(closeShift, {
        params: { id: 'shift-missing' },
        body: { actual_balance: 100 }
    });

    assert.equal(response.status, 404);
    assert.equal(response.body.error, 'not_found');
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
});

test('closeShift rolls back and returns 409 when the shift is already closed', async (t) => {
    const tracked = createTrackedConnection((statement) => {
        if (statement === 'SELECT * FROM cash_shifts WHERE id = ? FOR UPDATE') {
            return [[{ id: 'shift-closed', status: 'closed', cash_register_id: 'register-1' }]];
        }
        return unexpectedSql(statement);
    });
    installPool(t, tracked);

    const response = await runHandler(closeShift, {
        params: { id: 'shift-closed' },
        body: { actual_balance: 100 }
    });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, 'already_closed');
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('UPDATE')), false);
});

test('closeShift calculates the expected balance, records the difference, audits, and commits', async (t) => {
    let auditCall;
    const tracked = createTrackedConnection((statement) => {
        if (statement === 'SELECT * FROM cash_shifts WHERE id = ? FOR UPDATE') {
            return [[{
                id: 'shift-1',
                status: 'open',
                cash_register_id: 'register-1',
                expected_balance: 100,
                opening_balance: 100
            }]];
        }
        if (statement.startsWith('SELECT COALESCE(SUM(') && statement.includes('FROM shift_payments')) {
            return [[{ inflow: 50, outflow: 5 }]];
        }
        if (statement === 'SELECT opening_balance FROM cash_shifts WHERE id = ? LIMIT 1') {
            return [[{ opening_balance: 100 }]];
        }
        if (statement.includes('AS total FROM cash_shifts')) return [[{ total: 0 }]];
        // The test user has no role: the difference is checked against the limit in force (the shift has none).
        if (statement.includes('lim.difference_limit')) return [[{ difference_limit: 5000 }]];
        if (statement.startsWith("UPDATE cash_shifts SET status = 'closed'")) return [{ affectedRows: 1 }];
        if (statement === 'UPDATE cash_registers SET status = "closed", current_shift_id = NULL WHERE id = ?') {
            return [{ affectedRows: 1 }];
        }
        return unexpectedSql(statement);
    });
    installPool(t, tracked);
    installAudit(t, async (data, executor) => {
        auditCall = { data, executor };
    });
    // ADR-034/035: the shortage is posted in the same transaction (Faltantes de caja / Caja).
    const { default: accountingService } = await import('../services/accounting.service.js');
    const posted = t.mock.method(accountingService, 'createJournalEntryIfAny', async () => ({ id: 'entry-1' }));

    const response = await runHandler(closeShift, {
        params: { id: 'shift-1' },
        body: { actual_balance: 140, notes: 'cierre', closed_by: 'operator-1' },
        user: { id: 'user-1' }
    });

    assert.deepEqual(response, {
        status: 200,
        body: { success: true, expected_balance: 145, actual_balance: 140, difference: -5 }
    });
    const closeUpdate = tracked.calls.find(({ statement }) => statement.startsWith("UPDATE cash_shifts SET status = 'closed'"));
    // A client-supplied closed_by must not attribute the close to another user.
    assert.deepEqual(closeUpdate?.params, ['user-1', 145, 140, -5, 'cierre', 'shift-1']);
    assert.equal(auditCall.executor, tracked.connection);
    assert.equal(auditCall.data.action, 'CLOSE_SHIFT');
    assert.equal(auditCall.data.new_values.difference, -5);
    assert.equal(auditCall.data.new_values.difference_posted, true);
    const [postedOn, entry] = posted.mock.calls[0].arguments;
    assert.equal(postedOn, tracked.connection);
    assert.deepEqual([entry.reference_type, entry.reference_id], ['cash_shift_close', 'shift-1']);
    assert.deepEqual(entry.lines.map((line) => [line.account_code, line.debit, line.credit]), [['5.1.02.07', 5, 0], ['1.1.01.01', 0, 5]]);
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 1, rollback: 0, release: 1 });
});

test('closeShift above the limit without permission answers 409 and rolls back', async (t) => {
    const tracked = createTrackedConnection((statement) => {
        if (statement === 'SELECT * FROM cash_shifts WHERE id = ? FOR UPDATE') {
            return [[{ id: 'shift-1', status: 'open', cash_register_id: 'register-1', expected_balance: 100, opening_balance: 100 }]];
        }
        if (statement.startsWith('SELECT COALESCE(SUM(') && statement.includes('FROM shift_payments')) {
            return [[{ inflow: 0, outflow: 0 }]];
        }
        if (statement === 'SELECT opening_balance FROM cash_shifts WHERE id = ? LIMIT 1') {
            return [[{ opening_balance: 100 }]];
        }
        if (statement.includes('AS total FROM cash_shifts')) return [[{ total: 0 }]];
        if (statement.includes('lim.difference_limit')) return [[{ difference_limit: 50 }]];
        return unexpectedSql(statement);
    });
    installPool(t, tracked);
    installAudit(t, async () => {});

    const response = await runHandler(closeShift, {
        params: { id: 'shift-1' },
        body: { actual_balance: 20 },
        user: { id: 'user-1' }
    });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, 'difference_needs_approval');
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('UPDATE')), false);
});

test('closeShift uses the limit the shift was opened with and does not query the one in force', async (t) => {
    const tracked = createTrackedConnection((statement) => {
        if (statement === 'SELECT * FROM cash_shifts WHERE id = ? FOR UPDATE') {
            return [[{ id: 'shift-1', status: 'open', cash_register_id: 'register-1', expected_balance: 100, opening_balance: 100, difference_limit: 100 }]];
        }
        if (statement.startsWith('SELECT COALESCE(SUM(') && statement.includes('FROM shift_payments')) {
            return [[{ inflow: 50, outflow: 0 }]];
        }
        if (statement === 'SELECT opening_balance FROM cash_shifts WHERE id = ? LIMIT 1') {
            return [[{ opening_balance: 100 }]];
        }
        if (statement.includes('AS total FROM cash_shifts')) return [[{ total: 0 }]];
        return unexpectedSql(statement);
    });
    installPool(t, tracked);
    installAudit(t, async () => {});

    // Expected 150, counted 0 (-150 > 100): over the limit of the shift.
    const response = await runHandler(closeShift, {
        params: { id: 'shift-1' },
        body: { actual_balance: 0 },
        user: { id: 'user-1' }
    });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, 'difference_needs_approval');
    assert.equal(response.body.difference, -150);
    assert.equal(response.body.limit, 100);
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
    assert.equal(tracked.calls.some(({ statement }) => statement.includes('lim.difference_limit')), false);
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('UPDATE')), false);
});

test('addShiftPayment rolls back and returns 404 when the shift is closed or absent', async (t) => {
    const tracked = createTrackedConnection((statement) => {
        if (statement === 'SELECT id, difference_limit FROM cash_shifts WHERE id = ? AND status = "open" LIMIT 1 FOR UPDATE') return [[]];
        return unexpectedSql(statement);
    });
    installPool(t, tracked);

    const response = await runHandler(addShiftPayment, {
        params: { id: 'shift-closed' },
        body: { order_id: 'order-1', amount: 50 }
    });

    assert.equal(response.status, 404);
    assert.equal(response.body.error, 'not_found');
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('INSERT INTO shift_payments')), false);
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
});

test('addShiftPayment replays an existing order payment without inserting again', async (t) => {
    let auditCalls = 0;
    const tracked = createTrackedConnection((statement) => {
        if (statement === 'SELECT id, difference_limit FROM cash_shifts WHERE id = ? AND status = "open" LIMIT 1 FOR UPDATE') {
            return [[{ id: 'shift-1' }]];
        }
        if (statement.startsWith('SELECT id FROM shift_payments')) return [[{ id: 'payment-existing' }]];
        if (statement.startsWith('SELECT COALESCE(SUM(') && statement.includes('FROM shift_payments')) {
            return [[{ inflow: 40, outflow: 0 }]];
        }
        if (statement === 'SELECT opening_balance FROM cash_shifts WHERE id = ? LIMIT 1') {
            return [[{ opening_balance: 100 }]];
        }
        return unexpectedSql(statement);
    });
    installPool(t, tracked);
    installAudit(t, async () => {
        auditCalls += 1;
    });

    const response = await runHandler(addShiftPayment, {
        params: { id: 'shift-1' },
        body: { order_id: 'order-1', payment_method: 'cash', amount: 40, type: 'sale' }
    });

    assert.deepEqual(response, {
        status: 200,
        body: { id: 'payment-existing', expected_balance: 140, idempotent_replay: true }
    });
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('INSERT INTO shift_payments')), false);
    assert.equal(auditCalls, 0);
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 1, rollback: 0, release: 1 });
});

test('addShiftPayment rolls back and releases when the insert SQL fails', async (t) => {
    const expectedError = new Error('insert failed');
    const tracked = createTrackedConnection((statement) => {
        if (statement === 'SELECT id, difference_limit FROM cash_shifts WHERE id = ? AND status = "open" LIMIT 1 FOR UPDATE') {
            return [[{ id: 'shift-1' }]];
        }
        if (statement.startsWith('INSERT INTO shift_payments')) throw expectedError;
        return unexpectedSql(statement);
    });
    installPool(t, tracked);

    await assert.rejects(
        runHandler(addShiftPayment, {
            params: { id: 'shift-1' },
            body: { amount: 40 }
        }),
        (error) => error === expectedError
    );
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
});

// ADR-037: a register that never closed starts from zero, and the cash that moved with it closed is declared.
function openShiftWithoutCloses({ treasuryBalance = 1000 } = {}) {
    return createTrackedConnection((statement) => {
        if (statement === 'SELECT * FROM cash_registers WHERE id = ? FOR UPDATE') return [[{ id: 'register-1', status: 'closed' }]];
        if (statement.startsWith('SELECT actual_balance FROM cash_shifts')) return [[]];
        if (statement.includes('AS total FROM cash_shifts')) return [[{ total: 0 }]];
        if (statement.includes('lim.difference_limit')) return [[{ difference_limit: 5000 }]];
        if (statement === 'SELECT code FROM chart_of_accounts WHERE code = ? FOR UPDATE') return [[{ code: '1.1.01.02' }]];
        if (statement.includes('FROM journal_entry_lines WHERE account_code = ? FOR SHARE')) return [[{ balance: treasuryBalance }]];
        if (statement.startsWith('INSERT INTO cash_shifts')) return [{ affectedRows: 1 }];
        if (statement.startsWith('UPDATE cash_registers')) return [{ affectedRows: 1 }];
        return unexpectedSql(statement);
    });
}

test('openShift of a register without closes with cash and nothing declared answers 409 unconfirmed', async (t) => {
    const tracked = openShiftWithoutCloses();
    installPool(t, tracked);
    installAudit(t, async () => {});

    const response = await runHandler(openShift, {
        params: { id: 'register-1' },
        body: { opening_balance: 500 },
        user: { id: 'user-1' }
    });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, 'opening_difference_unconfirmed');
    assert.equal(response.body.difference, 500);
    assert.equal(response.body.last_closing_balance, 0);
    assert.equal(response.body.expected_opening, 0);
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('INSERT')), false);
});

test('openShift by an administrator declaring the change from Caja 2 posts the transfer and no difference', async (t) => {
    let auditCall;
    const tracked = openShiftWithoutCloses({ treasuryBalance: 800 });
    installPool(t, tracked);
    installAudit(t, async (data) => {
        auditCall = data;
    });
    const { default: accountingService } = await import('../services/accounting.service.js');
    const posted = t.mock.method(accountingService, 'createJournalEntryIfAny', async (_connection, entry) => (
        entry.lines.some((line) => line.debit > 0) ? { id: 'entry-t' } : null
    ));

    const response = await runHandler(openShift, {
        params: { id: 'register-1' },
        body: { opening_balance: 500, float_from_treasury: 500 },
        user: { id: 'admin-1', role: 'admin' }
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.opening_difference, 0);
    // Caja 2 is locked, then its balance read, before the register.
    const statements = tracked.calls.map(({ statement }) => statement);
    assert.ok(statements.indexOf('SELECT code FROM chart_of_accounts WHERE code = ? FOR UPDATE') < statements.indexOf('SELECT * FROM cash_registers WHERE id = ? FOR UPDATE'));
    assert.ok(statements.some((statement) => statement.includes('FROM journal_entry_lines WHERE account_code = ? FOR SHARE')));
    assert.equal(posted.mock.calls.length, 3);
    const [, retiro] = posted.mock.calls[0].arguments;
    assert.equal(retiro.lines.every((line) => line.debit === 0 && line.credit === 0), true);
    const [, cambio] = posted.mock.calls[1].arguments;
    assert.deepEqual([cambio.reference_type, cambio.reference_id], ['treasury_transfer', response.body.id]);
    assert.deepEqual(cambio.lines.map((line) => [line.account_code, line.debit, line.credit]), [['1.1.01.01', 500, 0], ['1.1.01.02', 0, 500]]);
    const [, diferencia] = posted.mock.calls[2].arguments;
    assert.equal(diferencia.reference_type, 'cash_shift_open');
    assert.equal(diferencia.lines.every((line) => line.debit === 0 && line.credit === 0), true);
    assert.equal(auditCall.new_values.difference_posted, false);
    assert.equal(auditCall.new_values.float_from_treasury, 500);
    assert.equal(auditCall.new_values.withdrawn_to_treasury, 0);
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 1, rollback: 0, release: 1 });
});

test('openShift declaring a transfer with Caja 2 is refused to a user without permission before taking a connection', async (t) => {
    const tracked = openShiftWithoutCloses();
    installPool(t, tracked);

    const response = await runHandler(openShift, {
        params: { id: 'register-1' },
        body: { opening_balance: 0, withdrawn_to_treasury: 300 },
        user: { id: 'user-1' }
    });

    assert.equal(response.status, 403);
    assert.equal(response.body.error, 'transfer_declaration_not_allowed');
    assert.deepEqual(tracked.counts(), { begin: 0, commit: 0, rollback: 0, release: 0 });
    assert.equal(tracked.calls.length, 0);
});

test('closeShift above the limit without notes answers 400 even to an administrator, and closes with them', async (t) => {
    const tracked = createTrackedConnection((statement) => {
        if (statement === 'SELECT * FROM cash_shifts WHERE id = ? FOR UPDATE') {
            return [[{ id: 'shift-1', status: 'open', cash_register_id: 'register-1', expected_balance: 100, opening_balance: 100, difference_limit: 50 }]];
        }
        if (statement.startsWith('SELECT COALESCE(SUM(') && statement.includes('FROM shift_payments')) return [[{ inflow: 0, outflow: 0 }]];
        if (statement === 'SELECT opening_balance FROM cash_shifts WHERE id = ? LIMIT 1') return [[{ opening_balance: 100 }]];
        if (statement.startsWith("UPDATE cash_shifts SET status = 'closed'")) return [{ affectedRows: 1 }];
        if (statement.startsWith('UPDATE cash_registers')) return [{ affectedRows: 1 }];
        return unexpectedSql(statement);
    });
    installPool(t, tracked);
    installAudit(t, async () => {});
    const { default: accountingService } = await import('../services/accounting.service.js');
    t.mock.method(accountingService, 'createJournalEntryIfAny', async () => ({ id: 'entry-n' }));

    // Expected 100, counted 20: -80 against a limit of 50.
    const refused = await runHandler(closeShift, {
        params: { id: 'shift-1' },
        body: { actual_balance: 20 },
        user: { id: 'admin-1', role: 'admin' }
    });

    assert.equal(refused.status, 400);
    assert.equal(refused.body.error, 'difference_note_required');
    assert.equal(refused.body.difference, -80);
    assert.equal(refused.body.limit, 50);
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('UPDATE')), false);

    const closed = await runHandler(closeShift, {
        params: { id: 'shift-1' },
        body: { actual_balance: 20, notes: 'Billetes retirados por el dueño' },
        user: { id: 'admin-1', role: 'admin' }
    });

    assert.equal(closed.status, 200);
    assert.equal(closed.body.difference, -80);
    assert.deepEqual(tracked.counts(), { begin: 2, commit: 1, rollback: 1, release: 2 });
});

test('closeShift by a cashier whose small difference adds up with the day above the limit answers 409 with the accumulated', async (t) => {
    const tracked = createTrackedConnection((statement) => {
        if (statement === 'SELECT * FROM cash_shifts WHERE id = ? FOR UPDATE') {
            return [[{ id: 'shift-1', status: 'open', cash_register_id: 'register-1', expected_balance: 100, opening_balance: 100, difference_limit: 50 }]];
        }
        if (statement.startsWith('SELECT COALESCE(SUM(') && statement.includes('FROM shift_payments')) return [[{ inflow: 0, outflow: 0 }]];
        if (statement === 'SELECT opening_balance FROM cash_shifts WHERE id = ? LIMIT 1') return [[{ opening_balance: 100 }]];
        if (statement.includes('AS total FROM cash_shifts')) return [[{ total: 45 }]];
        return unexpectedSql(statement);
    });
    installPool(t, tracked);
    installAudit(t, async () => {});

    // -10 is within the limit of 50 by itself, but with the 45 of today it is 55.
    const response = await runHandler(closeShift, {
        params: { id: 'shift-1' },
        body: { actual_balance: 90 },
        user: { id: 'user-1' }
    });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, 'difference_needs_approval');
    assert.equal(response.body.difference, -10);
    assert.equal(response.body.limit, 50);
    assert.equal(response.body.accumulated, 45);
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('UPDATE')), false);
});

test('createCashTransaction by a cashier above the limit of the shift answers 409 and rolls back', async (t) => {
    const tracked = createTrackedConnection((statement) => {
        if (statement === 'SELECT current_shift_id, status FROM cash_registers WHERE id = ? FOR UPDATE') {
            return [[{ status: 'open', current_shift_id: 'shift-1' }]];
        }
        if (statement === 'SELECT difference_limit FROM cash_shifts WHERE id = ?') return [[{ difference_limit: 500 }]];
        return unexpectedSql(statement);
    });
    installPool(t, tracked);

    const response = await runHandler(createCashTransaction, {
        body: { register_id: 'register-1', type: 'expense', amount: 600, reason: 'Compra' },
        user: { id: 'user-1' }
    });

    assert.equal(response.status, 409);
    assert.equal(response.body.error, 'amount_needs_approval');
    assert.equal(response.body.limit, 500);
    assert.deepEqual(tracked.counts(), { begin: 1, commit: 0, rollback: 1, release: 1 });
    assert.equal(tracked.calls.some(({ statement }) => statement.startsWith('INSERT')), false);
});