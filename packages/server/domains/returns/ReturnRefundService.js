import crypto from 'crypto';
import pool from '../../config/db.js';
import auditService from '../../services/audit.service.js';
import accountingService from '../../services/accounting.service.js';
import { lockDrawerShiftFirst, recordDrawerOutflow } from '../../services/cashShift.service.js';
import { clientBalanceOn } from '../../services/client.service.js';
import { businessError } from '../../utils/businessError.js';
import { ACCOUNTS } from '../../utils/paymentAccounts.js';

const cents = (value) => Math.round(Number(value || 0) * 100);
const money = (value) => value.toFixed(2);

const METHOD_LABELS = { cash: 'efectivo', transfer: 'transferencia' };

/**
 * Money handed back to a customer for an approved return (plan integral, 3.5).
 *
 * Approving a return already issued its credit note: the customer holds that amount as
 * credit. A refund pays that credit out, in cash from an open shift or by bank transfer.
 * Whatever is not refunded stays as credit in the customer's account.
 *
 * Limits: never more than the return's amount minus what it already refunded, and, for a
 * customer with an account, never more than the credit the account holds (the note of a
 * sale left on account only cancels the debt: there is nothing to pay out).
 */
class ReturnRefundService {
    async listRefunds(returnId) {
        const [rows] = await pool.query(
            `SELECT rr.*, u.name AS created_by_name
             FROM client_return_refunds rr
             LEFT JOIN users u ON u.id = rr.created_by
             WHERE rr.return_id = ?
             ORDER BY rr.created_at, rr.id`,
            [returnId]
        );
        return rows;
    }

    async refundReturn(returnId, data, { userId = null, ipAddress = null } = {}) {
        const method = data.method;
        const key = data.idempotency_key || null;
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            // Lock order: shift (AUD-022, as every cash movement), return, client, refunds. Every lock
            // is taken before the first plain read, so the balance is read after any other refund of
            // this customer committed.
            if (method === 'cash') await lockDrawerShiftFirst(connection, data.cash_register_id || null);
            const [returns] = await connection.query('SELECT * FROM client_returns WHERE id = ? AND deleted_at IS NULL FOR UPDATE', [returnId]);
            const returnRow = returns[0];
            if (!returnRow) throw businessError(404, { error: 'not_found', message: 'Devolución no encontrada.' });

            if (key) {
                const [previous] = await connection.query('SELECT * FROM client_return_refunds WHERE idempotency_key = ? FOR UPDATE', [key]);
                if (previous.length > 0) {
                    const same = previous[0].return_id === returnId && previous[0].method === method
                        && (data.amount == null || cents(previous[0].amount) === cents(data.amount));
                    if (!same) {
                        throw businessError(409, { error: 'idempotency_key_reused', message: 'Ese reintegro ya se registró con otros datos. Actualizá la pantalla.' });
                    }
                    await connection.commit();
                    return { ...previous[0], amount: Number(previous[0].amount), idempotent_replay: true };
                }
            }

            if (returnRow.status !== 'approved') {
                throw businessError(409, { error: 'return_not_approved', message: 'Solo se reintegra una devolución aprobada.' });
            }
            if (returnRow.client_id) {
                await connection.query('SELECT id FROM clients WHERE id = ? FOR UPDATE', [returnRow.client_id]);
            }

            const [sumRows] = await connection.query(
                'SELECT amount FROM client_return_refunds WHERE return_id = ? FOR UPDATE',
                [returnId]
            );
            const refundedCents = sumRows.reduce((sum, row) => sum + cents(row.amount), 0);
            const remainingCents = cents(returnRow.total_amount) - refundedCents;
            if (remainingCents <= 0) {
                throw businessError(409, { error: 'return_fully_refunded', message: 'Esta devolución ya se reintegró completa.' });
            }
            const amountCents = data.amount == null ? remainingCents : cents(data.amount);
            if (amountCents <= 0) {
                throw businessError(400, { error: 'invalid_amount', message: 'El importe a reintegrar tiene que ser mayor que cero.' });
            }
            if (amountCents > remainingCents) {
                throw businessError(409, {
                    error: 'exceeds_return_balance',
                    message: `El reintegro supera lo que queda por reintegrar de la devolución ($ ${money(remainingCents / 100)}).`,
                    remaining: remainingCents / 100,
                });
            }

            if (returnRow.client_id) {
                const creditCents =-cents(await clientBalanceOn(connection, returnRow.client_id));
                if (amountCents > creditCents) {
                    const available = Math.max(creditCents, 0) / 100;
                    throw businessError(409, {
                        error: 'exceeds_client_credit',
                        message: available > 0
                            ? `El cliente tiene $ ${money(available)} a favor en su cuenta: no se puede reintegrar más que eso.`
                            : 'El cliente no tiene saldo a favor: el crédito de la devolución se aplicó a lo que debía en su cuenta.',
                        available,
                    });
                }
            }

            const amount = amountCents / 100;
            const refundId = crypto.randomUUID();
            const label = `Reintegro por devolución en ${METHOD_LABELS[method]}`;
            let shiftId = null;
            let shiftPaymentId = null;
            let ledgerReference = refundId;
            if (method === 'cash') {
                // The drawer line makes the refund show in the shift count. It fails without an
                // open shift or without enough cash.
                const drawer = await recordDrawerOutflow(connection, {
                    registerId: data.cash_register_id || null,
                    amount,
                    referenceId: refundId,
                    type: 'refund',
                });
                shiftId = drawer.shiftId;
                shiftPaymentId = drawer.paymentId;
                ledgerReference = drawer.paymentId;
            }

            await connection.query(
                `INSERT INTO client_return_refunds
                    (id, return_id, method, amount, shift_id, shift_payment_id, reference, notes, idempotency_key, created_by)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [refundId, returnId, method, amount, shiftId, shiftPaymentId, data.reference || null, data.notes || null, key, userId]
            );
            // The customer's account: the refund uses up the credit the note gave.
            await connection.query(
                `INSERT INTO transactions (id, type, amount, description, payment_method, reference_id, client_id)
                 VALUES (?, 'refund', ?, ?, ?, ?, ?)`,
                [crypto.randomUUID(), amount, label, method, ledgerReference, returnRow.client_id || null]
            );
            const journalEntryId = await accountingService.createJournalEntry(connection, {
                date: new Date(),
                description: label,
                reference_type: 'client_return_refund',
                reference_id: refundId,
                lines: [
                    { account_code: ACCOUNTS.RECEIVABLES, debit: amount, credit: 0, notes: 'Crédito del cliente pagado' },
                    { account_code: method === 'cash' ? ACCOUNTS.CASH : ACCOUNTS.BANK, debit: 0, credit: amount, notes: label },
                ],
            });

            const result = {
                id: refundId,
                return_id: returnId,
                method,
                amount,
                shift_id: shiftId,
                shift_payment_id: shiftPaymentId,
                reference: data.reference || null,
                refunded_amount: (refundedCents + amountCents) / 100,
                remaining_amount: (remainingCents - amountCents) / 100,
            };
            await auditService.log({
                user_id: userId,
                action: 'REFUND_CLIENT_RETURN',
                entity_type: 'client_return',
                entity_id: returnId,
                new_values: { ...result, journal_entry_id: journalEntryId?.id || journalEntryId || null },
                ip_address: ipAddress,
            }, connection);
            await connection.commit();
            return result;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }
}

export default new ReturnRefundService();
