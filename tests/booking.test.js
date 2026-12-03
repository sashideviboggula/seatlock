const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const { sweepExpired } = require('../src/booking');

test.before(h.start);
test.after(h.stop);

const range = (n) => Array.from({ length: n }, (_, i) => i);

test('G1: two people racing for the last seat - exactly one wins', async () => {
  const org = await h.newUser('org');
  const users = await Promise.all(range(30).map((i) => h.newUser('racer' + i)));
  const ev = await h.newEvent(org, 1);

  const results = await Promise.all(users.map((u) => h.hold(u, ev.id, 1)));
  const won = results.filter((r) => r.status === 201);
  const lost = results.filter((r) => r.status === 409);

  assert.equal(won.length, 1, 'exactly one hold may succeed for one seat');
  assert.equal(lost.length, 29);
  assert.equal(lost[0].body.error.code, 'not_enough_seats');
  const rec = await h.reconcile(org, ev.id);
  assert.equal(rec.available, 0);
});

test('G1: heavy mixed load never exceeds capacity, at any sampled moment', async () => {
  const CAP = 40;
  const org = await h.newUser('org');
  const users = await Promise.all(range(25).map((i) => h.newUser('load' + i)));
  const ev = await h.newEvent(org, CAP);

  // Watch the database directly while the storm runs.
  let violations = 0;
  let samples = 0;
  let watching = true;
  const watcher = (async () => {
    while (watching) {
      const { counted, capacity } = await h.dbCounted(ev.id);
      samples++;
      if (counted > capacity) violations++;
    }
  })();

  // 200 requests of 1-4 seats against 40 seats, all at once.
  const reqs = range(200).map((i) => h.hold(users[i % users.length], ev.id, (i % 4) + 1));
  const results = await Promise.all(reqs);
  watching = false;
  await watcher;

  const granted = results.filter((r) => r.status === 201).reduce((n, r) => n + r.body.hold.seats, 0);
  assert.ok(results.every((r) => r.status === 201 || r.status === 409), 'only 201 or 409 expected');
  assert.ok(granted <= CAP, `granted ${granted} seats for capacity ${CAP}`);
  assert.equal(violations, 0, `capacity exceeded in ${violations} of ${samples} samples`);
  assert.ok(samples > 5, 'watcher actually sampled');

  const rec = await h.reconcile(org, ev.id);
  assert.equal(rec.active_holds, granted);
  assert.equal(rec.available, CAP - granted);
  assert.ok(rec.balanced);
  // 200 requests wanting ~500 seats should have filled the event or left less than one smallest request.
  assert.ok(CAP - granted < 4, `unexpectedly many seats left unsold: ${CAP - granted}`);
});

test('G1: concurrent hold + confirm + cancel churn keeps the books balanced', async () => {
  const CAP = 20;
  const org = await h.newUser('org');
  const users = await Promise.all(range(10).map((i) => h.newUser('churn' + i)));
  const ev = await h.newEvent(org, CAP);

  let violations = 0;
  let watching = true;
  const watcher = (async () => {
    while (watching) {
      const { counted, capacity } = await h.dbCounted(ev.id);
      if (counted > capacity) violations++;
    }
  })();

  await Promise.all(users.map(async (u, ui) => {
    for (let round = 0; round < 8; round++) {
      const r = await h.hold(u, ev.id, 1 + ((ui + round) % 3));
      if (r.status !== 201) continue;
      const id = r.body.hold.id;
      if ((ui + round) % 3 === 0) await h.confirm(u, id, `k-${id}`);
      else if ((ui + round) % 3 === 1) await h.cancel(u, id);
      // else: leave the hold open
    }
  }));
  watching = false;
  await watcher;

  assert.equal(violations, 0);
  const rec = await h.reconcile(org, ev.id);
  assert.ok(rec.balanced);
  assert.ok(rec.available >= 0 && rec.available <= CAP);
  assert.equal(rec.available, CAP - rec.active_holds - rec.confirmed_bookings);
});

test('G3: same confirm, same key, fired 12 times at once -> exactly one booking', async () => {
  const u = await h.newUser('buyer');
  const ev = await h.newEvent(u, 10);
  const held = await h.hold(u, ev.id, 2);
  const id = held.body.hold.id;

  const results = await Promise.all(range(12).map(() => h.confirm(u, id, 'same-key-1')));
  assert.ok(results.every((r) => r.status === 200), JSON.stringify(results.map((r) => r.status)));
  assert.equal(new Set(results.map((r) => r.body.booking.id)).size, 1, 'all replies name the same booking');
  assert.equal(results[0].body.booking.status, 'confirmed');

  const { rows } = await h.pool.query(`SELECT count(*)::int AS n FROM reservations WHERE event_id=$1 AND status='confirmed'`, [ev.id]);
  assert.equal(rows[0].n, 1);
  const keys = await h.pool.query('SELECT count(*)::int AS n FROM idempotency_keys WHERE reservation_id=$1', [id]);
  assert.equal(keys.rows[0].n, 1);
  const rec = await h.reconcile(u, ev.id);
  assert.equal(rec.confirmed_bookings, 2);
  assert.equal(rec.available, 8);

  // A later retry (sequential) returns the stored result and flags it as a replay.
  const again = await h.confirm(u, id, 'same-key-1');
  assert.equal(again.status, 200);
  assert.equal(again.headers.get('idempotent-replay'), 'true');
  assert.deepEqual(again.body.booking, results[0].body.booking);
});

test('G3: a retry after the hold would have expired still returns the stored booking', async () => {
  const u = await h.newUser('buyer');
  const ev = await h.newEvent(u, 4);
  const id = (await h.hold(u, ev.id, 1)).body.hold.id;
  const first = await h.confirm(u, id, 'late-retry');
  await h.pool.query(`UPDATE reservations SET expires_at = now() - interval '1 minute' WHERE id=$1`, [id]);
  const retry = await h.confirm(u, id, 'late-retry');
  assert.equal(retry.status, 200);
  assert.deepEqual(retry.body.booking, first.body.booking);
});

test('G3: key rules - required, one reservation per key, new key cannot double-confirm', async () => {
  const u = await h.newUser('buyer');
  const ev = await h.newEvent(u, 10);
  const a = (await h.hold(u, ev.id, 1)).body.hold.id;
  const b = (await h.hold(u, ev.id, 1)).body.hold.id;

  assert.equal((await h.confirm(u, a)).status, 400, 'missing key');
  assert.equal((await h.confirm(u, a, 'k-A')).status, 200);
  const reused = await h.confirm(u, b, 'k-A');
  assert.equal(reused.status, 422);
  assert.equal(reused.body.error.code, 'idempotency_key_reused');
  const other = await h.confirm(u, a, 'k-different');
  assert.equal(other.status, 409);
  assert.equal(other.body.error.code, 'already_confirmed');
  // b was never confirmed by the rejected request
  const { rows } = await h.pool.query('SELECT status FROM reservations WHERE id=$1', [b]);
  assert.equal(rows[0].status, 'held');
});

test('G4: users can only confirm or cancel their own reservations', async () => {
  const alice = await h.newUser('alice');
  const mallory = await h.newUser('mallory');
  const ev = await h.newEvent(alice, 5);
  const id = (await h.hold(alice, ev.id, 2)).body.hold.id;

  const c = await h.confirm(mallory, id, 'steal-1');
  assert.equal(c.status, 403);
  const x = await h.cancel(mallory, id);
  assert.equal(x.status, 403);
  assert.equal((await h.api('DELETE', `/api/reservations/${id}`, { token: mallory.token })).status, 403);

  const { rows } = await h.pool.query('SELECT status, user_id FROM reservations WHERE id=$1', [id]);
  assert.equal(rows[0].status, 'held');
  assert.equal(rows[0].user_id, alice.id);
  // and the failed attempt did not burn mallory's key
  const ledger = await h.pool.query('SELECT count(*)::int AS n FROM idempotency_keys WHERE user_id=$1', [mallory.id]);
  assert.equal(ledger.rows[0].n, 0);

  // Mallory's own list never shows alice's reservation.
  const mine = await h.api('GET', '/api/me/reservations', { token: mallory.token });
  assert.equal(mine.body.reservations.length, 0);
  // Bookings are protected after confirmation too.
  assert.equal((await h.confirm(alice, id, 'ok-1')).status, 200);
  assert.equal((await h.cancel(mallory, id)).status, 403);
});

test('G4: auth is enforced and ids are validated server-side', async () => {
  const u = await h.newUser('u');
  const ev = await h.newEvent(u, 3);
  assert.equal((await h.api('GET', '/api/events')).status, 401);
  assert.equal((await h.api('GET', '/api/events', { token: 'garbage' })).status, 401);
  assert.equal((await h.api('POST', `/api/events/${ev.id}/holds`, { body: { seats: 1 } })).status, 401);
  assert.equal((await h.confirm(u, 'not-a-uuid', 'k')).status, 400);
  assert.equal((await h.confirm(u, '00000000-0000-4000-8000-000000000000', 'k')).status, 404);
  assert.equal((await h.hold(u, '00000000-0000-4000-8000-000000000000', 1)).status, 404);
});

test('G2: a lapsed hold stops counting and its seats are bookable again', async () => {
  const a = await h.newUser('a');
  const b = await h.newUser('b');
  const ev = await h.newEvent(a, 2);

  const held = await h.hold(a, ev.id, 2);
  assert.equal(held.status, 201);
  assert.equal((await h.hold(b, ev.id, 1)).status, 409, 'full while the hold is live');

  // Simulate the TTL passing.
  await h.pool.query(`UPDATE reservations SET expires_at = now() - interval '1 second' WHERE id=$1`, [held.body.hold.id]);

  // Lazy expiry: the sweeper has NOT run, yet availability is already correct.
  assert.equal((await h.reconcile(a, ev.id)).available, 2);
  assert.equal((await h.hold(b, ev.id, 2)).status, 201, 'bookable again without any sweeper');

  // The lapsed holder can no longer confirm.
  const late = await h.confirm(a, held.body.hold.id, 'too-late');
  assert.equal(late.status, 410);
  assert.equal(late.body.error.code, 'hold_expired');
  const row = await h.pool.query('SELECT status FROM reservations WHERE id=$1', [held.body.hold.id]);
  assert.equal(row.rows[0].status, 'expired', 'refused confirm still records the expiry');
});

test('G2: the sweeper marks lapsed holds expired and never touches live holds or bookings', async () => {
  const u = await h.newUser('u');
  const ev = await h.newEvent(u, 10);
  const lapsed = (await h.hold(u, ev.id, 1)).body.hold.id;
  const live = (await h.hold(u, ev.id, 1)).body.hold.id;
  const booked = (await h.hold(u, ev.id, 1)).body.hold.id;
  await h.confirm(u, booked, 'k-booked');
  await h.pool.query(`UPDATE reservations SET expires_at = now() - interval '1 second' WHERE id = ANY($1)`, [[lapsed, booked]]);

  await sweepExpired();
  const st = async (id) => (await h.pool.query('SELECT status FROM reservations WHERE id=$1', [id])).rows[0].status;
  assert.equal(await st(lapsed), 'expired');
  assert.equal(await st(live), 'held');
  assert.equal(await st(booked), 'confirmed', 'a booking never expires, even if its old hold deadline passed');
  const rec = await h.reconcile(u, ev.id);
  assert.equal(rec.available, 8);
});

test('Cancel: releasing a hold or a booking returns seats; cancelling twice is harmless', async () => {
  const u = await h.newUser('u');
  const ev = await h.newEvent(u, 4);
  const hold1 = (await h.hold(u, ev.id, 3)).body.hold.id;
  assert.equal((await h.reconcile(u, ev.id)).available, 1);
  assert.equal((await h.cancel(u, hold1)).status, 200);
  assert.equal((await h.reconcile(u, ev.id)).available, 4);
  const twice = await h.cancel(u, hold1);
  assert.equal(twice.status, 200);
  assert.equal(twice.body.reservation.status, 'cancelled');
  assert.equal((await h.reconcile(u, ev.id)).available, 4, 'second cancel must not release seats again');

  const hold2 = (await h.hold(u, ev.id, 4)).body.hold.id;
  await h.confirm(u, hold2, 'k2');
  assert.equal((await h.reconcile(u, ev.id)).available, 0);
  assert.equal((await h.cancel(u, hold2)).status, 200);
  assert.equal((await h.reconcile(u, ev.id)).available, 4);
  assert.equal((await h.confirm(u, hold2, 'k3')).status, 409, 'cannot confirm a cancelled booking');
});

test('Validation: seat counts, capacity and bodies are checked server-side', async () => {
  const u = await h.newUser('u');
  const ev = await h.newEvent(u, 3);
  for (const bad of [0, -1, 1.5, 'abc', null, 7]) {
    const r = await h.hold(u, ev.id, bad);
    assert.ok([400, 422].includes(r.status), `seats=${bad} -> ${r.status}`);
  }
  for (const cap of [0, -5, 2.5, 'x', 1000000]) {
    const r = await h.api('POST', '/api/events', { token: u.token, body: { name: 'x', capacity: cap } });
    assert.equal(r.status, 400, `capacity=${cap}`);
  }
  assert.equal((await h.api('POST', '/api/events', { token: u.token, body: { name: '  ', capacity: 5 } })).status, 400);
  assert.equal((await h.reconcile(u, ev.id)).available, 3, 'rejected requests changed nothing');
});

test('Accounts: signup, duplicate email, login, wrong password', async () => {
  const email = `acct-${Date.now()}@test.local`;
  const s = await h.api('POST', '/api/auth/signup', { body: { name: 'Pat', email, password: 'longenough1' } });
  assert.equal(s.status, 201);
  assert.equal(s.body.user.password_hash, undefined, 'hash never leaves the server');
  assert.equal((await h.api('POST', '/api/auth/signup', { body: { name: 'Pat', email: email.toUpperCase(), password: 'longenough1' } })).status, 409);
  assert.equal((await h.api('POST', '/api/auth/signup', { body: { name: 'Pat', email: 'x@y.zz', password: 'short' } })).status, 400);
  const ok = await h.api('POST', '/api/auth/login', { body: { email, password: 'longenough1' } });
  assert.equal(ok.status, 200);
  assert.equal((await h.api('GET', '/api/me', { token: ok.body.token })).body.user.email, email);
  assert.equal((await h.api('POST', '/api/auth/login', { body: { email, password: 'wrong-password' } })).status, 401);
  assert.equal((await h.api('POST', '/api/auth/login', { body: { email: 'nobody@test.local', password: 'whatever12' } })).status, 401);
});

test('Browse + My bookings: live availability and own reservations only', async () => {
  const a = await h.newUser('a');
  const b = await h.newUser('b');
  const ev = await h.newEvent(a, 10, 'Browse me');
  await h.hold(a, ev.id, 2);
  const bHold = (await h.hold(b, ev.id, 3)).body.hold.id;
  await h.confirm(b, bHold, 'kb');

  const list = await h.api('GET', '/api/events', { token: b.token });
  const row = list.body.events.find((e) => e.id === ev.id);
  assert.deepEqual([row.capacity, row.active_holds, row.confirmed, row.available], [10, 2, 3, 5]);

  const mine = await h.api('GET', '/api/me/reservations', { token: a.token });
  assert.equal(mine.body.reservations.length, 1);
  assert.equal(mine.body.reservations[0].status, 'held');
  assert.ok(mine.body.reservations[0].seconds_left > 0 && mine.body.reservations[0].seconds_left <= 120);
  const mineB = await h.api('GET', '/api/me/reservations', { token: b.token });
  assert.equal(mineB.body.reservations[0].status, 'confirmed');
});
