import { randomUUID } from 'node:crypto';
import { supplierBankRefundCreateSchema } from '@wsm/common';
import pool from '../../config/db.js';
import accounting from '../../services/accounting.service.js';
import audit from '../../services/audit.service.js';
import { BUSINESS_TIME_ZONE } from '../../utils/businessDate.js';
import { businessError } from '../../utils/businessError.js';
import { claimIdempotentRequest, saveIdempotentResponse } from '../../utils/idempotency.js';
import { ACCOUNTS } from '../../utils/paymentAccounts.js';

const scope = 'supplier_bank_refund';

export async function listSupplierBankRefunds(supplierId) {
    const [rows] = await pool.query(
        `SELECT id, supplier_id, amount, date, description, reference_id AS bank_reference
         FROM transactions WHERE supplier_id = ? AND type = ? ORDER BY date, created_at, id`, [supplierId, scope]
    );
    return rows;
}

export async function registerSupplierBankRefund(input, userId, ipAddress = null) {
    const parsed = supplierBankRefundCreateSchema.safeParse(input);
    if (!parsed.success) throw businessError(400, { error: 'invalid_refund', message: 'Revisá los datos de la acreditación bancaria.' });
    const data = parsed.data;
    const { supplier_id, bank_reference, currency, amount, credited_on, idempotency_key } = data;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TIME_ZONE }).format(new Date());
    if (credited_on > today) throw businessError(400, { error: 'future_credit', message: 'La fecha de acreditación no puede ser futura.' });

    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        const { replay } = await claimIdempotentRequest(connection, scope, idempotency_key, data);
        if (replay) {
            await connection.commit();
            return replay;
        }
        const [[supplier]] = await connection.query(
            'SELECT account_balance FROM suppliers WHERE id = ? AND deleted_at IS NULL FOR UPDATE', [supplier_id]
        );
        if (!supplier) throw businessError(404, { error: 'supplier_not_found', message: 'No se encontró el proveedor.' });
        const [[settings]] = await connection.query('SELECT default_currency FROM company_settings WHERE id = 1 FOR SHARE');
        if (currency !== settings?.default_currency?.trim().toUpperCase()) {
            throw businessError(409, { error: 'currency_mismatch', message: 'El reintegro debe estar acreditado en la moneda de la cuenta corriente.' });
        }
        // Every refund of this supplier takes its lock before checking the bank reference or balance.
        const [[duplicate]] = await connection.query(
            'SELECT id FROM transactions WHERE reference_id = ? AND type = ? AND supplier_id = ? LIMIT 1', [bank_reference, scope, supplier_id]
        );
        if (duplicate) throw businessError(409, { error: 'duplicate_bank_reference', message: 'Ya registraste esa referencia bancaria para este proveedor.' });
        const balanceCents = Math.round(Number(supplier.account_balance) * 100);
        const amountCents = Math.round(amount * 100);
        if (amountCents > -balanceCents) {
            throw businessError(409, { error: 'insufficient_supplier_credit', message: 'El reintegro supera el saldo a favor disponible.' });
        }
        const id = randomUUID();
        const date = new Date(`${credited_on}T00:00:00`);
        const description = `Reintegro bancario de proveedor (${currency}) · ${bank_reference}`;
        await connection.query(
            `INSERT INTO transactions (id, supplier_id, type, amount, date, payment_method, reference_id, description)
             VALUES (?, ?, ?, ?, ?, 'bank', ?, ?)`, [id, supplier_id, scope, amount, date, bank_reference, description]
        );
        await connection.query('UPDATE suppliers SET account_balance = account_balance + ? WHERE id = ?', [amount, supplier_id]);
        const entryId = await accounting.createJournalEntry(connection, {
            date, description, reference_type: scope, reference_id: id,
            lines: [
                { account_code: ACCOUNTS.BANK, debit: amount, credit: 0 },
                { account_code: ACCOUNTS.SUPPLIERS, debit: 0, credit: amount },
            ],
        });
        const response = {
            id, supplier_id, amount, currency, credited_on, bank_reference,
            account_balance: (balanceCents + amountCents) / 100, journal_entry_id: entryId,
        };
        await audit.log({
            user_id: userId || null, action: 'SUPPLIER_BANK_REFUND', entity_type: 'transaction', entity_id: id,
            new_values: response, ip_address: ipAddress,
        }, connection);
        await saveIdempotentResponse(connection, scope, idempotency_key, response);
        await connection.commit();
        return response;
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}
