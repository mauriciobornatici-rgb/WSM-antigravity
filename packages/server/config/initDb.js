import pool from './db.js';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { listPendingMigrations, runMigrations } from './migrations_manager.js';
import { assertSafeDatabaseTarget, getEnvConfig } from './env.js';
import { isStrongPassword, getPasswordPolicyMessage } from '../utils/passwordPolicy.js';

const SALT_ROUNDS = 10;
const REQUIRED_TABLES = [
    'users',
    'company_settings',
    'clients',
    'suppliers',
    'product_families',
    'product_catalog_options',
    'products',
    'inventory',
    'inventory_movements',
    'stock_audit_sessions',
    'stock_audit_items',
    'stock_audit_count_events',
    'orders',
    'order_items',
    'transactions',
    'purchase_orders',
    'purchase_order_items',
    'receptions',
    'reception_items',
    'supplier_returns',
    'supplier_return_items',
    'supplier_payments',
    'invoices',
    'invoice_items',
    'warranty_claims',
    'client_returns',
    'client_return_items',
    'credit_notes',
    'cash_registers',
    'cash_shifts',
    'shift_payments',
    'audit_logs',
    'document_sequences',
    'chart_of_accounts',
    'journal_entries',
    'journal_entry_lines',
    'order_item_allocations'
];

async function assertRequiredTables() {
    const [rows] = await pool.query(
        `SELECT TABLE_NAME
         FROM INFORMATION_SCHEMA.TABLES
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)`,
        [REQUIRED_TABLES]
    );

    const found = new Set(rows.map((row) => row.TABLE_NAME));
    const missing = REQUIRED_TABLES.filter((table) => !found.has(table));
    if (missing.length > 0) {
        throw new Error(`Missing required tables after migrations: ${missing.join(', ')}`);
    }
}

async function seedDefaultAdmin() {
    const [admins] = await pool.query("SELECT id FROM users WHERE role = 'admin'");
    if (admins.length > 0) return;

    const adminPassword = String(process.env.ADMIN_DEFAULT_PASSWORD || '').trim();
    if (!adminPassword) {
        throw new Error('ADMIN_DEFAULT_PASSWORD is required when no admin user exists.');
    }
    if (!isStrongPassword(adminPassword)) {
        throw new Error(`ADMIN_DEFAULT_PASSWORD invalida. ${getPasswordPolicyMessage()}`);
    }

    const adminId = crypto.randomUUID();
    const hashedPassword = await bcrypt.hash(adminPassword, SALT_ROUNDS);
    await pool.query(
        `INSERT INTO users (id, name, email, password_hash, role, status)
         VALUES (?, ?, ?, ?, ?, 'active')`,
        [adminId, 'Admin User', 'admin@sports.store', hashedPassword, 'admin']
    );
}

async function seedCompanySettings() {
    const [settings] = await pool.query('SELECT id FROM company_settings WHERE id = 1 LIMIT 1');
    if (settings.length > 0) return;

    await pool.query(
        `INSERT INTO company_settings (id, brand_name, legal_name, tax_rate, default_currency)
         VALUES (1, 'Sports Store', 'Sports Store', 0.2100, 'ARS')`
    );
}

export const initDatabase = async () => {
    assertSafeDatabaseTarget(getEnvConfig());
    try {
        if (getEnvConfig().runMigrationsOnStart) {
            console.log('Checking for migrations...');
            await runMigrations();
        } else {
            const pending = await listPendingMigrations();
            if (pending.length > 0) {
                throw new Error(
                    `Hay ${pending.length} migraciones sin aplicar (${pending[0]}…): corré "npm -w @wsm/server run migrate" antes de arrancar el servidor.`
                );
            }
        }
        await assertRequiredTables();

        console.log('Seeding baseline data...');
        await seedDefaultAdmin();
        await seedCompanySettings();

        console.log('Database bootstrap completed.');
    } catch (err) {
        console.error('Database Initialization Error:', err);
        throw err;
    }
};
