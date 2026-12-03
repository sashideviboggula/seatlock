// Test harness: boots the real app on a random port against a real Postgres.
process.env.BCRYPT_ROUNDS = process.env.BCRYPT_ROUNDS || '4';
process.env.HOLD_TTL_SECONDS = process.env.HOLD_TTL_SECONDS || '120';
process.env.MAX_SEATS_PER_HOLD = process.env.MAX_SEATS_PER_HOLD || '6';
if (!process.env.DATABASE_URL) {
  console.error('Set DATABASE_URL to a throwaway Postgres database to run tests.');
  process.exit(1);
}

const crypto = require('crypto');
const { migrate, pool } = require('../src/db');
const { createApp } = require('../src/app');

let server;
let base;

async function start() {
  await migrate();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
}

async function stop() {
  await new Promise((r) => server.close(r));
  await pool.end();
}

async function api(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* no body */ }
  return { status: res.status, body: json, headers: res.headers };
}

async function newUser(label = 'user') {
  const email = `${label}-${crypto.randomUUID()}@test.local`;
  const r = await api('POST', '/api/auth/signup', { body: { name: label, email, password: 'password123' } });
  if (r.status !== 201) throw new Error('signup failed: ' + JSON.stringify(r.body));
  return { token: r.body.token, id: r.body.user.id, email };
}

async function newEvent(owner, capacity, name = 'Test event') {
  const r = await api('POST', '/api/events', { token: owner.token, body: { name, capacity } });
  if (r.status !== 201) throw new Error('create event failed: ' + JSON.stringify(r.body));
  return r.body.event;
}

const hold = (user, eventId, seats) => api('POST', `/api/events/${eventId}/holds`, { token: user.token, body: { seats } });
const confirm = (user, id, key) => api('POST', `/api/reservations/${id}/confirm`, { token: user.token, headers: key ? { 'idempotency-key': key } : {} });
const cancel = (user, id) => api('POST', `/api/reservations/${id}/cancel`, { token: user.token });
const reconcile = (user, eventId) => api('GET', `/api/events/${eventId}/reconcile`, { token: user.token }).then((r) => r.body);

/** Direct DB truth, bypassing the API: what is counted against capacity right now. */
async function dbCounted(eventId) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(seats) FILTER (WHERE status='confirmed' OR (status='held' AND expires_at > clock_timestamp())),0)::int AS counted,
            (SELECT capacity FROM events WHERE id=$1) AS capacity
       FROM reservations WHERE event_id=$1`, [eventId]);
  return rows[0];
}

module.exports = { start, stop, api, newUser, newEvent, hold, confirm, cancel, reconcile, dbCounted, pool };
