import crypto from 'crypto';
import pool from '../config/db.js';
import auditService from './audit.service.js';
import { calculateShiftExpectedBalance } from './cashShift.service.js';
import { businessError } from '../utils/businessError.js';
import accountingService from './accounting.service.js';
import { ACCOUNTS, receiptAccountFor } from '../utils/paymentAccounts.js';

// Ledger side of a non-sale drawer movement (sales are posted by their invoice payments,
// posting them here too would count them twice).
async function postCashMovement(connection, { type, method, amount, referenceId, description }) {
    const money = receiptAccountFor(method || 'cash');
    const counterpart = {
        refund: ACCOUNTS.RECEIVABLES,       // money handed back to a client against their credit
        expense: ACCOUNTS.GENERAL_EXPENSES,
        income: ACCOUNTS.OTHER_INCOME,
    }[type];
    if (!counterpart) return;
    const moneyIn = type === 'income';
    await accountingService.createJournalEntryIfAny(connection, {
        date: new Date(),
        description,
        reference_type: 'cash_movement',
        reference_id: referenceId,
        lines: [
            { account_code: moneyIn ? money : counterpart, debit: amount, credit: 0, notes: description },
            { account_code: moneyIn ? counterpart : money, debit: 0, credit: amount, notes: description },
        ],
    });
}

const roundMoney = (value) => Math.round(Number(value || 0) * 100) / 100;
const DEFAULT_DIFFERENCE_LIMIT = 5000;

// The limit in force (ADR-036): the one the last shift was opened with. Before any shift carried
// one, the value of the business settings, and without that row, the default of its column.
const CURRENT_LIMIT_SQL = `COALESCE(
    (SELECT lim.difference_limit FROM cash_shifts lim WHERE lim.difference_limit IS NOT NULL ORDER BY lim.opened_at DESC, lim.id LIMIT 1),
    (SELECT cash_difference_approval_limit FROM company_settings LIMIT 1),
    ${DEFAULT_DIFFERENCE_LIMIT})`;

async function currentDifferenceLimit(connection) {
    const [rows] = await connection.query(`SELECT ${CURRENT_LIMIT_SQL} AS difference_limit`);
    return Number(rows[0]?.difference_limit ?? DEFAULT_DIFFERENCE_LIMIT);
}

/**
 * ADR-035 and ADR-036: a count that differs from what was expected by more than the limit the
 * shift was opened with is not for a cashier alone. A manager, an administrator or whoever
 * keeps the books does it.
 */
function assertDifferenceAllowed(difference, limit, canApproveDifference) {
    if (canApproveDifference || difference === 0) return;
    if (Math.abs(difference) > limit) {
        throw businessError(409, {
            error: 'difference_needs_approval',
            message: `La diferencia con lo esperado es de $ ${Math.abs(difference).toFixed(2)} y supera el tope de $ ${limit.toFixed(2)} con el que se abrió la caja. Contá de nuevo; si la diferencia es real, lo tiene que hacer un gerente, un administrador o quien lleva la contabilidad.`,
            difference,
            limit,
        });
    }
}

// What a count missed (negative) or found over, posted so the ledger's cash is the cash counted.
async function postCountDifference(connection, { difference, referenceType, referenceId, moment }) {
    const amount = Math.abs(difference);
    const shortage = difference < 0;
    const label = `${shortage ? 'Faltante' : 'Sobrante'} de caja ${moment}`;
    return accountingService.createJournalEntryIfAny(connection, {
        date: new Date(),
        description: label,
        reference_type: referenceType,
        reference_id: referenceId,
        lines: [
            { account_code: shortage ? ACCOUNTS.CASH_SHORTAGES : ACCOUNTS.CASH, debit: amount, credit: 0, notes: label },
            { account_code: shortage ? ACCOUNTS.CASH : ACCOUNTS.CASH_SURPLUSES, debit: 0, credit: amount, notes: label },
        ],
    });
}

class CashRegisterService {
    async listCashRegisters() {
        const [rows] = await pool.query(`
        SELECT cr.*, cs.opened_at, cs.opening_balance, cs.expected_balance,
               cs.difference_limit,
               -- ADR-036: the limit in force, proposed when the next shift opens.
               ${CURRENT_LIMIT_SQL} AS current_difference_limit
        FROM cash_registers cr
        LEFT JOIN cash_shifts cs ON cr.current_shift_id = cs.id
        ORDER BY cr.name ASC
    `);
        return rows;
    }

    async listRegisterPayments(registerId) {
        const [rows] = await pool.query(`
        SELECT sp.*, cs.cash_register_id
        FROM shift_payments sp
        JOIN cash_shifts cs ON sp.shift_id = cs.id
        WHERE cs.cash_register_id = ?
        ORDER BY sp.created_at DESC
    `, [registerId]);
        return rows;
    }

    async getOpenShift(registerId) {
        const [registers] = await pool.query('SELECT * FROM cash_registers WHERE id = ? LIMIT 1', [registerId]);
        if (registers.length === 0) {
            throw businessError(404, { error: 'not_found', message: 'Caja no encontrada' });
        }

        const register = registers[0];
        if (!register.current_shift_id || register.status !== 'open') {
            throw businessError(404, { error: 'no_open_shift', message: 'La caja no tiene turno abierto' });
        }

        const [shifts] = await pool.query('SELECT * FROM cash_shifts WHERE id = ? AND status = "open" LIMIT 1', [register.current_shift_id]);
        if (shifts.length === 0) {
            throw businessError(404, { error: 'no_open_shift', message: 'La caja no tiene turno abierto' });
        }

        const shift = shifts[0];
        const summary = await calculateShiftExpectedBalance(pool, shift.id);
        // Only while still open: a shift closed concurrently keeps the balance its close recorded.
        await pool.query('UPDATE cash_shifts SET expected_balance = ? WHERE id = ? AND status = "open"', [summary.expected_balance, shift.id]);

        return {
            ...shift,
            ...summary
        };
    }

    // The actor (`openedBy`) is always the authenticated user, never the request body.
    async openShift(registerId, { openingBalance, openedBy, ipAddress, canApproveDifference = true, differenceLimit = null, confirmDifference = true }) {
        const connection = await pool.getConnection();

        try {
            await connection.beginTransaction();

            const [registers] = await connection.query('SELECT * FROM cash_registers WHERE id = ? FOR UPDATE', [registerId]);
            if (registers.length === 0) {
                throw businessError(404, { error: 'not_found', message: 'Caja no encontrada' });
            }

            if (registers[0].status === 'open') {
                throw businessError(409, { error: 'already_open', message: 'La caja ya tiene un turno abierto' });
            }

            // ADR-035 (usuario, 2026-11-29): the drawer opens with what the close before counted.
            // Any other amount is cash that went missing, or appeared, between the two counts.
            // Cents once: what is stored, compared and posted is the same amount.
            const openingAmount = roundMoney(openingBalance);
            const [previous] = await connection.query(
                "SELECT actual_balance FROM cash_shifts WHERE cash_register_id = ? AND status = 'closed' ORDER BY closed_at DESC, id LIMIT 1",
                [registerId]
            );
            const openingDifference = previous.length > 0 && previous[0].actual_balance != null
                ? roundMoney(openingAmount - Number(previous[0].actual_balance))
                : 0;
            // ADR-036 (usuario, 2026-11-29): the limit is set when the shift opens. It comes with
            // the one in force; another value is a change of policy, not for a cashier.
            const limitInForce = await currentDifferenceLimit(connection);
            const differenceLimitValue = differenceLimit == null ? limitInForce : roundMoney(differenceLimit);
            if (!canApproveDifference && differenceLimitValue !== limitInForce) {
                throw businessError(403, {
                    error: 'limit_change_not_allowed',
                    message: `El tope de diferencia vigente es de $ ${limitInForce.toFixed(2)}. Cambiarlo lo hace un gerente, un administrador o quien lleva la contabilidad.`,
                    limit: limitInForce,
                });
            }
            assertDifferenceAllowed(openingDifference, differenceLimitValue, canApproveDifference);
            // AUD-021: the opening count is blind (the screen does not show what the close before
            // counted). A count that differs is shown and has to be confirmed before it is posted.
            if (openingDifference !== 0 && !confirmDifference) {
                const lastCount = Number(previous[0].actual_balance);
                throw businessError(409, {
                    error: 'opening_difference_unconfirmed',
                    message: `Contaste $ ${openingAmount.toFixed(2)} y el último cierre de esta caja contó $ ${lastCount.toFixed(2)}: hay $ ${Math.abs(openingDifference).toFixed(2)} ${openingDifference < 0 ? 'menos' : 'más'}. Contá de nuevo. Si es correcto, confirmá y queda anotado como ${openingDifference < 0 ? 'faltante' : 'sobrante'} de caja.`,
                    difference: openingDifference,
                    last_closing_balance: lastCount,
                });
            }

            const shiftId = crypto.randomUUID();
            await connection.query(`
            INSERT INTO cash_shifts (id, cash_register_id, opened_by, opening_balance, expected_balance, status, opening_difference, difference_limit)
            VALUES (?, ?, ?, ?, ?, 'open', ?, ?)
        `, [shiftId, registerId, openedBy, openingAmount, openingAmount, openingDifference, differenceLimitValue]);
            const openingEntry = await postCountDifference(connection, {
                difference: openingDifference, referenceType: 'cash_shift_open', referenceId: shiftId, moment: 'entre el cierre anterior y la apertura',
            });

            await connection.query(
                'UPDATE cash_registers SET status = "open", current_shift_id = ? WHERE id = ?',
                [shiftId, registerId]
            );

            await auditService.log({
                user_id: openedBy,
                action: 'OPEN_SHIFT',
                entity_type: 'cash_shift',
                entity_id: shiftId,
                new_values: {
                    cash_register_id: registerId,
                    opening_balance: openingAmount,
                    opened_by: openedBy,
                    status: 'open',
                    opening_difference: openingDifference,
                    difference_limit: differenceLimitValue,
                    difference_posted: Boolean(openingEntry)
                },
                ip_address: ipAddress
            }, connection);
            await connection.commit();
            return { id: shiftId, success: true, opening_difference: openingDifference, difference_limit: differenceLimitValue };
        } catch (err) {
            await connection.rollback();
            throw err;
        } finally {
            connection.release();
        }
    }

    // The actor (`closedBy`) is always the authenticated user, never the request body.
    async closeShift(shiftId, { actualBalance, notes, closedBy, ipAddress, canCloseOthers = true, canApproveDifference = true }) {
        const connection = await pool.getConnection();

        try {
            await connection.beginTransaction();

            const [shifts] = await connection.query('SELECT * FROM cash_shifts WHERE id = ? FOR UPDATE', [shiftId]);
            if (shifts.length === 0) {
                throw businessError(404, { error: 'not_found', message: 'Turno no encontrado' });
            }

            const shift = shifts[0];
            if (shift.status !== 'open') {
                throw businessError(409, { error: 'already_closed', message: 'El turno ya esta cerrado' });
            }
            if (!canCloseOthers && shift.opened_by && shift.opened_by !== closedBy) {
                // The count is posted to the ledger: it is not for someone who did not hold the drawer.
                throw businessError(403, {
                    error: 'not_your_shift',
                    message: 'Este turno lo abrió otra persona: lo cierra quien lo abrió, un gerente o quien lleva la contabilidad.',
                });
            }

            const summary = await calculateShiftExpectedBalance(connection, shiftId);
            const expectedBalance = summary.expected_balance;
            const actualBalanceNumber = Number(actualBalance || 0);
            const difference = roundMoney(actualBalanceNumber - expectedBalance);
            // The limit this shift was opened with. A shift opened before ADR-036 uses the one in force.
            const limit = shift.difference_limit == null ? await currentDifferenceLimit(connection) : Number(shift.difference_limit);
            assertDifferenceAllowed(difference, limit, canApproveDifference);

            await connection.query(`
            UPDATE cash_shifts
            SET status = 'closed',
                closed_by = ?,
                closed_at = NOW(),
                expected_balance = ?,
                actual_balance = ?,
                difference = ?,
                notes = ?
            WHERE id = ?
        `, [closedBy, expectedBalance, actualBalanceNumber, difference, notes || null, shiftId]);

            await connection.query(
                'UPDATE cash_registers SET status = "closed", current_shift_id = NULL WHERE id = ?',
                [shift.cash_register_id]
            );

            // ADR-034 (usuario, 2026-11-29): what the count missed or found over is posted when
            // the shift closes, so the ledger's cash is the cash that was counted.
            const journalEntry = await postCountDifference(connection, {
                difference, referenceType: 'cash_shift_close', referenceId: shiftId, moment: 'al cerrar el turno',
            });

            await auditService.log({
                user_id: closedBy,
                action: 'CLOSE_SHIFT',
                entity_type: 'cash_shift',
                entity_id: shiftId,
                old_values: {
                    status: shift.status,
                    expected_balance: shift.expected_balance,
                    opening_balance: shift.opening_balance
                },
                new_values: {
                    status: 'closed',
                    expected_balance: expectedBalance,
                    actual_balance: actualBalanceNumber,
                    difference,
                    difference_posted: Boolean(journalEntry),
                    closed_by: closedBy,
                    notes: notes || null
                },
                ip_address: ipAddress
            }, connection);
            await connection.commit();
            return {
                success: true,
                expected_balance: expectedBalance,
                actual_balance: actualBalanceNumber,
                difference
            };
        } catch (err) {
            await connection.rollback();
            throw err;
        } finally {
            connection.release();
        }
    }

    // Idempotent per (shift, order, method, type): a replay answers the existing payment.
    async addShiftPayment(shiftId, { orderId, paymentMethod, amount, type, userId, ipAddress }) {
        const connection = await pool.getConnection();

        try {
            await connection.beginTransaction();

            const [shifts] = await connection.query(
                'SELECT id FROM cash_shifts WHERE id = ? AND status = "open" LIMIT 1 FOR UPDATE',
                [shiftId]
            );
            if (shifts.length === 0) {
                throw businessError(404, { error: 'not_found', message: 'Turno abierto no encontrado' });
            }

            if (orderId) {
                const resolvedMethod = paymentMethod || 'cash';
                const resolvedType = type || 'sale';
                const [existingPayments] = await connection.query(
                    `SELECT id
                 FROM shift_payments
                 WHERE shift_id = ? AND order_id = ? AND payment_method = ? AND type = ?
                 LIMIT 1`,
                    [shiftId, orderId, resolvedMethod, resolvedType]
                );
                if (existingPayments.length > 0) {
                    const summary = await calculateShiftExpectedBalance(connection, shiftId);
                    await connection.commit();
                    return {
                        id: existingPayments[0].id,
                        expected_balance: summary.expected_balance,
                        idempotent_replay: true
                    };
                }
            }

            if ((type || 'sale') !== 'sale' && paymentMethod === 'credit_account') {
                // A refund, expense or income moves real money: "current account" is not a drawer method.
                throw businessError(400, { error: 'invalid_payment_method', message: 'Un reintegro, egreso o ingreso de caja no puede ser a cuenta corriente.' });
            }

            const paymentId = crypto.randomUUID();
            await connection.query(`
            INSERT INTO shift_payments (id, shift_id, order_id, payment_method, amount, type)
            VALUES (?, ?, ?, ?, ?, ?)
        `, [paymentId, shiftId, orderId || null, paymentMethod || 'cash', amount || 0, type || 'sale']);
            if (type === 'refund') {
                // A refund pays back the credit a client holds: it belongs in their account.
                let clientId = null;
                if (orderId) {
                    const [orders] = await connection.query('SELECT client_id FROM orders WHERE id = ?', [orderId]);
                    clientId = orders[0]?.client_id || null;
                }
                await connection.query(
                    `INSERT INTO transactions (id, type, amount, description, payment_method, reference_id, client_id)
                     VALUES (?, 'refund', ?, ?, ?, ?, ?)`,
                    [crypto.randomUUID(), Number(amount || 0), 'Reintegro a cliente', paymentMethod || 'cash', paymentId, clientId]
                );
            }
            await postCashMovement(connection, {
                type: type || 'sale',
                method: paymentMethod || 'cash',
                amount: Number(amount || 0),
                referenceId: paymentId,
                description: `Caja: ${type === 'refund' ? 'reintegro a cliente' : type === 'expense' ? 'egreso' : 'ingreso'}${orderId ? ` (pedido ${orderId.slice(0, 8)})` : ''}`,
            });

            const summary = await calculateShiftExpectedBalance(connection, shiftId);
            await connection.query(
                'UPDATE cash_shifts SET expected_balance = ? WHERE id = ?',
                [summary.expected_balance, shiftId]
            );

            await auditService.log({
                user_id: userId,
                action: 'ADD_SHIFT_PAYMENT',
                entity_type: 'shift_payment',
                entity_id: paymentId,
                new_values: {
                    shift_id: shiftId,
                    order_id: orderId || null,
                    payment_method: paymentMethod || 'cash',
                    amount: amount || 0,
                    type: type || 'sale',
                    expected_balance: summary.expected_balance
                },
                ip_address: ipAddress
            }, connection);
            await connection.commit();
            return { id: paymentId, expected_balance: summary.expected_balance };
        } catch (err) {
            await connection.rollback();
            throw err;
        } finally {
            connection.release();
        }
    }

    async createCashTransaction({ registerId, type, amount, reason, notes, userId, ipAddress }) {
        const connection = await pool.getConnection();

        try {
            await connection.beginTransaction();

            const [registers] = await connection.query(
                'SELECT current_shift_id, status FROM cash_registers WHERE id = ? FOR UPDATE',
                [registerId]
            );
            if (registers.length === 0) {
                throw businessError(404, { error: 'not_found', message: 'Caja no encontrada' });
            }
            if (registers[0].status !== 'open' || !registers[0].current_shift_id) {
                throw businessError(409, { error: 'closed_register', message: 'La caja debe estar abierta para registrar movimientos' });
            }

            const paymentType = type === 'income' ? 'income' : 'expense';
            const shiftId = registers[0].current_shift_id;
            const paymentId = crypto.randomUUID();

            await connection.query(`
            INSERT INTO shift_payments (id, shift_id, payment_method, amount, type)
            VALUES (?, ?, 'cash', ?, ?)
        `, [paymentId, shiftId, amount, paymentType]);

            await connection.query(`
            INSERT INTO transactions (id, type, amount, description, reference_id)
            VALUES (?, 'adjustment', ?, ?, ?)
        `, [
                crypto.randomUUID(),
                amount,
                `${type === 'income' ? 'Ingreso' : 'Egreso'} de caja: ${reason}${notes ? ` (${notes})` : ''}`,
                paymentId
            ]);
            await postCashMovement(connection, {
                type: paymentType,
                method: 'cash',
                amount: Number(amount),
                referenceId: paymentId,
                description: `${paymentType === 'income' ? 'Ingreso' : 'Egreso'} de caja: ${reason}`,
            });

            const summary = await calculateShiftExpectedBalance(connection, shiftId);
            await connection.query(
                'UPDATE cash_shifts SET expected_balance = ? WHERE id = ?',
                [summary.expected_balance, shiftId]
            );

            await auditService.log({
                user_id: userId,
                action: 'CREATE_CASH_TRANSACTION',
                entity_type: 'transaction',
                entity_id: paymentId,
                new_values: {
                    register_id: registerId,
                    shift_id: shiftId,
                    type: paymentType,
                    amount,
                    reason,
                    notes: notes || null,
                    expected_balance: summary.expected_balance
                },
                ip_address: ipAddress
            }, connection);
            await connection.commit();

            return { id: paymentId, success: true, expected_balance: summary.expected_balance };
        } catch (err) {
            await connection.rollback();
            throw err;
        } finally {
            connection.release();
        }
    }
}

export default new CashRegisterService();
