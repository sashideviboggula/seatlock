const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const config = require('./config');

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: config.poolMax,
  ssl: config.pgSsl ? { rejectUnauthorized: false } : undefined,
});

/** Run fn(client) inside one transaction; commit on success, roll back on any error. */
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    // err.commit lets a handler say "refuse the request, but keep my writes"
    // (used to persist a lapsed hold's 'expired' status).
    try { await client.query(err && err.commit ? 'COMMIT' : 'ROLLBACK'); } catch (_) { /* connection may be gone */ }
    throw err;
  } finally {
    client.release();
  }
}

async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  // Advisory lock so two instances booting together don't race on CREATE INDEX.
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(727274)');
    await client.query(sql);
  } finally {
    await client.query('SELECT pg_advisory_unlock(727274)').catch(() => {});
    client.release();
  }
}

module.exports = { pool, tx, migrate };
