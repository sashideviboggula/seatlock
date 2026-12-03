/**
 * Booking service. Every guarantee in the brief is enforced here, in SQL.
 *
 * A seat "counts" (is not available) when its reservation is
 *     status = 'confirmed'
 *  OR status = 'held' AND expires_at > clock_timestamp()
 * Expiry is therefore evaluated by the database clock at read time (lazy
 * expiry, G2). The background sweeper only tidies the status column; the
 * numbers are correct even if the sweeper never runs.
 */
const { pool, tx } = require('./db');
const config = require('./config');
const { HttpError } = require('./errors');

// SQL fragment reused everywhere so "what counts" is defined exactly once.
// Pass a table alias (e.g. 'r') when the query joins other tables.
const counts = (a = '') => {
  const p = a ? `${a}.` : '';
  return `(${p}status = 'confirmed' OR (${p}status = 'held' AND ${p}expires_at > clock_timestamp()))`;
};

function withAvailability(row) {
  return { ...row, available: row.capacity - row.active_holds - row.confirmed };
}

// ---------------------------------------------------------------- events ---

async function createEvent(userId, { name, capacity }) {
  const { rows } = await pool.query(
    `INSERT INTO events (name, capacity, organiser_id) VALUES ($1, $2, $3)
     RETURNING id, name, capacity, organiser_id, created_at`,
    [name, capacity, userId]
  );
  return withAvailability({ ...rows[0], active_holds: 0, confirmed: 0 });
}

const EVENT_SELECT = `
  SELECT e.id, e.name, e.capacity, e.organiser_id, e.created_at,
         COALESCE(SUM(r.seats) FILTER (WHERE r.status = 'held' AND r.expires_at > clock_timestamp()), 0)::int AS active_holds,
         COALESCE(SUM(r.seats) FILTER (WHERE r.status = 'confirmed'), 0)::int AS confirmed
    FROM events e
    LEFT JOIN reservations r ON r.event_id = e.id`;

async function listEvents() {
  const { rows } = await pool.query(`${EVENT_SELECT} GROUP BY e.id ORDER BY e.created_at DESC LIMIT 200`);
  return rows.map(withAvailability);
}

async function getEvent(id) {
  const { rows } = await pool.query(`${EVENT_SELECT} WHERE e.id = $1 GROUP BY e.id`, [id]);
  if (!rows.length) throw new HttpError(404, 'event_not_found', 'Event not found');
  return withAvailability(rows[0]);
}

/**
 * G5: recompute the books from raw reservation rows, independent of any
 * cached counter (there is none), and report whether the invariant holds.
 */
async function reconcile(id) {
  const { rows } = await pool.query(
    `SELECT e.id, e.name, e.capacity,
            COALESCE(SUM(r.seats) FILTER (WHERE r.status = 'held' AND r.expires_at > clock_timestamp()), 0)::int AS active_holds,
            COALESCE(SUM(r.seats) FILTER (WHERE r.status = 'confirmed'), 0)::int AS confirmed_bookings,
            COALESCE(SUM(r.seats) FILTER (WHERE r.status = 'held' AND r.expires_at <= clock_timestamp()), 0)::int AS lapsed_holds_not_counted,
            COALESCE(SUM(r.seats) FILTER (WHERE r.status IN ('cancelled','expired')), 0)::int AS released_seats_not_counted
       FROM events e LEFT JOIN reservations r ON r.event_id = e.id
      WHERE e.id = $1 GROUP BY e.id`,
    [id]
  );
  if (!rows.length) throw new HttpError(404, 'event_not_found', 'Event not found');
  const r = rows[0];
  const available = r.capacity - r.active_holds - r.confirmed_bookings;
  return { ...r, available, balanced: available >= 0 && r.active_holds + r.confirmed_bookings + available === r.capacity };
}

// ------------------------------------------------------------------ hold ---

/**
 * G1 - No oversell.
 *
 * 1. SELECT ... FOR UPDATE on the event row. Every hold for this event now
 *    queues behind the one holding the lock, so the check-and-insert below is
 *    serialised per event (different events never block each other).
 * 2. The capacity check and the INSERT are ONE statement; the check is part of
 *    the INSERT's WHERE clause, not an `if` in JS.
 *
 * Why two statements and not one CTE: in READ COMMITTED a statement's snapshot
 * is taken when it starts. If the lock and the SUM were in one statement, a
 * waiter would get the lock but still sum with a stale snapshot and oversell.
 * Running the INSERT as a NEW statement after the lock is granted gives it a
 * fresh snapshot that includes the previous holder's committed row.
 */
async function createHold(userId, eventId, seats) {
  if (seats > config.maxSeatsPerHold) {
    throw new HttpError(422, 'too_many_seats', `You can hold at most ${config.maxSeatsPerHold} seats at once`);
  }
  return tx(async (c) => {
    const lock = await c.query('SELECT id FROM events WHERE id = $1 FOR UPDATE', [eventId]);
    if (!lock.rowCount) throw new HttpError(404, 'event_not_found', 'Event not found');

    const ins = await c.query(
      `INSERT INTO reservations (event_id, user_id, seats, status, expires_at)
       SELECT $1::uuid, $2::uuid, $3::int, 'held', clock_timestamp() + make_interval(secs => $4::double precision)
        WHERE (SELECT capacity FROM events WHERE id = $1::uuid)
              - COALESCE((SELECT SUM(seats) FROM reservations WHERE event_id = $1::uuid AND ${counts()}), 0)
              >= $3::int
       RETURNING *`,
      [eventId, userId, seats, config.holdTtlSeconds]
    );

    if (!ins.rowCount) {
      const ev = await c.query(
        `SELECT e.capacity - COALESCE(SUM(r.seats) FILTER (WHERE ${counts('r')}), 0)::int AS available
           FROM events e LEFT JOIN reservations r ON r.event_id = e.id WHERE e.id = $1 GROUP BY e.id`,
        [eventId]
      );
      throw new HttpError(409, 'not_enough_seats', 'Not enough seats available', { available: ev.rows[0].available });
    }
    return presentReservation(ins.rows[0]);
  });
}

// --------------------------------------------------------------- confirm ---

/**
 * G3 - Idempotent confirm, G4 - owner only.
 *
 * Lock the reservation row first. Concurrent confirms of the same hold queue up
 * here, so they cannot interleave. After the lock we look the key up in
 * idempotency_keys: a hit returns the stored response and changes nothing.
 * A miss means we are the first, so we confirm and record the key in the same
 * transaction (both commit together or neither does).
 * PRIMARY KEY (user_id, key) is the backstop if the same key is ever raced
 * across two different reservations.
 */
async function confirmHold(userId, reservationId, key) {
  return tx(async (c) => {
    const found = await c.query('SELECT * FROM reservations WHERE id = $1 FOR UPDATE', [reservationId]);
    const r = found.rows[0];
    if (!r) throw new HttpError(404, 'reservation_not_found', 'Reservation not found');
    if (r.user_id !== userId) throw new HttpError(403, 'forbidden', 'This reservation belongs to another user');

    const prior = await c.query('SELECT reservation_id, response FROM idempotency_keys WHERE user_id = $1 AND key = $2', [userId, key]);
    if (prior.rowCount) {
      if (prior.rows[0].reservation_id !== reservationId) {
        throw new HttpError(422, 'idempotency_key_reused', 'This Idempotency-Key was already used for a different reservation');
      }
      return { replay: true, body: prior.rows[0].response };
    }

    if (r.status === 'confirmed') {
      throw new HttpError(409, 'already_confirmed', 'This hold was already confirmed with a different Idempotency-Key');
    }
    if (r.status === 'cancelled') throw new HttpError(409, 'cancelled', 'This hold was cancelled');
    if (r.status === 'expired') throw new HttpError(410, 'hold_expired', 'This hold has expired');

    // Still 'held': check the TTL with the database clock, at this exact moment.
    const upd = await c.query(
      `UPDATE reservations
          SET status = 'confirmed', confirmed_at = clock_timestamp()
        WHERE id = $1 AND status = 'held' AND expires_at > clock_timestamp()
        RETURNING *`,
      [reservationId]
    );
    if (!upd.rowCount) {
      // Lapsed but the sweeper hasn't flipped it yet. Flip it, then refuse. Commit the flip.
      await c.query(`UPDATE reservations SET status = 'expired' WHERE id = $1 AND status = 'held'`, [reservationId]);
      throw Object.assign(new HttpError(410, 'hold_expired', 'This hold has expired'), { commit: true });
    }

    const body = presentReservation(upd.rows[0]);
    await c.query(
      'INSERT INTO idempotency_keys (user_id, key, reservation_id, response) VALUES ($1, $2, $3, $4)',
      [userId, key, reservationId, JSON.stringify(body)]
    );
    return { replay: false, body };
  });
}

// ---------------------------------------------------------------- cancel ---

/** Cancel a hold or a booking. Frees the seats immediately. Safe to repeat. */
async function cancelReservation(userId, reservationId) {
  return tx(async (c) => {
    const found = await c.query('SELECT * FROM reservations WHERE id = $1 FOR UPDATE', [reservationId]);
    const r = found.rows[0];
    if (!r) throw new HttpError(404, 'reservation_not_found', 'Reservation not found');
    if (r.user_id !== userId) throw new HttpError(403, 'forbidden', 'This reservation belongs to another user');
    if (r.status === 'cancelled') return presentReservation(r); // already done: same result
    if (r.status === 'expired') throw new HttpError(409, 'hold_expired', 'This hold has already expired');
    const upd = await c.query(
      `UPDATE reservations SET status = 'cancelled', cancelled_at = clock_timestamp() WHERE id = $1 RETURNING *`,
      [reservationId]
    );
    return presentReservation(upd.rows[0]);
  });
}

// ------------------------------------------------------------ my bookings ---

async function listMine(userId) {
  const { rows } = await pool.query(
    `SELECT r.*, e.name AS event_name,
            CASE WHEN r.status = 'held' AND r.expires_at <= clock_timestamp() THEN 'expired' ELSE r.status END AS effective_status,
            GREATEST(0, CEIL(EXTRACT(EPOCH FROM (r.expires_at - clock_timestamp()))))::int AS seconds_left
       FROM reservations r JOIN events e ON e.id = r.event_id
      WHERE r.user_id = $1
      ORDER BY r.created_at DESC LIMIT 200`,
    [userId]
  );
  return rows.map((r) => ({
    ...presentReservation(r),
    status: r.effective_status,
    event_name: r.event_name,
    seconds_left: r.effective_status === 'held' ? r.seconds_left : 0,
  }));
}

// ----------------------------------------------------------------- sweep ---

/** G2 (tidy-up half): mark lapsed holds as expired. Safe to run on many instances at once. */
async function sweepExpired() {
  const { rowCount } = await pool.query(
    `UPDATE reservations SET status = 'expired'
      WHERE id IN (SELECT id FROM reservations WHERE status = 'held' AND expires_at <= clock_timestamp()
                   FOR UPDATE SKIP LOCKED)`
  );
  return rowCount;
}

function presentReservation(r) {
  return {
    id: r.id,
    event_id: r.event_id,
    user_id: r.user_id,
    seats: r.seats,
    status: r.status,
    expires_at: r.expires_at,
    created_at: r.created_at,
    confirmed_at: r.confirmed_at,
    cancelled_at: r.cancelled_at,
  };
}

module.exports = {
  createEvent, listEvents, getEvent, reconcile,
  createHold, confirmHold, cancelReservation, listMine, sweepExpired,
};
