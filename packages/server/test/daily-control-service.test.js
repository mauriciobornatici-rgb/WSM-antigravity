import test from 'node:test';
import assert from 'node:assert/strict';
import { DailyControlService } from '../domains/controls/DailyControlService.js';

function fakeDb({ rows = [] } = {}) {
    const writes = [];
    const sessions = [];
    return {
        writes,
        sessions,
        // Each control runs on its own connection, inside a read-only snapshot.
        getConnection: async () => {
            const statements = [];
            sessions.push(statements);
            return { query: async (sql) => { statements.push(sql); return [[]]; }, release: () => { statements.push('released'); } };
        },
        query: async (sql, params) => {
            if (sql.includes('INSERT INTO control_runs')) { writes.push(params); return [{}]; }
            return [rows];
        },
    };
}

const at = (iso) => () => new Date(iso);

test('a run keeps what each control found; a control that breaks counts as not passed and stops nothing', async () => {
    const db = fakeDb();
    const checks = [
        { id: 'a', label: 'A', group: 'Stock', run: async () => ({ ok: true, value: '0' }) },
        { id: 'b', label: 'B', group: 'Stock', hint: 'Revisar B', run: async () => ({ ok: false, value: '12 productos', detail: Array.from({ length: 15 }, (_, i) => `fila ${i}`) }) },
        { id: 'c', label: 'C', group: 'Caja', run: async () => { throw new Error('tabla inexistente'); } },
        { id: 'd', label: 'D', group: 'Caja', run: async () => ({ ok: false, hint: 'Propio' }) },
    ];
    const run = await new DailyControlService({ db, checks, now: at('2026-11-29T10:00:00Z') }).run({ trigger: 'manual', userId: 'u1' });

    assert.equal(run.ok, false);
    assert.equal(run.failed_count, 3);
    assert.deepEqual(run.results.map((r) => r.status), ['ok', 'failed', 'error', 'failed']);
    assert.equal(run.results[0].hint, null);
    assert.equal(run.results[1].detail.length, 10);
    assert.equal(run.results[1].hint, 'Revisar B');
    assert.equal(run.results[2].error, 'tabla inexistente');
    assert.equal(run.results[3].hint, 'Propio');
    assert.equal(run.results[3].value, null);

    const [id, trigger, userId, , , ok, failed, json] = db.writes[0];
    assert.equal(id, run.id);
    assert.deepEqual([trigger, userId, ok, failed], ['manual', 'u1', 0, 3]);
    assert.equal(JSON.parse(json).length, 4);
    // Snapshot opened and always closed, also for the control that broke.
    assert.equal(db.sessions.length, 4);
    for (const statements of db.sessions) {
        assert.match(statements[2], /START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY/);
        assert.deepEqual(statements.slice(-3), ['ROLLBACK', 'SET SESSION max_execution_time = 0', 'released']);
    }
});

test('a control that does not apply or only informs never turns the run red, and controls get the moment of the run before', async () => {
    let received = null;
    const checks = [
        { id: 's', label: 'S', group: 'G', hint: 'no se usa', run: async () => ({ skip: true, value: 'Sin configurar' }) },
        { id: 'i', label: 'I', group: 'G', run: async (connection, context) => { received = context; return { info: true, value: 'Cifra' }; } },
    ];
    const run = await new DailyControlService({ db: fakeDb({ rows: [{ last: '2026-11-28T10:00:00Z' }] }), checks, now: at('2026-11-29T10:00:00Z') }).run();
    assert.equal(run.ok, true);
    assert.deepEqual(run.results.map((r) => [r.status, r.value, r.hint]), [['skipped', 'Sin configurar', null], ['info', 'Cifra', null]]);
    assert.equal(received.since.toISOString(), '2026-11-28T10:00:00.000Z');
    // Without a run before: a day back.
    await new DailyControlService({ db: fakeDb(), checks, now: at('2026-11-29T10:00:00Z') }).run();
    assert.equal(received.since.toISOString(), '2026-11-28T10:00:00.000Z');
});

test('all controls passing is a green run, and a control that hangs is cut', async () => {
    const green = await new DailyControlService({ db: fakeDb(), checks: [{ id: 'a', label: 'A', group: 'G', run: () => ({ ok: true }) }] }).run();
    assert.equal(green.ok, true);
    assert.equal(green.trigger_source, 'schedule');

    const hanging = await new DailyControlService({
        db: fakeDb(), timeoutMs: 20,
        checks: [{ id: 'slow', label: 'Lento', group: 'G', run: () => new Promise(() => {}) }],
    }).run();
    assert.equal(hanging.results[0].status, 'error');
    assert.match(hanging.results[0].error, /tardó demasiado/);
});

test('two requests at once share one run', async () => {
    const db = fakeDb();
    let calls = 0;
    const service = new DailyControlService({ db, checks: [{ id: 'a', label: 'A', group: 'G', run: async () => { calls += 1; return { ok: true }; } }] });
    const [first, second] = await Promise.all([service.run(), service.run()]);
    assert.equal(first.id, second.id);
    assert.equal(calls, 1);
    assert.equal(db.writes.length, 1);
    // Once finished, the next request runs again.
    await service.run();
    assert.equal(calls, 2);
});

test('latest and history present the stored runs', async () => {
    const stored = { id: 'r1', ok: 1, failed_count: 0, results: JSON.stringify([{ id: 'a', status: 'ok' }]) };
    const service = new DailyControlService({ db: fakeDb({ rows: [stored] }), checks: [] });
    const latest = await service.latest();
    assert.equal(latest.ok, true);
    assert.deepEqual(latest.results, [{ id: 'a', status: 'ok' }]);
    // mysql2 already parses a JSON column.
    const parsed = await new DailyControlService({ db: fakeDb({ rows: [{ ...stored, ok: 0, results: [{ id: 'a' }] }] }), checks: [] }).latest();
    assert.deepEqual([parsed.ok, parsed.results], [false, [{ id: 'a' }]]);
    assert.equal(await new DailyControlService({ db: fakeDb(), checks: [] }).latest(), null);
    assert.deepEqual(await service.history(500), [{ ...stored, ok: true }]);
    assert.deepEqual(await service.history('x'), [{ ...stored, ok: true }]);
});

test('the scheduler runs only when the last run is a day old', async () => {
    const check = { id: 'a', label: 'A', group: 'G', run: async () => ({ ok: true }) };
    const recent = new DailyControlService({ db: fakeDb({ rows: [{ last: '2026-11-29T00:00:00Z' }] }), checks: [check], now: at('2026-11-29T10:00:00Z') });
    assert.equal(await recent.runIfDue(24), null);
    const old = new DailyControlService({ db: fakeDb({ rows: [{ last: '2026-11-27T00:00:00Z' }] }), checks: [check], now: at('2026-11-29T10:00:00Z') });
    assert.equal((await old.runIfDue(24)).trigger_source, 'schedule');
    const never = new DailyControlService({ db: fakeDb({ rows: [{ last: null }] }), checks: [check], now: at('2026-11-29T10:00:00Z') });
    assert.equal((await never.runIfDue()).ok, true);
});
