import pool from '../../config/db.js';
import { businessError } from '../../utils/businessError.js';

const cents = (amount) => Math.round(Number(amount) * 100);

function normalizeLines(lines) {
    return (lines || []).map((line) => ({
        vat_rate: line.vat_rate == null ? null : Number(line.vat_rate),
        net_amount: Number(line.net_amount),
        vat_amount: Number(line.vat_amount),
    })).sort((a, b) => (b.vat_rate ?? -1) - (a.vat_rate ?? -1));
}

function matchesHeader(lines, net, vat) {
    return lines.reduce((sum, line) => sum + cents(line.net_amount), 0) === cents(net)
        && lines.reduce((sum, line) => sum + cents(line.vat_amount), 0) === cents(vat);
}

/** One snapshot for the form and, under the invoice lock, the posting decision. */
export async function getSupplierCreditNoteBasis(invoiceId, db = pool) {
    const [[row]] = await db.query(`
        WITH notes AS (
            SELECT id, net_amount, vat_amount, total_amount, applied_amount
            FROM supplier_credit_notes WHERE supplier_invoice_id = ? AND corrected_at IS NULL
        ), invoice_rates AS (
            SELECT vat_rate, SUM(net_amount) AS net_amount, SUM(vat_amount) AS vat_amount
            FROM supplier_invoice_vat_lines WHERE supplier_invoice_id = ? GROUP BY vat_rate
        ), credited_rates AS (
            SELECT l.vat_rate, SUM(COALESCE(l.net_amount, n.net_amount)) AS net_amount,
                   SUM(COALESCE(l.vat_amount, n.vat_amount)) AS vat_amount
            FROM notes n LEFT JOIN supplier_credit_note_vat_lines l ON l.supplier_credit_note_id = n.id
            GROUP BY l.vat_rate
        )
        SELECT si.net_amount, si.vat_amount, si.total_amount, si.credit_expected_amount,
               totals.applied, totals.credited, totals.credited_net, totals.credited_vat,
               (SELECT JSON_ARRAYAGG(JSON_OBJECT('vat_rate', vat_rate, 'net_amount', net_amount, 'vat_amount', vat_amount))
                FROM invoice_rates) AS invoice_lines,
               (SELECT JSON_ARRAYAGG(JSON_OBJECT('vat_rate', vat_rate, 'net_amount', net_amount, 'vat_amount', vat_amount))
                FROM credited_rates) AS credited_lines
        FROM supplier_invoices si CROSS JOIN (
            SELECT COALESCE(SUM(applied_amount), 0) AS applied, COALESCE(SUM(total_amount), 0) AS credited,
                   COALESCE(SUM(net_amount), 0) AS credited_net, COALESCE(SUM(vat_amount), 0) AS credited_vat
            FROM notes
        ) totals
        WHERE si.id = ?`, [invoiceId, invoiceId, invoiceId]);
    if (!row) throw businessError(404, { error: 'supplier_invoice_not_found', message: 'Factura de proveedor no encontrada.' });
    const invoiceLines = normalizeLines(row.invoice_lines);
    const creditedLines = normalizeLines(row.credited_lines);
    return {
        invoice_net: Number(row.net_amount),
        invoice_vat: Number(row.vat_amount),
        credited_vat: Number(row.credited_vat),
        pending_amount: (cents(row.credit_expected_amount) - cents(row.applied)) / 100,
        available_total: (cents(row.total_amount) - cents(row.credited)) / 100,
        invoice_lines: invoiceLines,
        credited_lines: creditedLines,
        rate_limits_known: invoiceLines.length > 0 && matchesHeader(invoiceLines, row.net_amount, row.vat_amount)
            && creditedLines.every((line) => line.vat_rate !== null) && matchesHeader(creditedLines, row.credited_net, row.credited_vat),
    };
}
