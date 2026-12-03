#!/usr/bin/env node
/**
 * Fire a burst of concurrent holds at ONE event on a running server and check
 * the guarantees from the outside, the way a grader would.
 *
 *   node scripts/loadtest.js https://your-app.onrender.com [capacity] [requests]
 */
const base = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const CAPACITY = Number(process.argv[3] || 50);
const REQUESTS = Number(process.argv[4] || 300);
const USERS = 20;

async function call(method, path, { token, body, headers } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

(async () => {
  const run = Date.now();
  const users = [];
  for (let i = 0; i < USERS; i++) {
    const r = await call('POST', '/api/auth/signup', { body: { name: `load${i}`, email: `load${i}-${run}@example.com`, password: 'password123' } });
    if (r.status !== 201) throw new Error('signup failed: ' + JSON.stringify(r.body));
    users.push(r.body.token);
  }
  const ev = (await call('POST', '/api/events', { token: users[0], body: { name: `Load test ${run}`, capacity: CAPACITY } })).body.event;
  console.log(`event ${ev.id}: capacity ${CAPACITY}, firing ${REQUESTS} concurrent holds of 1-3 seats from ${USERS} users...`);

  const t0 = Date.now();
  const results = await Promise.all(Array.from({ length: REQUESTS }, (_, i) =>
    call('POST', `/api/events/${ev.id}/holds`, { token: users[i % USERS], body: { seats: (i % 3) + 1 } })));
  const ms = Date.now() - t0;

  const ok = results.filter((r) => r.status === 201);
  const full = results.filter((r) => r.status === 409);
  const other = results.filter((r) => r.status !== 201 && r.status !== 409);
  const granted = ok.reduce((n, r) => n + r.body.hold.seats, 0);
  const rec = (await call('GET', `/api/events/${ev.id}/reconcile`, { token: users[0] })).body;

  console.log(`done in ${ms} ms: ${ok.length} holds granted (${granted} seats), ${full.length} refused (sold out), ${other.length} unexpected`);
  console.log('reconcile:', JSON.stringify(rec));
  const checks = [
    ['no oversell (granted <= capacity)', granted <= CAPACITY],
    ['server books agree with what clients were granted', rec.active_holds === granted],
    ['available = capacity - holds - bookings', rec.available === CAPACITY - rec.active_holds - rec.confirmed_bookings],
    ['no unexpected status codes', other.length === 0],
  ];
  checks.forEach(([name, pass]) => console.log(pass ? 'PASS' : 'FAIL', name));
  process.exit(checks.every(([, p]) => p) ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
