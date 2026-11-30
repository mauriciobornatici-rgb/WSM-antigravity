import crypto from 'crypto';
import { businessError } from '../utils/businessError.js';

const roundMoney = (value) => Math.round(Number(value || 0) * 100) / 100;

// `locking`: read the latest committed rows (needed when the transaction already took an
// older snapshot before locking the shift, e.g. recordDrawerMovement).
export async function calculateShiftExpectedBalance(connection, shiftId, { locking = false } = {}) {
    const lock = locking ? ' FOR SHARE' : '';
    const [payments] = await connection.query(`
        SELECT
            COALESCE(SUM(CASE WHEN payment_method = 'cash' AND type IN ('sale', 'collection', 'income', 'transfer_in') THEN amount ELSE 0 END), 0) AS inflow,
            COALESCE(SUM(CASE WHEN payment_method = 'cash' AND type IN ('refund', 'expense', 'transfer_out') THEN amount ELSE 0 END), 0) AS outflow
        FROM shift_payments
        WHERE shift_id = ?${lock}
    `, [shiftId]);

    const [shifts] = await connection.query(
        `SELECT opening_balance FROM cash_shifts WHERE id = ? LIMIT 1${lock}`,
        [shiftId]
    );
    const openingBalance = shifts.length > 0 ? Number(shifts[0].opening_balance || 0) : 0;
    const inflow = Number(payments[0]?.inflow || 0);
    const outflow = Number(payments[0]?.outflow || 0);
    return {
        opening_balance: openingBalance,
        inflow,
        outflow,
        expected_balance: roundMoney(openingBalance + inflow - outflow)
    };
}

/**
 * Cash physically taken out of the drawer for a payment posted elsewhere (e.g. a supplier
 * paid in cash, ADR-014): one 'expense' line in the open shift so the drawer count and the
 * ledger agree, with no second posting. Runs in the caller's transaction.
 */
export async function recordDrawerOutflow(connection, { registerId = null, amount, referenceId = null, type = 'expense', orderId = null }) {
    return recordDrawerMovement(connection, { registerId, amount, referenceId, type, direction: 'out', orderId });
}

/**
 * ADR-037 (usuario, 2026-11-29): every collection in cash needs an open register and stays in
 * its shift, so the cash count expects it. `amount` is ALL the cash of one operation (call it
 * once per operation, not per payment line). No entry of its own: the collection posts the
 * ledger. Runs in the caller's transaction.
 * - Without an order (a collection of an invoice or of a sale on account): a 'collection' line.
 * - Invoicing an order: a 'sale' line for the order, less the cash the order already left in
 *   any shift (a counter sale invoiced later already has its cash there).
 */
export async function recordDrawerCollection(connection, { registerId = null, amount, orderId = null }) {
    let value = roundMoney(amount);
    if (orderId) {
        const [rows] = await connection.query(
            "SELECT COALESCE(SUM(amount), 0) AS recorded FROM shift_payments WHERE order_id = ? AND payment_method = 'cash' AND type = 'sale'",
            [orderId]
        );
        value = roundMoney(value - Number(rows[0]?.recorded || 0));
    }
    if (value <= 0) return { alreadyRecorded: true };
    return recordDrawerMovement(connection, {
        registerId, amount: value, referenceId: null, type: orderId ? 'sale' : 'collection', direction: 'in', orderId,
    });
}

/**
 * Lock order (AUD-022): the shift goes FIRST, as the POS checkout takes it, before any document,
 * customer, stock or numbering lock. An operation that will move drawer cash calls this right
 * after BEGIN. It is tolerant on purpose: with no open shift, or more than one and none chosen,
 * it locks nothing and the movement itself refuses later with its own message (or needs no
 * shift at all, e.g. a counter sale whose cash is already in its shift).
 */
export async function lockDrawerShiftFirst(connection, registerId = null) {
    const [rows] = registerId
        ? await connection.query("SELECT id FROM cash_shifts WHERE cash_register_id = ? AND status = 'open'", [registerId])
        : await connection.query("SELECT id FROM cash_shifts WHERE status = 'open'");
    if (rows.length !== 1) return null;
    await connection.query('SELECT id FROM cash_shifts WHERE id = ? FOR UPDATE', [rows[0].id]);
    return rows[0].id;
}

// Cash put into the drawer from another fund (e.g. from "Caja 2", ADR-015).
export async function recordDrawerInflow(connection, { registerId = null, amount, referenceId = null }) {
    return recordDrawerMovement(connection, { registerId, amount, referenceId, type: 'transfer_in', direction: 'in' });
}

async function recordDrawerMovement(connection, { registerId, amount, referenceId, type, direction, orderId = null }) {
    // Find the open shift without locking (a locking scan over cash_shifts would lock every
    // historical shift and stall the POS), then lock only that row and re-check it is open.
    let shiftRows;
    if (registerId) {
        [shiftRows] = await connection.query(
            "SELECT id FROM cash_shifts WHERE cash_register_id = ? AND status = 'open'",
            [registerId]
        );
    } else {
        [shiftRows] = await connection.query("SELECT id FROM cash_shifts WHERE status = 'open'");
    }
    if (shiftRows.length === 0) {
        throw businessError(409, {
            error: 'no_open_cash_register',
            message: direction === 'in'
                ? 'Para cobrar en efectivo tiene que haber una caja abierta: abrila en Gestión de Caja.'
                : 'Para pagar en efectivo tiene que haber una caja abierta.',
        });
    }
    if (shiftRows.length > 1) {
        throw businessError(409, {
            error: 'cash_register_required',
            message: direction === 'in' ? 'Hay más de una caja abierta: elegí a cuál entra el efectivo.' : 'Hay más de una caja abierta: elegí de cuál sale el efectivo.',
        });
    }
    const shiftId = shiftRows[0].id;
    const [locked] = await connection.query("SELECT id FROM cash_shifts WHERE id = ? AND status = 'open' FOR UPDATE", [shiftId]);
    if (locked.length === 0) {
        throw businessError(409, { error: 'no_open_cash_register', message: 'La caja se cerró mientras se registraba el movimiento: abrila de nuevo.' });
    }
    const before = await calculateShiftExpectedBalance(connection, shiftId, { locking: true });
    const value = roundMoney(amount);
    if (direction === 'out' && value > before.expected_balance + 0.001) {
        throw businessError(409, { error: 'insufficient_cash', message: `No hay efectivo suficiente en la caja (disponible ${before.expected_balance.toFixed(2)}).` });
    }
    let paymentId = crypto.randomUUID();
    // Only a sale's own line adds up (a second cash part of one order in the same shift): any
    // other movement keeps a row of its own, which refunds point to.
    const [sameSale] = type === 'sale' && orderId
        ? await connection.query(
            "SELECT id FROM shift_payments WHERE shift_id = ? AND order_id = ? AND payment_method = 'cash' AND type = 'sale' LIMIT 1",
            [shiftId, orderId]
        )
        : [[]];
    if (sameSale.length > 0) {
        paymentId = sameSale[0].id;
        await connection.query('UPDATE shift_payments SET amount = amount + ? WHERE id = ?', [value, paymentId]);
    } else {
        await connection.query(
            "INSERT INTO shift_payments (id, shift_id, order_id, payment_method, amount, type) VALUES (?, ?, ?, 'cash', ?, ?)",
            [paymentId, shiftId, orderId, value, type]
        );
    }
    const summary = await calculateShiftExpectedBalance(connection, shiftId, { locking: true });
    await connection.query('UPDATE cash_shifts SET expected_balance = ? WHERE id = ?', [summary.expected_balance, shiftId]);
    return { shiftId, paymentId, expected_balance: summary.expected_balance, referenceId };
}


function shiftNotOpenError() {
    const err = new Error('El turno de caja no existe o no está abierto.');
    err.statusCode = 409;
    err.status = 'fail';
    err.errorCode = 'CASH_SHIFT_NOT_OPEN';
    return err;
}

/**
 * Locks the shift that will receive a sale's payments. A sale captured offline may
 * find its shift already closed: it then goes to the register's currently open shift
 * (ADR-008), and `reassigned` reports it for the audit trail.
 */
export async function lockOpenShift(connection, shiftId, { allowReassign = false } = {}) {
    const [shifts] = await connection.query(
        'SELECT id, status, cash_register_id FROM cash_shifts WHERE id = ? FOR UPDATE',
        [shiftId]
    );
    const shift = shifts[0];
    if (shift && String(shift.status).toLowerCase() === 'open') {
        return { shiftId: shift.id, reassigned: false };
    }
    if (!shift || !allowReassign) throw shiftNotOpenError();

    const [openShifts] = await connection.query(
        `SELECT id FROM cash_shifts
         WHERE cash_register_id = ? AND status = 'open'
         ORDER BY opened_at DESC, id
         LIMIT 1
         FOR UPDATE`,
        [shift.cash_register_id]
    );
    if (openShifts.length === 0) throw shiftNotOpenError();
    return { shiftId: openShifts[0].id, reassigned: true, originalShiftId: shift.id };
}

/**
 * Records a sale's payments in a shift, one line per method (split lines of the same
 * method are added up), skipping methods already recorded for that order so a replay
 * is idempotent. Updates the shift's expected balance. Runs in the caller's transaction.
 */
export async function recordShiftSalePayments(connection, { shiftId, orderId, payments }) {
    const byMethod = new Map();
    for (const payment of payments || []) {
        const amount = roundMoney(payment.amount);
        if (!payment.method || amount <= 0) continue;
        byMethod.set(payment.method, roundMoney((byMethod.get(payment.method) || 0) + amount));
    }

    // Looked up by order, in ANY shift: a replay may land in a different (reassigned)
    // shift than the attempt that already recorded the cash, which must not count twice.
    const [existing] = await connection.query(
        "SELECT payment_method FROM shift_payments WHERE order_id = ? AND type = 'sale'",
        [orderId]
    );
    const alreadyRecorded = new Set(existing.map((row) => row.payment_method));

    const inserted = [];
    for (const [method, amount] of byMethod) {
        if (alreadyRecorded.has(method)) continue;
        const id = crypto.randomUUID();
        await connection.query(
            "INSERT INTO shift_payments (id, shift_id, order_id, payment_method, amount, type) VALUES (?, ?, ?, ?, ?, 'sale')",
            [id, shiftId, orderId, method, amount]
        );
        inserted.push({ id, payment_method: method, amount });
    }

    const summary = await calculateShiftExpectedBalance(connection, shiftId);
    await connection.query('UPDATE cash_shifts SET expected_balance = ? WHERE id = ?', [summary.expected_balance, shiftId]);
    return { inserted, expected_balance: summary.expected_balance };
}
