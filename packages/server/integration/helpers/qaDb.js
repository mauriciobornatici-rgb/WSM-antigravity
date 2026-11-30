import crypto from 'node:crypto';
import { assertQaDatabaseEnvironment } from '../../../../scripts/qa-env.js';

// Integration suites write real rows: refuse anything but the loopback QA database
// before the application's pool is even imported.
assertQaDatabaseEnvironment(process.env);

const { default: pool, closePool } = await import('../../config/db.js');

export { pool, closePool };

export function uniqueId(prefix) {
    return `${prefix}-${crypto.randomUUID()}`.slice(0, 36);
}

/** Creates a product with stock rows: [{ location, quantity, reserved }]. cost: its purchase_price. */
export async function seedProduct({ name = 'Producto QA', salePrice = 100, cost = 0, stock = [] } = {}) {
    const productId = crypto.randomUUID();
    await pool.query(
        'INSERT INTO products (id, sku, name, sale_price, purchase_price) VALUES (?, ?, ?, ?, ?)',
        [productId, uniqueId('SKU'), name, salePrice, cost]
    );
    for (const row of stock) {
        await pool.query(
            'INSERT INTO inventory (id, product_id, location, quantity, reserved_quantity) VALUES (?, ?, ?, ?, ?)',
            [crypto.randomUUID(), productId, row.location, row.quantity, row.reserved ?? 0]
        );
    }
    return productId;
}

/** Creates a client with one issued invoice (ADR-014: manual credit notes correct an invoice). */
export async function seedClientWithInvoice({ total = 1210, vat = 210, type = 'A' } = {}) {
    const clientId = crypto.randomUUID();
    await pool.query('INSERT INTO clients (id, name) VALUES (?, ?)', [clientId, `Cliente QA ${clientId.slice(0, 8)}`]);
    const invoiceId = crypto.randomUUID();
    await pool.query(
        `INSERT INTO invoices (id, client_id, client_name, invoice_type, point_of_sale, invoice_number, net_amount, vat_amount, total_amount, status)
         VALUES (?, ?, 'Cliente QA', ?, 98, FLOOR(RAND() * 1000000000), ?, ?, ?, 'issued')`,
        [invoiceId, clientId, type, total - vat, vat, total]
    );
    return { clientId, invoiceId };
}

/**
 * An open register with an open shift holding `cash` (ADR-037: cash collections need one).
 * QA keeps several registers open, so pass its `registerId` as `cash_register_id`, and
 * close it with closeRegister when the test ends.
 */
export async function seedOpenRegister(cash = 1000) {
    const registerId = crypto.randomUUID();
    const shiftId = crypto.randomUUID();
    await pool.query("INSERT INTO cash_registers (id, name, status, current_shift_id) VALUES (?, ?, 'open', ?)", [registerId, `Caja QA ${registerId.slice(0, 8)}`, shiftId]);
    await pool.query("INSERT INTO cash_shifts (id, cash_register_id, opening_balance, expected_balance, status) VALUES (?, ?, ?, ?, 'open')", [shiftId, registerId, cash, cash]);
    return { registerId, shiftId };
}

export async function closeRegister({ registerId, shiftId }) {
    await pool.query("UPDATE cash_shifts SET status = 'closed' WHERE id = ?", [shiftId]);
    await pool.query("UPDATE cash_registers SET status = 'closed', current_shift_id = NULL WHERE id = ?", [registerId]);
}

export async function stockOf(productId) {
    const [rows] = await pool.query(
        `SELECT COALESCE(SUM(quantity), 0) AS quantity, COALESCE(SUM(reserved_quantity), 0) AS reserved
         FROM inventory WHERE product_id = ?`,
        [productId]
    );
    return { quantity: Number(rows[0].quantity), reserved: Number(rows[0].reserved) };
}

export async function saleMovementsOf(productId) {
    const [rows] = await pool.query(
        "SELECT reference_id, from_location, quantity FROM inventory_movements WHERE product_id = ? AND type = 'sale'",
        [productId]
    );
    return rows.map((row) => ({ ...row, quantity: Number(row.quantity) }));
}
