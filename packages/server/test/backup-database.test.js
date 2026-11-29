import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { parseArgs, runBackup, runRestore } from '../scripts/backup-database.js';

const triggerSql = "CREATE DEFINER=`tester`@`%` TRIGGER protect BEFORE UPDATE ON items FOR EACH ROW BEGIN SET @msg = '//WSM0//'; SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'protected'; END";
const collation = 'utf8mb4_unicode_ci';

async function temporaryDirectory(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wsm-backup-test-'));
    t.after(async () => {
        for (const name of await fs.readdir(dir)) await fs.unlink(path.join(dir, name));
        await fs.rmdir(dir);
    });
    return dir;
}

function sourceFixture({ migrations = false, migrated = false } = {}) {
    const calls = [];
    const recorded = [];
    let live = 10;
    let snapshot;
    return {
        calls,
        recorded,
        async query(sql, params) {
            calls.push(sql);
            if (sql.startsWith('SELECT DATABASE()')) return [[{ name: 'fixtures', collation }]];
            if (sql.startsWith('SET ')) return [];
            if (sql === 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY') { snapshot = live; return []; }
            if (sql.includes('information_schema.TABLES')) {
                const names = ['items', 'ledger', ...(migrations ? ['_migrations'] : [])];
                return [names.map((name) => ({ name, engine: 'InnoDB' }))];
            }
            if (sql.startsWith('SHOW CREATE TABLE')) {
                const name = sql.split(' ').at(-1);
                return [[{ 'Create Table': `CREATE TABLE ${name} (id BIGINT, amount INT DEFAULT 0, total INT AS (amount * 2) STORED)` }]];
            }
            if (sql.includes('information_schema.COLUMNS')) {
                assert.match(sql, /COALESCE\(GENERATION_EXPRESSION, ''\) = ''/);
                assert.match(sql, /ORDER BY ORDINAL_POSITION/);
                assert.equal(params.length, 1);
                return [[{ name: 'id' }, { name: 'amount' }]];
            }
            if (sql.startsWith('SELECT `id`, `amount` FROM')) {
                const amount = snapshot ?? live;
                live += 20; // concurrent writer while another table has yet to be read
                return [[{ amount, id: '9007199254740993' }]];
            }
            if (sql.includes('information_schema.TRIGGERS')) {
                assert.match(sql, /ACTION_ORDER/);
                return [[{ name: 'protect' }]];
            }
            if (sql.startsWith('SELECT 1 FROM _migrations')) {
                assert.deepEqual(params, ['029_enforce_immutable_ledgers.sql']);
                return [migrated ? [{}] : []];
            }
            if (sql === 'SHOW CREATE TRIGGER `protect`') {
                return [[{ 'SQL Original Statement': triggerSql, sql_mode: 'STRICT_TRANS_TABLES', collation_connection: collation }]];
            }
            if (sql.startsWith('INSERT INTO backup_runs')) { recorded.push(params); return []; }
            throw new Error(`Unexpected SQL: ${sql}`);
        },
        async commit() { calls.push('COMMIT'); },
        async rollback() { calls.push('ROLLBACK'); },
        async end() { calls.push('END'); },
    };
}

test('backup and restore keep one snapshot, writable columns and the exact compound trigger after the data', async (t) => {
    const dir = await temporaryDirectory(t);
    const source = sourceFixture({ migrations: true });
    const file = await runBackup({ outputDir: dir, gzip: true }, async () => source);
    const sql = await fs.readFile(file, 'utf8');
    assert.match(sql, /^-- Schema collation: utf8mb4_unicode_ci$/m);
    // The dump is read-only and committed before the record of the backup is written (migration 077).
    assert.equal(source.calls.at(-3), 'COMMIT');
    assert.match(source.calls.at(-2), /^INSERT INTO backup_runs/);
    assert.equal(source.calls.at(-1), 'END');
    const [, recordedName, recordedHash, recordedBytes, recordedRows] = source.recorded[0];
    assert.equal(recordedName, path.basename(file));
    assert.match(recordedHash, /^[0-9a-f]{64}$/);
    assert.ok(recordedBytes > 0 && recordedRows > 0);
    assert.ok(source.calls.indexOf('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ') <
        source.calls.indexOf('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY'));
    for (const name of ['items', 'ledger']) {
        assert.ok(sql.includes("INSERT INTO `" + name + "` (`id`, `amount`) VALUES\n('9007199254740993', 10)"));
    }
    assert.match(sql, /total INT AS \(amount \* 2\) STORED/);
    assert.ok(sql.indexOf(triggerSql) > sql.lastIndexOf('INSERT INTO'));
    assert.match(sql, /DELIMITER \/\/WSM1\/\//);
    assert.deepEqual(zlib.gunzipSync(await fs.readFile(`${file}.gz`)), Buffer.from(sql));

    const executed = [];
    await runRestore(`${file}.gz`, async (options) => {
        assert.deepEqual(options, { restore: true });
        return {
            async query(statement) {
                executed.push(statement);
                if (statement === 'SELECT @@collation_database AS collation') return [[{ collation }]];
            },
            async end() { executed.push('END'); },
        };
    });
    assert.match(executed[1], /SET SESSION sql_mode = 'STRICT_TRANS_TABLES'/);
    assert.match(executed[1], /SET SESSION collation_connection = 'utf8mb4_unicode_ci'/);
    assert.equal(executed[2], triggerSql); // exact second-generation input, without a trailing separator
    assert.match(executed[3], /SET FOREIGN_KEY_CHECKS = 1/);
    assert.equal(executed.at(-1), 'END');
});

test('published v2 dumps reject an incompatible schema collation before DROP or any other restore SQL', async (t) => {
    const dir = await temporaryDirectory(t);
    const file = await runBackup({ outputDir: dir }, async () => sourceFixture());
    const calls = [];
    await assert.rejects(runRestore(file, async () => ({
        async query(sql) { calls.push(sql); return [[{ collation: 'utf8mb4_0900_ai_ci' }]]; },
        async end() { calls.push('END'); },
    })), /collation mismatch/);
    assert.deepEqual(calls, ['SELECT @@collation_database AS collation', 'END']);
});

test('missing or invisible immutable triggers after migration 029 abort publication and release the snapshot', async (t) => {
    const dir = await temporaryDirectory(t);
    const source = sourceFixture({ migrations: true, migrated: true });
    await assert.rejects(runBackup({ outputDir: dir }, async () => source), /029.*trg_journal_entries_no_update.*trg_audit_logs_no_delete/);
    assert.deepEqual(source.calls.slice(-2), ['ROLLBACK', 'END']);
    assert.deepEqual(await fs.readdir(dir), []);
});

test('corrupt plain or compressed SQL and malformed sidecars are rejected before connecting', async (t) => {
    const dir = await temporaryDirectory(t);
    const file = path.join(dir, 'archive.sql');
    await fs.writeFile(file, 'SELECT 42;');
    await fs.writeFile(`${file}.gz`, zlib.gzipSync('SELECT 42;'));
    let connections = 0;
    const connect = () => { connections++; throw new Error('Should never connect'); };
    for (const digest of ['invalid', '0'.repeat(64)]) {
        await fs.writeFile(`${file}.sha256`, `${digest}  archive.sql\n`);
        await assert.rejects(runRestore(file, connect), /checksum mismatch/);
        await assert.rejects(runRestore(`${file}.gz`, connect), /checksum mismatch/);
    }
    assert.equal(connections, 0);
});

test('legacy SQL passes through intact and the workspace restore command accepts its filename', async (t) => {
    const dir = await temporaryDirectory(t);
    const file = path.join(dir, 'archive=1.sql');
    const oldSql = "SET FOREIGN_KEY_CHECKS = 0;\nINSERT INTO t VALUES ('a;b');\nSET FOREIGN_KEY_CHECKS = 1;\n";
    await fs.writeFile(file, oldSql);
    assert.equal(parseArgs(['--restore', file]).restoreFile, file);
    assert.equal(parseArgs([`--restore=${file}`]).restoreFile, file);
    assert.throws(() => parseArgs(['--restore']), /Missing path/);
    const statements = [];
    await runRestore(file, async () => ({ async query(sql) { statements.push(sql); }, async end() {} }));
    assert.deepEqual(statements, [oldSql]);
});
