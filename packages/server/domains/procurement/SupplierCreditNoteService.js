import crypto from 'crypto';
import pool from '../../config/db.js';
import auditService from '../../services/audit.service.js';
import accountingService from '../../services/accounting.service.js';
import { businessError } from '../../utils/businessError.js';
import { ACCOUNTS } from '../../utils/paymentAccounts.js';
import { normalizeVoucherNumber, purchaseDocumentAmounts, vatCreditByAccount } from './purchaseDocumentAmounts.js';
import { supplierCreditVatLimitError } from '@wsm/common';
import { getSupplierCreditNoteBasis } from './supplierCreditNoteBasis.js';

async function updatePaymentStatus(connection, invoiceId, invoiceCents, creditedCents) {
    const [[row]] = await connection.query(
        'SELECT COALESCE(SUM(amount), 0) AS paid FROM supplier_payments WHERE supplier_invoice_id = ?', [invoiceId]
    );
    const settled = Math.round(Number(row.paid) * 100) + creditedCents;
    const status = settled <= 0 ? 'pending' : (settled + 1 < invoiceCents ? 'partial' : 'paid');
    await connection.query('UPDATE supplier_invoices SET payment_status = ? WHERE id = ?', [status, invoiceId]);
    return status;
}

/**
 * A supplier's credit note for units its invoice charged beyond the delivery notes (ADR-029). It
 * goes against that invoice: it settles what the invoice left in "Notas de crédito a recibir"
 * (1.1.06.01), reverses its fiscal credit (Factura A or M) and lowers what we owe the supplier.
 */
export class SupplierCreditNoteService {
    async getCreditNotes(filters = {}) {
        const { supplier_id, supplier_invoice_id } = filters;
        let query = `
            SELECT scn.id, scn.supplier_id, scn.supplier_invoice_id, scn.credit_note_type, scn.credit_note_number, scn.issue_date,
                   scn.net_amount, scn.vat_amount, scn.other_taxes, scn.total_amount, scn.applied_amount, scn.notes, scn.created_at,
                   scn.corrected_at, scn.corrected_by, scn.correction_reason, scn.correction_entry_id,
                   s.name AS supplier_name, s.tax_id AS supplier_tax_id, si.invoice_type, si.invoice_number
            FROM supplier_credit_notes scn
            JOIN suppliers s ON s.id = scn.supplier_id
            JOIN supplier_invoices si ON si.id = scn.supplier_invoice_id
            WHERE 1=1
        `;
        const params = [];
        if (supplier_id) {
            query += ' AND scn.supplier_id = ?';
            params.push(supplier_id);
        }
        if (supplier_invoice_id) {
            query += ' AND scn.supplier_invoice_id = ?';
            params.push(supplier_invoice_id);
        }
        query += ' ORDER BY scn.issue_date DESC, scn.created_at DESC';
        const [rows] = await pool.query(query, params);
        return rows;
    }

    async createCreditNote(data, userId, ipAddress = null) {
        const { supplier_invoice_id, issue_date, notes } = data;
        // AUD-018: "1-123" and "0001-00000123" are the same voucher.
        const credit_note_number = normalizeVoucherNumber(data.credit_note_number);
        const { vatLines, net, vat, taxes, total } = purchaseDocumentAmounts(data);
        // The fiscal credit is reversed in the account of its rate: never a guessed 21 % (AUD-018).
        if (vat > 0 && !vatLines && (data.vat_rate == null || data.vat_rate === '')) {
            throw businessError(400, { error: 'invalid_vat_rate', message: 'Indicá la alícuota del IVA de la nota de crédito.' });
        }
        const creatorId = userId || null;
        const id = crypto.randomUUID();

        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();

            // Lock order as a supplier payment: the invoice, then its supplier. Every note of this
            // invoice waits here, so what is left to receive is read after the earlier ones.
            const [invoiceRows] = await connection.query(
                `SELECT id, supplier_id, invoice_type, invoice_number, status, total_amount, credit_expected_amount
                 FROM supplier_invoices WHERE id = ? FOR UPDATE`,
                [supplier_invoice_id]
            );
            const invoice = invoiceRows[0];
            if (!invoice) {
                throw businessError(404, { error: 'supplier_invoice_not_found', message: 'Factura de proveedor no encontrada.' });
            }
            if (String(invoice.status || '').toLowerCase() === 'cancelled') {
                throw businessError(409, { error: 'supplier_invoice_cancelled', message: 'La factura está anulada.' });
            }
            const [supplierRows] = await connection.query(
                'SELECT id FROM suppliers WHERE id = ? AND deleted_at IS NULL FOR UPDATE',
                [invoice.supplier_id]
            );
            if (supplierRows.length === 0) {
                throw businessError(404, { error: 'supplier_not_found', message: 'Proveedor no encontrado o eliminado.' });
            }
            // A credit note carries its invoice's letter (A with A, B with B, C with C, M with M).
            const type = data.credit_note_type || invoice.invoice_type;
            if (type !== invoice.invoice_type) {
                throw businessError(400, {
                    error: 'credit_note_type_mismatch',
                    message: `La nota de crédito de una factura ${invoice.invoice_type} también es ${invoice.invoice_type}.`,
                });
            }
            // A second click finds the first note: it says so, before what is left to receive (AUD-018).
            const [existing] = await connection.query(
                'SELECT id FROM supplier_credit_notes WHERE supplier_id = ? AND credit_note_type = ? AND active_number = ? LIMIT 1',
                [invoice.supplier_id, type, credit_note_number]
            );
            if (existing.length > 0) {
                throw businessError(409, {
                    error: 'duplicate_credit_note',
                    message: `La nota de crédito ${type} ${credit_note_number} ya está registrada para este proveedor.`,
                });
            }

            const basis = await getSupplierCreditNoteBasis(supplier_invoice_id, connection);
            // AUD-018: the notes of an invoice never add up to more than the invoice itself (a note
            // is a correction of its voucher).
            const invoiceCents = Math.round(Number(invoice.total_amount || 0) * 100);
            const creditedBeforeCents = invoiceCents - Math.round(basis.available_total * 100);
            if (creditedBeforeCents + Math.round(total * 100) > invoiceCents) {
                throw businessError(409, {
                    error: 'credit_note_exceeds_invoice',
                    message: `Las notas de crédito de la factura ${invoice.invoice_type} ${invoice.invoice_number} sumarían `
                        + `$${((creditedBeforeCents + Math.round(total * 100)) / 100).toFixed(2)} y la factura es de $${(invoiceCents / 100).toFixed(2)}.`,
                });
            }
            const pendingCents = Math.round(basis.pending_amount * 100);
            if (pendingCents <= 0) {
                throw businessError(409, {
                    error: 'no_credit_note_expected',
                    message: `La factura ${invoice.invoice_type} ${invoice.invoice_number} no tiene una nota de crédito a recibir pendiente.`,
                });
            }

            // What the note is worth against 1.1.06.01: its net, plus its VAT on a B or C note (the
            // invoice put that VAT in the cost). Up to what is left to receive; beyond that it is a
            // better price than invoiced (holding result). Less leaves the rest to receive.
            const givesCredit = type === 'A' || type === 'M';
            if (givesCredit) {
                if (!vatLines) {
                    throw businessError(400, { error: 'invalid_vat_rate', message: 'Indicá la alícuota de la nota de crédito, incluso cuando sea 0 %.' });
                }
                const message = supplierCreditVatLimitError(basis, (vatLines || []).map((line) => ({
                    vat_rate: line.vat_rate, net_amount: line.net, vat_amount: line.vat,
                })));
                if (message) throw businessError(409, { error: 'credit_note_exceeds_invoice_vat', message });
            }
            const baseCents = Math.round(net * 100) + (givesCredit ? 0 : Math.round(vat * 100));
            const appliedCents = Math.min(baseCents, pendingCents);
            const extraCents = baseCents - appliedCents;
            // AUD-018: more than expected is booked as a better price; a typo would book a gain, so
            // the user confirms it (the screen shows the difference first).
            if (extraCents > 0 && data.accept_excess !== true) {
                throw businessError(409, {
                    error: 'credit_note_exceeds_expected',
                    message: `La nota vale $${(baseCents / 100).toFixed(2)} y falta recibir $${(pendingCents / 100).toFixed(2)}: `
                        + `confirmá que los $${(extraCents / 100).toFixed(2)} de diferencia son un mejor precio.`,
                    excess_amount: extraCents / 100,
                });
            }

            await connection.query(
                `INSERT INTO supplier_credit_notes
                    (id, supplier_id, supplier_invoice_id, credit_note_type, credit_note_number, issue_date,
                     net_amount, vat_amount, other_taxes, total_amount, applied_amount, notes, created_by)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [id, invoice.supplier_id, supplier_invoice_id, type, credit_note_number, issue_date,
                    net, vat, taxes, total, appliedCents / 100, notes || null, creatorId]
            );
            for (const line of vatLines || []) {
                await connection.query(
                    `INSERT INTO supplier_credit_note_vat_lines (id, supplier_credit_note_id, vat_rate, net_amount, vat_amount)
                     VALUES (?, ?, ?, ?, ?)`,
                    [crypto.randomUUID(), id, line.vat_rate, line.net, line.vat]
                );
            }

            // The invoice is settled by what was paid and credited.
            const paymentStatus = await updatePaymentStatus(connection, supplier_invoice_id, invoiceCents, creditedBeforeCents + Math.round(total * 100));

            // Not a cash movement: an adjustment that lowers what we owe (it may go below zero: a
            // balance in our favour is real and must not vanish).
            await connection.query(
                `INSERT INTO transactions (id, type, amount, description, reference_id, supplier_id, date)
                 VALUES (?, 'adjustment', ?, ?, ?, ?, ?)`,
                [crypto.randomUUID(), total, `Nota de crédito ${type} ${credit_note_number} (factura ${invoice.invoice_number})`,
                    id, invoice.supplier_id, issue_date || new Date()]
            );
            await connection.query(
                'UPDATE suppliers SET account_balance = COALESCE(account_balance, 0) - ? WHERE id = ?',
                [total, invoice.supplier_id]
            );

            const rateLines = vatLines || [{ vat_rate: Number(data.vat_rate || 0), net, vat }];
            const creditByAccount = givesCredit ? vatCreditByAccount(rateLines) : new Map();
            const entryId = await accountingService.createJournalEntryIfAny(connection, {
                date: issue_date || new Date(),
                description: `Nota de crédito de proveedor ${type} ${credit_note_number}`,
                reference_type: 'supplier_credit_note',
                reference_id: id,
                lines: [
                    { account_code: ACCOUNTS.SUPPLIERS, debit: total, credit: 0, notes: 'Proveedores - Cuenta Corriente' },
                    {
                        account_code: ACCOUNTS.CREDIT_NOTES_TO_RECEIVE,
                        debit: 0,
                        credit: appliedCents / 100,
                        notes: `Nota de crédito a recibir de la factura ${invoice.invoice_type} ${invoice.invoice_number}`,
                    },
                    { account_code: ACCOUNTS.HOLDING_RESULT, debit: 0, credit: extraCents / 100, notes: 'Crédito mayor al esperado' },
                    ...[...creditByAccount.entries()].map(([account_code, credit]) => ({
                        account_code, debit: 0, credit: credit.amount, notes: `IVA Crédito Fiscal ${[...credit.rates].join(' / ')}% - nota de crédito`,
                    })),
                    ...(taxes > 0 ? [{ account_code: ACCOUNTS.WITHHOLDINGS, debit: 0, credit: taxes, notes: 'Percepciones - nota de crédito' }] : []),
                ],
            });

            const leftCents = pendingCents - appliedCents;
            await auditService.log({
                user_id: creatorId,
                action: 'CREATE_SUPPLIER_CREDIT_NOTE',
                entity_type: 'supplier_credit_note',
                entity_id: id,
                new_values: {
                    id,
                    supplier_id: invoice.supplier_id,
                    supplier_invoice_id,
                    credit_note_type: type,
                    credit_note_number,
                    issue_date,
                    net_amount: net,
                    vat_amount: vat,
                    other_taxes: taxes,
                    total_amount: total,
                    applied_amount: appliedCents / 100,
                    holding_result: extraCents / 100,
                    credit_left: leftCents / 100,
                    journal_entry_id: entryId,
                },
                ip_address: ipAddress,
            }, connection);
            await connection.commit();
            return {
                id,
                success: true,
                total_amount: total,
                applied_amount: appliedCents / 100,
                holding_result: extraCents / 100,
                credit_left: leftCents / 100,
                payment_status: paymentStatus,
            };
        } catch (err) {
            await connection.rollback();
            if (err?.code === 'ER_DUP_ENTRY') {
                throw businessError(409, { error: 'duplicate_credit_note', message: 'Esa nota de crédito ya está registrada para este proveedor.' });
            }
            if (err?.code === 'ER_LOCK_DEADLOCK' || err?.code === 'ER_LOCK_WAIT_TIMEOUT') {
                throw businessError(409, { error: 'busy', message: 'Otra operación estaba usando esta factura. Reintentá en unos segundos.' });
            }
            throw err;
        } finally {
            connection.release();
        }
    }

    async correctCreditNote(noteId, reason, userId, ipAddress = null) {
        const explanation = typeof reason === 'string' ? reason.trim() : '';
        if (!explanation || explanation.length > 500) throw businessError(400, { error: 'invalid_reason', message: 'Ingresá un motivo de hasta 500 caracteres.' });
        if (!userId) throw businessError(401, { error: 'unauthorized', message: 'Se requiere un usuario para registrar la corrección.' });

        // Resolve the immutable invoice ID before starting the transaction. The first read in it
        // locks the invoice, in the same order as supplier payments and creation of a note.
        const [[link]] = await pool.query('SELECT supplier_invoice_id FROM supplier_credit_notes WHERE id = ?', [noteId]);
        if (!link) throw businessError(404, { error: 'credit_note_not_found', message: 'Nota de crédito de proveedor no encontrada.' });
        const invoiceId = link.supplier_invoice_id;
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();
            const [[invoice]] = await connection.query('SELECT id, supplier_id, total_amount FROM supplier_invoices WHERE id = ? FOR UPDATE', [invoiceId]);
            if (!invoice) throw businessError(409, { error: 'missing_invoice', message: 'No se encontró la factura vinculada a la nota.' });
            const [[supplier]] = await connection.query('SELECT id FROM suppliers WHERE id = ? FOR UPDATE', [invoice.supplier_id]);
            const [[note]] = await connection.query('SELECT * FROM supplier_credit_notes WHERE id = ? AND supplier_invoice_id = ? FOR UPDATE', [noteId, invoiceId]);
            if (!note || !supplier || note.supplier_id !== invoice.supplier_id) {
                throw businessError(409, { error: 'supplier_mismatch', message: 'Revisá el proveedor y la factura vinculados a la nota.' });
            }
            if (note.corrected_at) {
                await connection.commit();
                return { id: noteId, correction_entry_id: note.correction_entry_id, already_corrected: true };
            }

            const description = `Corrección interna de la carga de NC ${note.credit_note_type} ${note.credit_note_number}`;
            const [originals] = await connection.query(`
                SELECT e.id, r.id AS reversal_id FROM journal_entries e
                LEFT JOIN journal_entries r ON r.reversal_of_entry_id = e.id
                WHERE e.reference_type = 'supplier_credit_note' AND e.reference_id = ? FOR UPDATE`, [noteId]);
            if (originals.length !== 1) throw businessError(409, { error: 'credit_note_journal_mismatch', message: 'La nota debe tener un único asiento de origen para corregir su carga.' });
            // Notes manually reversed before the dedicated action already have their counter-entry.
            const reversalId = originals[0].reversal_id || (await accountingService.reverseDocumentEntries(connection, {
                referenceType: 'supplier_credit_note', referenceId: noteId, accountCodes: [ACCOUNTS.SUPPLIERS], description,
            }))[0];
            if (!reversalId) throw businessError(409, { error: 'credit_note_journal_mismatch', message: 'El asiento de la nota no concilia con la cuenta de proveedores.' });

            const correctedAt = new Date();
            await connection.query(`UPDATE supplier_credit_notes SET corrected_at = ?, corrected_by = ?, correction_reason = ?, correction_entry_id = ?
                WHERE id = ?`, [correctedAt, userId, explanation, reversalId, noteId]);
            await connection.query(`INSERT INTO transactions (id, type, amount, description, reference_id, supplier_id, date)
                VALUES (?, 'adjustment', ?, ?, ?, ?, ?)`, [crypto.randomUUID(), -Number(note.total_amount), description, noteId, supplier.id, correctedAt]);
            await connection.query('UPDATE suppliers SET account_balance = COALESCE(account_balance, 0) + ? WHERE id = ?', [note.total_amount, supplier.id]);
            const [[credits]] = await connection.query('SELECT COALESCE(SUM(total_amount), 0) AS credited FROM supplier_credit_notes WHERE supplier_invoice_id = ? AND corrected_at IS NULL', [invoiceId]);
            await updatePaymentStatus(connection, invoiceId, Math.round(Number(invoice.total_amount) * 100), Math.round(Number(credits.credited) * 100));
            await auditService.log({
                user_id: userId, action: 'CORRECT_SUPPLIER_CREDIT_NOTE', entity_type: 'supplier_credit_note', entity_id: noteId,
                new_values: { supplier_id: supplier.id, supplier_invoice_id: invoiceId, total_amount: note.total_amount, applied_amount: note.applied_amount,
                    reason: explanation, original_journal_entry_id: originals[0].id, correction_entry_id: reversalId }, ip_address: ipAddress,
            }, connection);
            await connection.commit();
            return { id: noteId, correction_entry_id: reversalId, already_corrected: false };
        } catch (error) {
            await connection.rollback();
            if (error?.code === 'ER_LOCK_DEADLOCK' || error?.code === 'ER_LOCK_WAIT_TIMEOUT') {
                throw businessError(409, { error: 'busy', message: 'Otra operación está usando la factura. Reintentá la corrección.' });
            }
            throw error;
        } finally {
            connection.release();
        }
    }
}

export default new SupplierCreditNoteService();
