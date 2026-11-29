import crypto from 'crypto';
import pool from '../../config/db.js';
import { DAILY_CHECKS } from './dailyChecks.js';

const DETAIL_LIMIT = 10;
const CHECK_TIMEOUT_MS = 30_000;
// The query itself is cut a little before the wait gives up.
const QUERY_TIMEOUT_MS = 25_000;
const HISTORY_LIMIT = 60;
const MANUAL_RUN_MIN_MINUTES = 3;

const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('El control tardó demasiado y se cortó.')), ms);
    timer.unref?.();
    promise.then(
        (value) => { clearTimeout(timer); resolve(value); },
        (error) => { clearTimeout(timer); reject(error); }
    );
});

/**
 * Daily control (plan integral 1.5): runs every check and keeps what each one found. The checks
 * only read, each on its own connection holding one snapshot of the database, so two figures it
 * compares belong to the same moment. A check that fails to run has status 'error' and never
 * stops the others. Statuses: ok, failed, error, skipped (does not apply yet) and info (a figure
 * shown for reference). A run is green when nothing is failed or in error.
 */
export class DailyControlService {
    constructor({ db = pool, checks = DAILY_CHECKS, now = () => new Date(), timeoutMs = CHECK_TIMEOUT_MS } = {}) {
        this.db = db;
        this.checks = checks;
        this.now = now;
        this.timeoutMs = timeoutMs;
        this.running = null;
    }

    /** One run at a time: a second request joins the run in progress. */
    run(options = {}) {
        if (!this.running) {
            this.running = this._run(options).finally(() => { this.running = null; });
        }
        return this.running;
    }

    /**
     * A run asked by a person. Every control reads whole tables: asked again within a few
     * minutes, it answers the run just made instead of loading the database again.
     */
    async runManual({ userId = null, minMinutes = MANUAL_RUN_MIN_MINUTES } = {}) {
        const latest = await this.latest();
        if (latest && this.now().getTime() - new Date(latest.started_at).getTime() < minMinutes * 60 * 1000) {
            return { ...latest, reused: true };
        }
        return this.run({ trigger: 'manual', userId });
    }

    async _onSnapshot(check) {
        const connection = await this.db.getConnection();
        try {
            await connection.query('SET SESSION max_execution_time = ?', [QUERY_TIMEOUT_MS]);
            await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
            await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
            return await check.run(connection);
        } finally {
            // The pool keeps session variables: leave the connection as it was.
            await connection.query('ROLLBACK').catch(() => {});
            await connection.query('SET SESSION max_execution_time = DEFAULT').catch(() => {});
            connection.release();
        }
    }

    async _run({ trigger = 'schedule', userId = null } = {}) {
        const startedAt = this.now();
        const results = [];
        for (const check of this.checks) {
            const began = Date.now();
            let result;
            try {
                const found = await withTimeout(this._onSnapshot(check), this.timeoutMs);
                const status = found.skip ? 'skipped' : found.info ? 'info' : found.ok ? 'ok' : 'failed';
                result = {
                    status,
                    value: found.value ?? null,
                    detail: (found.detail || []).slice(0, DETAIL_LIMIT),
                    hint: status === 'failed' ? (found.hint || check.hint || null) : null,
                };
            } catch (error) {
                result = { status: 'error', value: null, detail: [], hint: null, error: String(error?.message || error).slice(0, 300) };
            }
            results.push({ id: check.id, label: check.label, group: check.group, ms: Date.now() - began, ...result });
        }
        const failedCount = results.filter((result) => result.status === 'failed' || result.status === 'error').length;
        const run = {
            id: crypto.randomUUID(),
            trigger_source: trigger,
            user_id: userId,
            started_at: startedAt,
            finished_at: this.now(),
            ok: failedCount === 0,
            failed_count: failedCount,
            results,
        };
        await this.db.query(
            `INSERT INTO control_runs (id, trigger_source, user_id, started_at, finished_at, ok, failed_count, results)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [run.id, run.trigger_source, run.user_id, run.started_at, run.finished_at, run.ok ? 1 : 0, failedCount, JSON.stringify(results)]
        );
        return run;
    }

    _present(row) {
        if (!row) return null;
        const results = typeof row.results === 'string' ? JSON.parse(row.results) : row.results;
        return { ...row, ok: Number(row.ok) === 1, results };
    }

    async latest() {
        const [rows] = await this.db.query(
            `SELECT r.*, u.name AS user_name FROM control_runs r LEFT JOIN users u ON u.id = r.user_id
             ORDER BY r.started_at DESC, r.id LIMIT 1`
        );
        return this._present(rows[0]);
    }

    /** The last runs without their detail: when, who and how many controls did not pass. */
    async history(limit = 30) {
        const size = Math.min(Math.max(Number(limit) || 30, 1), HISTORY_LIMIT);
        const [rows] = await this.db.query(
            `SELECT r.id, r.trigger_source, r.started_at, r.finished_at, r.ok, r.failed_count, u.name AS user_name
             FROM control_runs r LEFT JOIN users u ON u.id = r.user_id
             ORDER BY r.started_at DESC, r.id LIMIT ?`,
            [size]
        );
        return rows.map((row) => ({ ...row, ok: Number(row.ok) === 1 }));
    }

    /** For the scheduler: runs only when the last run is older than the given hours. */
    async runIfDue(hours = 24) {
        const [rows] = await this.db.query('SELECT MAX(started_at) AS last FROM control_runs');
        const last = rows[0]?.last ? new Date(rows[0].last).getTime() : 0;
        if (this.now().getTime() - last < hours * 60 * 60 * 1000) return null;
        return this.run({ trigger: 'schedule' });
    }
}

export default new DailyControlService();
