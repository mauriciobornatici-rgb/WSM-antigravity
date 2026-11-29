import { ACCOUNTS } from '../../utils/paymentAccounts.js';
import { UNVALUED_LOCATIONS } from '../inventory/InventoryValuation.js';
import { ArcaAuthorizationService } from '../fiscal/ArcaAuthorizationService.js';
import { CLIENT_BALANCE_JOINS, CLIENT_BALANCE_SQL } from '../../services/client.service.js';

/**
 * The controls of the daily control (plan integral 1.5). Each one only reads, on a connection
 * that holds one consistent snapshot of the database, and answers:
 *   { ok, value, detail }   what it found (detail: up to ten lines to read)
 *   { skip: true, value }   it does not apply yet (ARCA not configured, no online shop)
 *   { info: true, value }   a figure shown for reference, never red
 * Rules and column names come from the code that writes them (references in each control).
 */

// Collections of orders not yet invoiced (finance.service.js).
const RECEIVABLES_ADVANCES_ACCOUNT = '2.1.03.01';

const cents = (value) => Math.round(Number(value || 0) * 100);
const money = (value) => `$ ${Number(value || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (value) => (value ? new Date(value).toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' }) : 'sin fecha');
const short = (id) => String(id || '').slice(0, 8);
const num = (value) => Number(value || 0);
// A product as people name it, whatever is missing.
const product = (row) => [row.sku || 'sin código', row.name].filter(Boolean).join(' ');

async function one(db, sql, params = []) {
    const [rows] = await db.query(sql, params);
    return rows[0] || {};
}

async function ledgerBalance(db, accountCode, side) {
    const expression = side === 'debit' ? 'debit - credit' : 'credit - debit';
    const row = await one(db, `SELECT COALESCE(SUM(${expression}), 0) AS balance FROM journal_entry_lines WHERE account_code = ?`, [accountCode]);
    return num(row.balance || 0);
}

// Two figures that must be the same to the cent.
function compare(ledger, subledger, { ledgerName, subledgerName }) {
    const difference = (cents(ledger) - cents(subledger)) / 100;
    return {
        ok: cents(ledger) === cents(subledger),
        value: cents(ledger) === cents(subledger)
            ? money(ledger)
            : `${ledgerName} ${money(ledger)} · ${subledgerName} ${money(subledger)} · diferencia ${money(difference)}`,
    };
}

// ---- 1 to 3: the ledger against what it stands for (scripts/inventory-valuation/valuation.js) ----

const inventoryValuation = {
    id: 'inventory_valuation',
    group: 'Stock y contabilidad',
    label: 'El valor del stock en la contabilidad coincide con el stock al costo',
    hint: 'La contabilidad y el stock no dan el mismo valor. Primero cargá el costo de los productos que figuren abajo sin costo. Si la diferencia sigue, avisá a quien mantiene el sistema: no se corrige a mano.',
    async run(db) {
        const settings = await one(db, 'SELECT inventory_valuation_since AS since FROM company_settings ORDER BY id LIMIT 1');
        if (!settings.since) {
            // ADR-027: before the transition the ledger never held the stock at cost.
            return { skip: true, value: 'Empieza a controlarse después de la transición de valuación del inventario.' };
        }
        const ledger = await ledgerBalance(db, ACCOUNTS.INVENTORY, 'debit');
        const stock = await one(db,
            `SELECT COALESCE(SUM(i.quantity * COALESCE(NULLIF(p.purchase_price, 0), p.cost_price, 0)), 0) AS value
             FROM inventory i JOIN products p ON p.id = i.product_id WHERE i.location NOT IN (?)`,
            [UNVALUED_LOCATIONS]);
        const [withoutCost] = await db.query(
            `SELECT p.sku, p.name, SUM(i.quantity) AS quantity
             FROM inventory i JOIN products p ON p.id = i.product_id
             WHERE i.location NOT IN (?) AND COALESCE(NULLIF(p.purchase_price, 0), p.cost_price, 0) = 0
             GROUP BY p.id, p.sku, p.name HAVING SUM(i.quantity) <> 0 ORDER BY p.sku LIMIT 10`,
            [UNVALUED_LOCATIONS]);
        return {
            ...compare(ledger, stock.value, { ledgerName: 'Contabilidad', subledgerName: 'stock' }),
            // Listed only when the figures differ: on a green row it would read as a problem.
            detail: cents(ledger) === cents(stock.value) ? [] : withoutCost.map((row) => `${product(row)}: ${num(row.quantity)} en stock y sin costo cargado`),
        };
    },
};

const goodsToInvoice = {
    id: 'goods_to_invoice',
    group: 'Stock y contabilidad',
    label: 'La mercadería recibida y todavía sin facturar coincide con los remitos pendientes',
    hint: 'La contabilidad dice que falta facturar un importe distinto del que suman los remitos pendientes. Revisá en Recepciones los remitos de abajo: puede faltar una factura de compra o haber una cargada de más. Si no la encontrás, avisá a quien mantiene el sistema.',
    async run(db) {
        const pendingSql = 'GREATEST(ri.quantity_received - COALESCE(ri.invoiced_quantity, 0) - COALESCE(ri.returned_quantity, 0), 0) * ri.unit_cost';
        const bridged = "SELECT je.reference_id FROM journal_entries je WHERE je.reference_type = 'goods_received'";
        const ledger = await ledgerBalance(db, ACCOUNTS.GOODS_TO_INVOICE, 'credit');
        const pending = await one(db, `SELECT COALESCE(SUM(${pendingSql}), 0) AS value FROM reception_items ri WHERE ri.reception_id IN (${bridged})`);
        const result = compare(ledger, pending.value, { ledgerName: 'Contabilidad', subledgerName: 'remitos' });
        if (result.ok) return result;
        const [rows] = await db.query(
            `SELECT r.reception_number, r.remito_number, SUM(${pendingSql}) AS pending
             FROM receptions r JOIN reception_items ri ON ri.reception_id = r.id
             WHERE r.id IN (${bridged})
             GROUP BY r.id, r.reception_number, r.remito_number HAVING pending > 0 ORDER BY pending DESC LIMIT 10`);
        return { ...result, detail: rows.map((row) => `Remito ${row.remito_number || row.reception_number || 'sin número'}: ${money(row.pending)} sin facturar`) };
    },
};

const creditNotesToReceive = {
    id: 'credit_notes_to_receive',
    group: 'Stock y contabilidad',
    label: 'Las notas de crédito que esperamos de proveedores coinciden con las facturas de compra',
    hint: 'Lo que esperamos recibir de los proveedores en notas de crédito no coincide con lo que falta según las facturas de compra. Revisá las facturas de abajo: cargá la nota de crédito que llegó o corregí la factura.',
    async run(db) {
        const ledger = await ledgerBalance(db, ACCOUNTS.CREDIT_NOTES_TO_RECEIVE, 'debit');
        const pending = await one(db,
            `SELECT COALESCE((SELECT SUM(credit_expected_amount) FROM supplier_invoices), 0)
                  - COALESCE((SELECT SUM(applied_amount) FROM supplier_credit_notes WHERE corrected_at IS NULL), 0) AS value`);
        const result = compare(ledger, pending.value, { ledgerName: 'Contabilidad', subledgerName: 'facturas' });
        if (result.ok) return result;
        const [rows] = await db.query(
            `SELECT si.invoice_number, s.name AS supplier, si.credit_expected_amount,
                    COALESCE(SUM(CASE WHEN scn.corrected_at IS NULL THEN scn.applied_amount END), 0) AS applied
             FROM supplier_invoices si
             LEFT JOIN supplier_credit_notes scn ON scn.supplier_invoice_id = si.id
             LEFT JOIN suppliers s ON s.id = si.supplier_id
             WHERE si.credit_expected_amount > 0
             GROUP BY si.id, si.invoice_number, s.name, si.credit_expected_amount
             HAVING si.credit_expected_amount - applied <> 0
             ORDER BY (si.credit_expected_amount - applied) LIMIT 10`);
        return {
            ...result,
            detail: rows.map((row) => `Factura ${row.invoice_number || 'sin número'} de ${row.supplier || 'proveedor sin nombre'}: falta recibir ${money(num(row.credit_expected_amount) - num(row.applied))}`),
        };
    },
};

// ---- 4: the journal (accounting.service.js createJournalEntry) ----

const journalBalanced = {
    id: 'journal_balanced',
    group: 'Stock y contabilidad',
    label: 'Todos los asientos contables suman igual en el Debe y en el Haber',
    hint: 'Hay asientos contables donde el Debe y el Haber no suman lo mismo. No se corrigen a mano: avisá hoy a quien mantiene el sistema y pasale los números de abajo.',
    async run(db) {
        const unbalanced = `SELECT je.entry_number, je.date, je.reference_type,
                    COALESCE(SUM(l.debit), 0) AS total_debit, COALESCE(SUM(l.credit), 0) AS total_credit, COUNT(l.id) AS line_count
             FROM journal_entries je LEFT JOIN journal_entry_lines l ON l.journal_entry_id = je.id
             GROUP BY je.id, je.entry_number, je.date, je.reference_type
             HAVING total_debit <> total_credit OR line_count < 2`;
        const count = await one(db, `SELECT COUNT(*) AS n FROM (${unbalanced}) x`);
        const lines = await one(db,
            `SELECT COUNT(*) AS n FROM journal_entry_lines
             WHERE debit < 0 OR credit < 0 OR (debit > 0 AND credit > 0) OR (debit = 0 AND credit = 0)`);
        const total = Number(count.n || 0);
        const invalidLines = Number(lines.n || 0);
        if (total === 0 && invalidLines === 0) return { ok: true, value: null };
        const [rows] = await db.query(`${unbalanced} ORDER BY je.entry_number LIMIT 10`);
        return {
            ok: false,
            value: [total ? `${total} ${total === 1 ? 'asiento' : 'asientos'}` : null, invalidLines ? `${invalidLines} líneas inválidas` : null].filter(Boolean).join(' · '),
            detail: rows.map((row) => `Asiento ${row.entry_number || 'sin número'} del ${day(row.date)}: Debe ${money(row.total_debit)}, Haber ${money(row.total_credit)}`),
        };
    },
};

// ---- 5 and 6: stock (scripts/stock-drift/stockDrift.js, CreateOrderUseCase.js) ----

const stockNonNegative = {
    id: 'stock_non_negative',
    group: 'Stock y contabilidad',
    label: 'No hay stock negativo ni reservas mayores que el stock',
    hint: 'Contá esos productos en el depósito y corregí el stock con un conteo en Control de stock.',
    async run(db) {
        const where = 'i.quantity IS NULL OR i.quantity < 0 OR i.reserved_quantity < 0 OR i.reserved_quantity > i.quantity';
        const count = await one(db, `SELECT COUNT(*) AS n FROM inventory i WHERE ${where}`);
        const total = Number(count.n || 0);
        if (total === 0) return { ok: true, value: null };
        const [rows] = await db.query(
            `SELECT p.sku, p.name, i.location, i.quantity, i.reserved_quantity
             FROM inventory i LEFT JOIN products p ON p.id = i.product_id WHERE ${where} ORDER BY p.sku LIMIT 10`);
        return {
            ok: false,
            value: `${total} ${total === 1 ? 'producto' : 'productos'}`,
            detail: rows.map((row) => `${product(row)} en ${row.location || 'ubicación sin nombre'}: stock ${num(row.quantity)}, reservado ${num(row.reserved_quantity)}`),
        };
    },
};

const stockMatchesMovements = {
    id: 'stock_matches_movements',
    group: 'Stock y contabilidad',
    label: 'El stock de cada producto coincide con sus movimientos',
    hint: 'El stock de estos productos no coincide con la suma de sus entradas y salidas: algo lo cambió sin dejar registro. Contá cada producto en el depósito. Si el conteo da otra cosa, corregilo con un conteo. Si da lo que dice el sistema, avisá a quien mantiene el sistema.',
    async run(db) {
        const sql = `WITH st AS (SELECT product_id, SUM(quantity) AS stock FROM inventory GROUP BY product_id),
            mv AS (SELECT product_id,
                          SUM(CASE WHEN to_location IS NOT NULL AND to_location <> '' THEN quantity ELSE 0 END)
                        - SUM(CASE WHEN from_location IS NOT NULL AND from_location <> '' THEN quantity ELSE 0 END) AS net
                   FROM inventory_movements GROUP BY product_id),
            ids AS (SELECT product_id FROM st UNION SELECT product_id FROM mv)
            SELECT p.sku, p.name, COALESCE(st.stock, 0) AS stock, COALESCE(mv.net, 0) AS movements
            FROM ids LEFT JOIN st ON st.product_id = ids.product_id
                     LEFT JOIN mv ON mv.product_id = ids.product_id
                     LEFT JOIN products p ON p.id = ids.product_id
            WHERE COALESCE(st.stock, 0) <> COALESCE(mv.net, 0)`;
        const count = await one(db, `SELECT COUNT(*) AS n FROM (${sql}) x`);
        const total = Number(count.n || 0);
        if (total === 0) return { ok: true, value: null };
        const [rows] = await db.query(`${sql} ORDER BY ABS(COALESCE(st.stock, 0) - COALESCE(mv.net, 0)) DESC LIMIT 10`);
        return {
            ok: false,
            value: `${total} ${total === 1 ? 'producto' : 'productos'}`,
            detail: rows.map((row) => `${product(row)}: stock ${num(row.stock)}, según movimientos ${num(row.movements)}`),
        };
    },
};

const reservationsMatchAllocations = {
    id: 'reservations_match_allocations',
    group: 'Stock y contabilidad',
    label: 'La mercadería apartada coincide con los pedidos pendientes',
    hint: 'Hay mercadería apartada para pedidos que ya no existen, o apartada de menos. La que quedó apartada no se puede vender. Avisá a quien mantiene el sistema y pasale los productos de abajo.',
    async run(db) {
        const sql = `SELECT p.sku, p.name, i.location, i.reserved_quantity, COALESCE(a.allocated, 0) AS allocated
             FROM inventory i
             LEFT JOIN (SELECT inventory_id, SUM(reserved_quantity) AS allocated
                        FROM order_item_allocations WHERE status = 'reserved' GROUP BY inventory_id) a ON a.inventory_id = i.id
             LEFT JOIN products p ON p.id = i.product_id
             WHERE i.reserved_quantity <> COALESCE(a.allocated, 0)`;
        const count = await one(db, `SELECT COUNT(*) AS n FROM (${sql}) x`);
        const closed = await one(db,
            `SELECT COUNT(*) AS n FROM order_item_allocations a JOIN orders o ON o.id = a.order_id
             WHERE a.status = 'reserved'
               AND (o.deleted_at IS NOT NULL OR o.status IN ('packed', 'dispatched', 'delivered', 'completed', 'cancelled', 'returned'))`);
        const total = Number(count.n || 0);
        const closedTotal = Number(closed.n || 0);
        if (total === 0 && closedTotal === 0) return { ok: true, value: null };
        const [rows] = await db.query(`${sql} ORDER BY ABS(i.reserved_quantity - COALESCE(a.allocated, 0)) DESC LIMIT 10`);
        // Orders older than the allocations reserve on the stock row only (ADR-019).
        const legacy = await one(db,
            "SELECT COUNT(*) AS n FROM orders WHERE allocation_tracked = 0 AND deleted_at IS NULL AND status IN ('pending', 'confirmed', 'picking')");
        const detail = rows.map((row) => `${product(row)} en ${row.location || 'ubicación sin nombre'}: reservado ${num(row.reserved_quantity)}, pedidos pendientes ${num(row.allocated)}`);
        if (closedTotal > 0) detail.unshift(`${closedTotal} reservas de pedidos que ya se cerraron`);
        if (Number(legacy.n || 0) > 0) detail.push(`Hay ${Number(legacy.n)} pedidos anteriores al control de reservas: parte de la diferencia puede venir de ahí.`);
        return { ok: false, value: `${total} ${total === 1 ? 'ubicación' : 'ubicaciones'}`, detail };
    },
};

// ---- 7: accounts against their people ----

const clientsLedger = {
    id: 'clients_ledger',
    group: 'Cuentas y cajas',
    label: 'Lo que figura a cobrar en la contabilidad y los saldos de los clientes',
    async run(db) {
        // Not equal by design: sales on account not yet invoiced count for the customer and not
        // for the ledger, collections of uninvoiced orders sit in advances, and invoices to final
        // consumers belong to no customer. Shown as figures until that identity is proven.
        const ledger = await ledgerBalance(db, ACCOUNTS.RECEIVABLES, 'debit');
        const advances = await ledgerBalance(db, RECEIVABLES_ADVANCES_ACCOUNT, 'credit');
        const balances = await one(db, `SELECT COALESCE(SUM(${CLIENT_BALANCE_SQL}), 0) AS total FROM clients c ${CLIENT_BALANCE_JOINS}`);
        return {
            info: true,
            value: `Contabilidad ${money(ledger)} · saldos de clientes ${money(balances.total)}`,
            detail: [
                `Cobros anticipados de pedidos sin facturar: ${money(advances)}`,
                'Los dos importes pueden diferir por ventas en cuenta corriente sin facturar y por ventas a consumidor final. No hace falta que coincidan.',
            ],
        };
    },
};

const suppliersLedger = {
    id: 'suppliers_ledger',
    group: 'Cuentas y cajas',
    label: 'Lo que se debe a proveedores coincide con sus cuentas corrientes',
    hint: 'Lo que la contabilidad dice que se les debe a los proveedores no coincide con la suma de sus cuentas corrientes. Avisá a quien mantiene el sistema y pasale los importes.',
    async run(db) {
        const ledger = await ledgerBalance(db, ACCOUNTS.SUPPLIERS, 'credit');
        const balances = await one(db, 'SELECT COALESCE(SUM(account_balance), 0) AS total FROM suppliers');
        const result = compare(ledger, balances.total, { ledgerName: 'Contabilidad', subledgerName: 'proveedores' });
        if (result.ok) return result;
        const [rows] = await db.query('SELECT name, account_balance FROM suppliers WHERE deleted_at IS NOT NULL AND account_balance <> 0 LIMIT 10');
        return { ...result, detail: rows.map((row) => `${row.name || 'Proveedor sin nombre'}: proveedor eliminado con saldo ${money(row.account_balance)}`) };
    },
};

// ---- 8: cash (cashRegister.service.js closeShift) ----

const cashShiftsStale = {
    id: 'cash_shifts_stale',
    group: 'Cuentas y cajas',
    label: 'No hay cajas abiertas hace más de un día',
    hint: 'Cerrá esas cajas con su arqueo en Punto de Venta.',
    async run(db) {
        const [rows] = await db.query(
            `SELECT cr.name AS register_name, cs.opened_at, u.name AS opened_by_name
             FROM cash_shifts cs
             LEFT JOIN cash_registers cr ON cr.id = cs.cash_register_id
             LEFT JOIN users u ON u.id = cs.opened_by
             WHERE cs.status = 'open' AND cs.opened_at < NOW() - INTERVAL 24 HOUR
             ORDER BY cs.opened_at LIMIT 10`);
        return {
            ok: rows.length === 0,
            value: rows.length === 0 ? null : `${rows.length} ${rows.length === 1 ? 'caja' : 'cajas'}`,
            detail: rows.map((row) => `${row.register_name || 'Caja'}: abierta el ${day(row.opened_at)}${row.opened_by_name ? ` por ${row.opened_by_name}` : ''}`),
        };
    },
};

const cashShiftDifferences = {
    id: 'cash_shift_differences',
    group: 'Cuentas y cajas',
    label: 'Las cajas abrieron y cerraron sin diferencias',
    hint: 'Preguntale a quien abrió o cerró la caja a qué se debe la diferencia. Ya quedó anotada en la contabilidad como faltante o sobrante de caja. Acá se ven las del último día.',
    // A fixed window, not "since the run before": running the control again must not hide a
    // difference. 26 hours, because the daily run comes every 24 to 25.
    async run(db) {
        const [rows] = await db.query(
            `SELECT cr.name AS register_name, cs.closed_at, cs.difference, u.name AS closed_by_name
             FROM cash_shifts cs
             LEFT JOIN cash_registers cr ON cr.id = cs.cash_register_id
             LEFT JOIN users u ON u.id = cs.closed_by
             WHERE cs.status = 'closed' AND cs.closed_at >= NOW() - INTERVAL 26 HOUR AND ABS(cs.difference) >= 0.01
             ORDER BY ABS(cs.difference) DESC LIMIT 10`);
        // ADR-035: a shift opened with another amount than the close before counted.
        const [openings] = await db.query(
            `SELECT cr.name AS register_name, cs.opened_at, cs.opening_difference, u.name AS opened_by_name
             FROM cash_shifts cs
             LEFT JOIN cash_registers cr ON cr.id = cs.cash_register_id
             LEFT JOIN users u ON u.id = cs.opened_by
             WHERE cs.opened_at >= NOW() - INTERVAL 26 HOUR AND ABS(COALESCE(cs.opening_difference, 0)) >= 0.01
             ORDER BY ABS(cs.opening_difference) DESC LIMIT 10`);
        const total = rows.length + openings.length;
        return {
            ok: total === 0,
            value: total === 0 ? null : `${total} ${total === 1 ? 'diferencia' : 'diferencias'}`,
            detail: [...rows.map((row) => {
                const difference = num(row.difference);
                return `${row.register_name || 'Caja'}, ${day(row.closed_at)}: ${difference < 0 ? 'faltaron' : 'sobraron'} ${money(Math.abs(difference))} al cerrar${row.closed_by_name ? ` (cerró ${row.closed_by_name})` : ''}`;
            }), ...openings.map((row) => {
                const difference = num(row.opening_difference);
                return `${row.register_name || 'Caja'}, ${day(row.opened_at)}: se abrió con ${money(Math.abs(difference))} ${difference < 0 ? 'menos' : 'más'} de lo contado en el cierre anterior${row.opened_by_name ? ` (abrió ${row.opened_by_name})` : ''}`;
            })],
        };
    },
};

// ---- 9: ARCA (ArcaAuthorizationService.listAlerts, the same alerts as the dashboard) ----

const ARCA_ALERT_TEXT = {
    conflict: 'en conflicto con ARCA (lo resuelve el administrador)',
    stuck: 'esperando respuesta de ARCA',
    rejected: 'rechazada por ARCA',
    unauthorized: 'sin autorizar por ARCA hace más de un día',
};

const arcaAlerts = {
    id: 'arca_alerts',
    group: 'Facturación y tienda online',
    label: 'Las facturas electrónicas están autorizadas por ARCA',
    hint: 'Entrá a Facturación y buscá los comprobantes de abajo: pedí de nuevo la autorización o resolvelos desde ahí. Si figura en conflicto, lo resuelve el administrador.',
    async run(db) {
        const settings = await one(db, 'SELECT arca_configured_at FROM company_settings ORDER BY id LIMIT 1');
        const alerts = await new ArcaAuthorizationService({ db }).listAlerts();
        const total = alerts.conflicts + alerts.stuck + alerts.rejected + alerts.unauthorized;
        if (total === 0) {
            return settings.arca_configured_at
                ? { ok: true, value: null }
                : { skip: true, value: 'Todavía no se usa la facturación electrónica de ARCA.' };
        }
        const parts = [
            alerts.conflicts ? `${alerts.conflicts} en conflicto` : null,
            alerts.unauthorized ? `${alerts.unauthorized} sin autorizar` : null,
            alerts.rejected ? `${alerts.rejected} ${alerts.rejected === 1 ? 'rechazada' : 'rechazadas'}` : null,
            alerts.stuck ? `${alerts.stuck} esperando respuesta` : null,
        ].filter(Boolean);
        return {
            ok: false,
            value: parts.join(' · '),
            // Neither the customer nor the amount: the run is stored.
            detail: alerts.items.slice(0, 10).map((item) => `${item.document_kind === 'credit_note' ? 'Nota de crédito' : 'Factura'} ${item.letter || ''} ${String(item.point_of_sale || '').padStart(4, '0')}-${String(item.number || '').padStart(8, '0')}: ${ARCA_ALERT_TEXT[item.alert] || 'para revisar'}`),
        };
    },
};

// ---- 10: Tiendanube (tiendanube.service.js) ----

async function tiendanubeState(db) {
    const settings = await one(db, 'SELECT tiendanube_store_id, tiendanube_access_token, tiendanube_connection_status FROM company_settings LIMIT 1');
    if (!settings.tiendanube_store_id || !settings.tiendanube_access_token) return { connected: false, configured: false };
    return { configured: true, connected: (settings.tiendanube_connection_status || 'connected') === 'connected' };
}

const WEBHOOK_EVENT_TEXT = {
    'order/created': 'Pedido nuevo',
    'order/updated': 'Pedido modificado',
    'order/paid': 'Pago de un pedido',
    'order/cancelled': 'Pedido anulado',
    'order/fulfilled': 'Pedido despachado',
    'order/packed': 'Pedido preparado',
    'product/updated': 'Producto modificado',
};

const NO_ONLINE_SHOP = { skip: true, value: 'La tienda online (Tiendanube) no está conectada.' };

const tiendanubeWebhooks = {
    id: 'tiendanube_webhooks',
    group: 'Facturación y tienda online',
    label: 'Los pedidos y cambios de Tiendanube entraron al sistema',
    hint: 'Hay pedidos o cambios de la tienda online que no entraron. Revisá en Tienda online si falta algún pedido y avisá a quien mantiene el sistema.',
    async run(db) {
        const state = await tiendanubeState(db);
        if (!state.configured) return NO_ONLINE_SHOP;
        if (!state.connected) return { ok: false, value: 'Tiendanube figura desconectada', hint: 'Volvé a conectar la tienda en Tienda online.' };
        const counts = await one(db,
            `SELECT COALESCE(SUM(status = 'failed' AND attempts >= max_attempts AND created_at >= NOW() - INTERVAL 30 DAY), 0) AS dead,
                    -- waiting too long, or due for a retry nobody is making (the worker is down)
                    COALESCE(SUM((status IN ('received', 'processing') AND created_at < NOW() - INTERVAL 15 MINUTE)
                        OR (status = 'failed' AND attempts < max_attempts AND next_attempt_at < NOW() - INTERVAL 15 MINUTE)), 0) AS stuck
             FROM tiendanube_webhook_events WHERE status IN ('received', 'processing', 'failed')`);
        const dead = Number(counts.dead || 0);
        const stuck = Number(counts.stuck || 0);
        if (dead === 0 && stuck === 0) return { ok: true, value: null };
        // Never the payload: it holds customer data.
        const [rows] = await db.query(
            `SELECT event, status, LEFT(error_message, 120) AS error, created_at
             FROM tiendanube_webhook_events
             WHERE (status = 'failed' AND attempts >= max_attempts AND created_at >= NOW() - INTERVAL 30 DAY)
                OR (status IN ('received', 'processing') AND created_at < NOW() - INTERVAL 15 MINUTE)
                OR (status = 'failed' AND attempts < max_attempts AND next_attempt_at < NOW() - INTERVAL 15 MINUTE)
             ORDER BY created_at DESC LIMIT 10`);
        return {
            ok: false,
            value: [dead ? `${dead} que no entraron este mes` : null, stuck ? `${stuck} trabados` : null].filter(Boolean).join(' · '),
            // The event name and the error text are technical: only what happened, in words.
            detail: rows.map((row) => `${WEBHOOK_EVENT_TEXT[row.event] || 'Aviso de la tienda'} del ${day(row.created_at)}: ${row.status === 'failed' ? 'no entró' : 'sin procesar todavía'}`),
        };
    },
};

const tiendanubeStock = {
    id: 'tiendanube_stock',
    group: 'Facturación y tienda online',
    label: 'El stock se publica en Tiendanube',
    hint: 'En la tienda online estos productos no muestran el stock real. Revisá su vínculo en Tienda online; si no alcanza, avisá a quien mantiene el sistema.',
    async run(db) {
        const state = await tiendanubeState(db);
        if (!state.configured) return NO_ONLINE_SHOP;
        const linked = `p.tiendanube_sync_enabled = 1 AND p.tiendanube_product_id IS NOT NULL AND p.tiendanube_variant_id IS NOT NULL`;
        const counts = await one(db,
            `SELECT COUNT(*) AS linked,
                    COALESCE(SUM(s.product_id IS NULL OR s.pushed_stock IS NULL), 0) AS never_published,
                    COALESCE(SUM(COALESCE(s.error_count, 0) > 0), 0) AS failing
             FROM products p LEFT JOIN tiendanube_stock_state s ON s.product_id = p.id WHERE ${linked}`);
        const queue = await one(db, "SELECT COALESCE(SUM(status = 'failed'), 0) AS exhausted FROM failed_syncs");
        const failing = Number(counts.failing || 0);
        const never = Number(counts.never_published || 0);
        const exhausted = Number(queue.exhausted || 0);
        if (failing === 0 && never === 0 && exhausted === 0) return { ok: true, value: `${Number(counts.linked || 0)} productos vinculados` };
        const [rows] = await db.query(
            `SELECT p.sku, p.name FROM products p LEFT JOIN tiendanube_stock_state s ON s.product_id = p.id
             WHERE ${linked} AND (s.product_id IS NULL OR s.pushed_stock IS NULL OR COALESCE(s.error_count, 0) > 0)
             ORDER BY p.sku LIMIT 10`);
        return {
            ok: false,
            value: [failing ? `${failing} con error` : null, never ? `${never} sin publicar` : null, exhausted ? `${exhausted} envíos agotaron los reintentos` : null].filter(Boolean).join(' · '),
            detail: rows.map((row) => `${product(row)}`),
        };
    },
};

// ---- 11: shipments (ShipmentService.js, LostShipmentUseCase.js) ----

const shipmentsOverdue = {
    id: 'shipments_overdue',
    group: 'Envíos',
    label: 'Ningún envío pasó su fecha estimada de entrega',
    hint: 'Consultá al transportista y cargá la novedad en Envíos.',
    async run(db) {
        const where = `s.direction = 'outbound' AND s.status NOT IN ('delivered', 'returned_to_sender', 'lost', 'cancelled')
               AND s.estimated_delivery IS NOT NULL AND s.estimated_delivery < CURDATE()`;
        const count = await one(db, `SELECT COUNT(*) AS n FROM shipments s WHERE ${where}`);
        const total = Number(count.n || 0);
        if (total === 0) return { ok: true, value: null };
        const [rows] = await db.query(
            `SELECT s.recipient_name, s.carrier_name, s.tracking_code, s.estimated_delivery
             FROM shipments s WHERE ${where} ORDER BY s.estimated_delivery LIMIT 10`);
        return {
            ok: false,
            value: `${total} ${total === 1 ? 'envío' : 'envíos'}`,
            detail: rows.map((row) => `${row.recipient_name || 'Sin nombre'} con ${row.carrier_name || 'transportista sin indicar'}${row.tracking_code ? ` (${row.tracking_code})` : ''}: debía llegar el ${day(row.estimated_delivery)}`),
        };
    },
};

const shipmentsLostUnresolved = {
    id: 'shipments_lost_unresolved',
    group: 'Envíos',
    label: 'Los envíos extraviados están dados de baja',
    hint: 'Dalos de baja en Envíos: la mercadería queda como pérdida y al cliente se le acredita el pedido. Lo hace un gerente o administrador.',
    async run(db) {
        const [rows] = await db.query(
            `SELECT s.recipient_name, s.carrier_name, s.order_id, s.updated_at
             FROM shipments s JOIN orders o ON o.id = s.order_id
             WHERE s.status = 'lost' AND o.status NOT IN ('returned', 'cancelled') AND o.deleted_at IS NULL
             ORDER BY s.updated_at LIMIT 10`);
        return {
            ok: rows.length === 0,
            value: rows.length === 0 ? null : `${rows.length} ${rows.length === 1 ? 'envío' : 'envíos'}`,
            detail: rows.map((row) => `${row.recipient_name || 'Sin nombre'} con ${row.carrier_name || 'transportista sin indicar'} (pedido ${short(row.order_id)}): extraviado desde el ${day(row.updated_at)}`),
        };
    },
};

const carrierClaimsOpen = {
    id: 'carrier_claims_open',
    group: 'Envíos',
    label: 'Reclamos a transportistas por envíos extraviados',
    // ADR-035: the loss is already written off. The claim is followed here until it closes.
    async run(db) {
        const [rows] = await db.query(
            `SELECT s.recipient_name, s.carrier_name, s.tracking_code, s.carrier_claim_updated_at
             FROM shipments s WHERE s.carrier_claim_status = 'open'
             ORDER BY s.carrier_claim_updated_at LIMIT 10`);
        return {
            info: true,
            value: rows.length === 0 ? 'Ninguno en gestión' : `${rows.length} en gestión`,
            detail: rows.map((row) => `${row.carrier_name || 'Transportista sin indicar'}${row.tracking_code ? ` (${row.tracking_code})` : ''}, envío de ${row.recipient_name || 'cliente sin nombre'}: en gestión desde el ${day(row.carrier_claim_updated_at)}`),
        };
    },
};

// ---- 12: backups ----

const backupRecent = {
    id: 'backup_recent',
    group: 'Resguardo',
    label: 'Hay una copia de seguridad (respaldo) de las últimas 24 horas',
    hint: 'Hace más de un día que no se hace el respaldo. Avisá hoy a quien mantiene el sistema: sin respaldo no se puede recuperar la información si algo falla.',
    // The backup script records each backup it finishes (migration 077, scripts/backup-database.js).
    async run(db, { production = process.env.NODE_ENV === 'production' } = {}) {
        const last = await one(db, 'SELECT created_at AS finished_at, TIMESTAMPDIFF(HOUR, created_at, NOW()) AS hours FROM backup_runs ORDER BY created_at DESC LIMIT 1');
        if (!last.finished_at) {
            // A database nobody works on yet (a test or a rehearsal) has no backups to miss.
            return production
                ? { ok: false, value: 'Nunca se registró un respaldo' }
                : { skip: true, value: 'Todavía no se registró ningún respaldo de esta base.' };
        }
        const hours = num(last.hours);
        return {
            ok: hours < 24,
            value: hours < 24 ? `Último: ${day(last.finished_at)}` : `El último es del ${day(last.finished_at)} (hace ${Math.floor(hours / 24)} ${Math.floor(hours / 24) === 1 ? 'día' : 'días'})`,
        };
    },
};
export const DAILY_CHECKS = Object.freeze([
    inventoryValuation, goodsToInvoice, creditNotesToReceive, journalBalanced,
    stockNonNegative, stockMatchesMovements, reservationsMatchAllocations,
    clientsLedger, suppliersLedger, cashShiftsStale, cashShiftDifferences,
    arcaAlerts, tiendanubeWebhooks, tiendanubeStock,
    shipmentsOverdue, shipmentsLostUnresolved, carrierClaimsOpen,
    backupRecent,
]);
