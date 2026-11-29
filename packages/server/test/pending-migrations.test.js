import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { listPendingMigrations } from '../config/migrations_manager.js';
import { buildEnvConfig } from '../config/env.js';

const migrationsDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const files = fs.readdirSync(migrationsDirectory).filter((file) => file.endsWith('.sql')).sort();

// Plan integral 0.5: production does not migrate at start-up; it refuses to start with these pending.
test('pending migrations are the files not recorded yet; a database never migrated has them all', async () => {
    const allDone = { query: async () => [files.map((name) => ({ name }))] };
    assert.deepEqual(await listPendingMigrations(allDone), []);
    const lastMissing = { query: async () => [files.slice(0, -1).map((name) => ({ name }))] };
    assert.deepEqual(await listPendingMigrations(lastMissing), [files.at(-1)]);
    const empty = { query: async () => { throw Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' }); } };
    assert.deepEqual(await listPendingMigrations(empty), files);
    const broken = { query: async () => { throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }); } };
    await assert.rejects(() => listPendingMigrations(broken), /down/);
});

test('migrations run at start-up everywhere but production, unless the environment says otherwise', () => {
    const base = {
        JWT_SECRET: 'a-real-production-secret-with-more-than-32-characters', ENCRYPTION_KEY: 'f'.repeat(64), DB_PASSWORD: 'a-real-db-password',
        DB_SSL: 'true', CORS_ORIGINS: 'https://erp.example.com', APP_BASE_URL: 'https://erp.example.com', TRUST_PROXY: '1',
    };
    assert.equal(buildEnvConfig({ ...base, NODE_ENV: 'development' }, () => {}).runMigrationsOnStart, true);
    assert.equal(buildEnvConfig({ ...base, NODE_ENV: 'production' }, () => {}).runMigrationsOnStart, false);
    assert.equal(buildEnvConfig({ ...base, NODE_ENV: 'production', RUN_MIGRATIONS_ON_START: 'true' }, () => {}).runMigrationsOnStart, true);
});