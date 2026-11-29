#!/usr/bin/env node

/**
 * WSM SportsERP — Native Database Backup & Restore Utility
 *
 * Produces clean, self-contained SQL dumps with DDL and data for all tables
 * without requiring external mysqldump installation.
 * Includes gzip compression and SHA-256 integrity checksums.
 *
 * Usage:
 *   node scripts/backup-database.js               # Creates timestamped backup in backups/
 *   node scripts/backup-database.js --gzip        # Creates gzipped backup (.sql.gz)
 *   node scripts/backup-database.js --restore=<file.sql> # Restores database from dump
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repositoryRoot = path.resolve(__dirname, '../../..');

export function parseArgs(args) {
    const options = {
        gzip: false,
        outputDir: path.join(repositoryRoot, 'backups'),
        restoreFile: null
    };

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--gzip') {
            options.gzip = true;
        } else if (arg === '--restore' || arg.startsWith('--restore=') || arg === '--output' || arg.startsWith('--output=')) {
            const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[++i];
            if (!value || value.startsWith('--')) throw new Error(`Missing path for ${arg}`);
            if (arg.startsWith('--restore')) options.restoreFile = path.resolve(value);
            else options.outputDir = path.resolve(value);
        } else if (arg === '--help' || arg === '-h') {
            console.log(`
WSM SportsERP — Database Backup & Restore Tool

Usage:
  node scripts/backup-database.js                     Create timestamped SQL dump
  node scripts/backup-database.js --gzip              Create compressed .sql.gz dump
  node scripts/backup-database.js --restore=<file>    Restore database from dump
  --output=<dir>                                      Set output directory (default: backups/)
`);
            return null;
        } else throw new Error(`Unknown argument: ${arg}`);
    }

    return options;
}

function escapeSqlValue(val) {
    if (val === null || val === undefined) return 'NULL';
    if (typeof val === 'number') return String(val);
    if (typeof val === 'boolean') return val ? '1' : '0';
    if (val instanceof Date) return `'${val.toISOString().slice(0, 19).replace('T', ' ')}'`;
    if (Buffer.isBuffer(val)) return `X'${val.toString('hex')}'`;
    if (typeof val === 'object') return mysql.escape(JSON.stringify(val));
    return mysql.escape(String(val));
}

async function connectDatabase({ restore = false } = {}) {
    const { getEnvConfig } = await import('../config/env.js');
    const env = getEnvConfig();
    return mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        port: env.dbPort,
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        database: process.env.DB_NAME || 'sports_erp',
        multipleStatements: restore,
        dateStrings: true,
        supportBigNumbers: true,
        bigNumberStrings: true,
        jsonStrings: true,
        ...(env.dbSsl ? { ssl: { rejectUnauthorized: env.dbSslRejectUnauthorized } } : {}),
    });
}

const quoteIdentifier = (identifier) => mysql.escapeId(identifier, true);
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const dumpHeader = '-- WSM SportsERP — Database Backup Dump v2';

async function dumpTables(connection, file) {
    const [tables] = await connection.query(
        `SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME`
    );
    let total = 0;
    for (const { name, engine } of tables) {
        if (engine !== 'InnoDB') throw new Error(`Cannot take an InnoDB snapshot of ${name} (${engine})`);
        const table = quoteIdentifier(name);
        const [[definition]] = await connection.query(`SHOW CREATE TABLE ${table}`);
        await file.writeFile(`DROP TABLE IF EXISTS ${table};\n${definition['Create Table']};\n\n`);

        // DEFAULT_GENERATED (e.g. CURRENT_TIMESTAMP) is writable. VIRTUAL/STORED expressions are not.
        const [columns] = await connection.query(
            `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COALESCE(GENERATION_EXPRESSION, '') = ''
             ORDER BY ORDINAL_POSITION`, [name]
        );
        if (!columns.length) throw new Error(`No writable columns found for ${name}`);
        const names = columns.map((column) => column.name);
        const projection = names.map(quoteIdentifier).join(', ');
        const [rows] = await connection.query(`SELECT ${projection} FROM ${table}`);
        total += rows.length;
        for (let i = 0; i < rows.length; i += 250) {
            const tuples = rows.slice(i, i + 250).map((row) =>
                `(${names.map((column) => escapeSqlValue(row[column])).join(', ')})`
            );
            await file.writeFile(`INSERT INTO ${table} (${projection}) VALUES\n${tuples.join(',\n')};\n\n`);
        }
    }
    return { totalRows: total, hasMigrations: tables.some(({ name }) => name === '_migrations') };
}

async function dumpTriggers(connection, file, hasMigrations) {
    // Install after all data has been loaded: restoring rows must not fire business triggers.
    const [triggers] = await connection.query(
        `SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()
         ORDER BY EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_ORDER`
    );
    if (hasMigrations) {
        const [applied] = await connection.query('SELECT 1 FROM _migrations WHERE name = ? LIMIT 1', ['029_enforce_immutable_ledgers.sql']);
        if (applied.length) {
            const visible = new Set(triggers.map(({ name }) => name));
            const required = ['journal_entries', 'journal_entry_lines', 'audit_logs'].flatMap((table) =>
                ['update', 'delete'].map((event) => `trg_${table}_no_${event}`)
            );
            const missing = required.filter((name) => !visible.has(name));
            if (missing.length) throw new Error(`Migration 029 is recorded but its triggers are missing or not visible (check TRIGGER privilege): ${missing.join(', ')}`);
        }
    }
    for (const { name } of triggers) {
        const [[definition]] = await connection.query(`SHOW CREATE TRIGGER ${quoteIdentifier(name)}`);
        const statement = definition['SQL Original Statement'];
        if (!statement) throw new Error(`Missing definition for trigger ${name}`);
        // mysql's command-line client also accepts the dump, including BEGIN/END bodies with semicolons.
        let n = 0;
        while (statement.includes(`//WSM${n}//`)) n++;
        const delimiter = `//WSM${n}//`;
        await file.writeFile(
            `SET SESSION sql_mode = ${mysql.escape(definition.sql_mode)};\n` +
            `SET SESSION collation_connection = ${mysql.escape(definition.collation_connection)};\nDELIMITER ${delimiter}\n` +
            `${statement}\n${delimiter}\nDELIMITER ;\n\n`
        );
    }
}

// The record the daily control reads (migration 077). The backup is already safe on disk: a
// database without the table, or a user that cannot insert, only loses the record.
async function recordBackup(connection, { filename, hash, bytes, totalRows }) {
    try {
        await connection.query(
            'INSERT INTO backup_runs (id, finished_at, file_name, sha256, bytes, total_rows, host) VALUES (?, NOW(), ?, ?, ?, ?, ?)',
            [crypto.randomUUID(), filename, hash, bytes, totalRows, os.hostname().slice(0, 100)]
        );
    } catch (error) {
        console.warn(`[WARN] El respaldo se hizo, pero no quedó registrado para el control diario: ${error.message}`);
    }
}

export async function runBackup(options, connect = connectDatabase) {
    await fs.promises.mkdir(options.outputDir, { recursive: true });
    const connection = await connect();
    const staged = [];
    let file;
    try {
        const [[{ name, collation }]] = await connection.query('SELECT DATABASE() AS name, @@collation_database AS collation');
        if (!name || !/^[a-z0-9_]+$/i.test(collation || '')) throw new Error('Cannot determine source schema and default collation');
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const filename = `wsm_backup_${name}_${timestamp}_${crypto.randomUUID().slice(0, 8)}.sql`;
        const sqlPath = path.join(options.outputDir, filename);
        const temporary = `${sqlPath}.partial`;
        file = await fs.promises.open(temporary, 'wx');
        staged.push(temporary);
        await file.writeFile(
            `${dumpHeader}\n-- Schema collation: ${collation}\n-- Database: ${name}\n-- Generated: ${new Date().toISOString()}\n\n` +
            "SET FOREIGN_KEY_CHECKS = 0;\nSET NAMES utf8mb4;\nSET SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO';\nSET time_zone = '+00:00';\n\n"
        );
        await connection.query("SET SESSION time_zone = '+00:00'");
        await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
        let totalRows;
        try {
            const tables = await dumpTables(connection, file);
            totalRows = tables.totalRows;
            await dumpTriggers(connection, file, tables.hasMigrations);
            await connection.commit();
        } catch (error) {
            await connection.rollback();
            throw error;
        }
        await file.writeFile('SET FOREIGN_KEY_CHECKS = 1;\n');
        await file.close();
        file = null;

        const bytes = await fs.promises.readFile(temporary);
        const hash = sha256(bytes);
        const checksum = `${sqlPath}.sha256`;
        staged.push(`${checksum}.partial`);
        await fs.promises.writeFile(`${checksum}.partial`, `${hash}  ${filename}\n`, { flag: 'wx' });
        if (options.gzip) {
            const compressed = `${sqlPath}.gz`;
            staged.push(`${compressed}.partial`);
            await fs.promises.writeFile(`${compressed}.partial`, zlib.gzipSync(bytes), { flag: 'wx' });
        }
        // Publish the uncompressed SQL last, when the complete dump and its checksum are available.
        for (const temporaryPath of [...staged.slice(1), temporary]) {
            await fs.promises.rename(temporaryPath, temporaryPath.slice(0, -'.partial'.length));
        }
        console.log(`[SUCCESS] SQL dump created: ${sqlPath} (${totalRows} rows, SHA-256 ${hash})`);
        await recordBackup(connection, { filename, hash, bytes: bytes.length, totalRows });
        return sqlPath;
    } finally {
        try {
            if (file) await file.close();
            for (const temporaryPath of staged) await fs.promises.rm(temporaryPath, { force: true });
        } finally { await connection.end(); }
    }
}

// DELIMITER belongs to the mysql CLI. Send each trigger on its own, with the exact SQL from
// SHOW CREATE; appending a separator here would become part of its stored definition.
function* driverStatements(content) {
    const blocks = /^DELIMITER (\/\/WSM\d+\/\/)\r?\n([\s\S]*?)\r?\n\1\r?\nDELIMITER ;(?:\r?\n|$)/gm;
    let position = 0;
    for (const block of content.matchAll(blocks)) {
        const before = content.slice(position, block.index);
        if (before.trim()) yield before;
        yield block[2];
        position = block.index + block[0].length;
    }
    const after = content.slice(position);
    if (after.trim()) yield after;
}

export async function runRestore(filePath, connect = connectDatabase) {
    const input = await fs.promises.readFile(filePath);
    const bytes = filePath.endsWith('.gz') ? zlib.gunzipSync(input) : input;
    // The sidecar covers the uncompressed SQL for both .sql and .sql.gz.
    const checksum = `${filePath.replace(/\.gz$/, '')}.sha256`;
    let expected;
    try {
        expected = await fs.promises.readFile(checksum, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    if (expected !== undefined) {
        const digest = expected.trim().split(/\s+/)[0];
        if (!/^[a-f0-9]{64}$/i.test(digest) || sha256(bytes) !== digest.toLowerCase()) {
            throw new Error(`SHA-256 checksum mismatch: ${path.basename(filePath)}`);
        }
        console.log('[INFO] SHA-256 verified.');
    }
    const sql = bytes.toString('utf8');
    let collation;
    if (sql.startsWith(dumpHeader)) {
        collation = /^-- Schema collation: ([a-z0-9_]+)\r?$/i.exec(sql.split('\n', 2)[1] || '')?.[1];
        if (!collation) throw new Error('Missing schema collation in WSM v2 dump');
    }
    const connection = await connect({ restore: true });
    try {
        if (collation) {
            const [[target]] = await connection.query('SELECT @@collation_database AS collation');
            if (target.collation !== collation) throw new Error(`Schema collation mismatch: dump ${collation}, target ${target.collation}`);
        }
        for (const statement of driverStatements(sql)) await connection.query(statement);
        console.log(`[SUCCESS] Database restored from ${filePath}.`);
    } finally { await connection.end(); }
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (!options) return;
    if (options.restoreFile) await runRestore(options.restoreFile);
    else await runBackup(options);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    main().catch((error) => {
        console.error('[FATAL ERROR] Backup/restore failed:', error.message);
        process.exitCode = 1;
    });
}
