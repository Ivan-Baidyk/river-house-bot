import pg from 'pg';
import { cfg, logError } from './config.js';

export const pool = new pg.Pool({
  connectionString: cfg.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => logError('pg pool error', { error: String(err) }));

export async function q(text, params = []) {
  return pool.query(text, params);
}

export async function one(text, params = []) {
  const r = await pool.query(text, params);
  return r.rows[0] || null;
}

export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    try { await client.query('rollback'); } catch { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

export async function waitForDb(attempts = 30) {
  for (let i = 1; i <= attempts; i += 1) {
    try {
      await pool.query('select 1');
      return true;
    } catch (err) {
      logError('db not ready', { attempt: i, error: String(err) });
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  return false;
}
