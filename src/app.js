const path = require('path');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('./config');
const { pool } = require('./db');
const { HttpError } = require('./errors');
const booking = require('./booking');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Compared against when the email doesn't exist, so login time doesn't reveal which emails are registered.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', config.bcryptRounds);

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function intField(value, name, min, max) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(400, 'invalid_input', `${name} must be a whole number between ${min} and ${max}`);
  }
  return value;
}

function uuidParam(value, name = 'id') {
  if (!UUID_RE.test(value)) throw new HttpError(400, 'invalid_id', `${name} is not a valid id`);
  return value.toLowerCase();
}

function signToken(user) {
  return jwt.sign({ sub: user.id }, config.jwtSecret, { expiresIn: '12h' });
}

const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email });

function requireAuth(req, _res, next) {
  const header = req.get('authorization') || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) return next(new HttpError(401, 'unauthenticated', 'Sign in required'));
  try {
    // The user id comes ONLY from the verified token, never from the request body or URL (G4).
    req.userId = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }).sub;
    next();
  } catch (_) {
    next(new HttpError(401, 'invalid_token', 'Session expired or invalid, please sign in again'));
  }
}

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '10kb' }));
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });

  app.get('/healthz', wrap(async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  }));

  app.get('/api/config', (_req, res) => {
    res.json({ hold_ttl_seconds: config.holdTtlSeconds, max_seats_per_hold: config.maxSeatsPerHold });
  });

  // ------------------------------------------------------------- accounts ---
  app.post('/api/auth/signup', wrap(async (req, res) => {
    const { name, email, password } = req.body || {};
    if (typeof name !== 'string' || !name.trim() || name.length > 100) throw new HttpError(400, 'invalid_input', 'Name is required (max 100 characters)');
    if (typeof email !== 'string' || !EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, 'invalid_input', 'Enter a valid email address');
    if (typeof password !== 'string' || password.length < 8 || password.length > 72) throw new HttpError(400, 'invalid_input', 'Password must be 8 to 72 characters');

    const hash = await bcrypt.hash(password, config.bcryptRounds);
    try {
      const { rows } = await pool.query(
        'INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id, name, email',
        [name.trim(), email.trim(), hash]
      );
      res.status(201).json({ token: signToken(rows[0]), user: publicUser(rows[0]) });
    } catch (err) {
      if (err.code === '23505') throw new HttpError(409, 'email_taken', 'An account with this email already exists');
      throw err;
    }
  }));

  app.post('/api/auth/login', wrap(async (req, res) => {
    const { email, password } = req.body || {};
    if (typeof email !== 'string' || typeof password !== 'string') throw new HttpError(400, 'invalid_input', 'Email and password are required');
    const { rows } = await pool.query('SELECT id, name, email, password_hash FROM users WHERE lower(email) = lower($1)', [email.trim()]);
    const ok = await bcrypt.compare(password, rows[0] ? rows[0].password_hash : DUMMY_HASH);
    if (!rows[0] || !ok) throw new HttpError(401, 'bad_credentials', 'Email or password is incorrect');
    res.json({ token: signToken(rows[0]), user: publicUser(rows[0]) });
  }));

  app.get('/api/me', requireAuth, wrap(async (req, res) => {
    const { rows } = await pool.query('SELECT id, name, email FROM users WHERE id = $1', [req.userId]);
    if (!rows[0]) throw new HttpError(401, 'invalid_token', 'Account no longer exists');
    res.json({ user: publicUser(rows[0]) });
  }));

  // --------------------------------------------------------------- events ---
  app.post('/api/events', requireAuth, wrap(async (req, res) => {
    const { name, capacity } = req.body || {};
    if (typeof name !== 'string' || !name.trim() || name.length > 200) throw new HttpError(400, 'invalid_input', 'Event name is required (max 200 characters)');
    const cap = intField(capacity, 'capacity', 1, 100000);
    res.status(201).json({ event: await booking.createEvent(req.userId, { name: name.trim(), capacity: cap }) });
  }));

  app.get('/api/events', requireAuth, wrap(async (_req, res) => {
    res.json({ events: await booking.listEvents() });
  }));

  app.get('/api/events/:id', requireAuth, wrap(async (req, res) => {
    res.json({ event: await booking.getEvent(uuidParam(req.params.id)) });
  }));

  app.get('/api/events/:id/reconcile', requireAuth, wrap(async (req, res) => {
    res.json(await booking.reconcile(uuidParam(req.params.id)));
  }));

  // ---------------------------------------------------------------- holds ---
  app.post('/api/events/:id/holds', requireAuth, wrap(async (req, res) => {
    const eventId = uuidParam(req.params.id);
    const seats = intField((req.body || {}).seats, 'seats', 1, config.maxSeatsPerHold);
    res.status(201).json({ hold: await booking.createHold(req.userId, eventId, seats), ttl_seconds: config.holdTtlSeconds });
  }));

  // ------------------------------------------------------- reservations ---
  app.post('/api/reservations/:id/confirm', requireAuth, wrap(async (req, res) => {
    const id = uuidParam(req.params.id);
    const key = req.get('idempotency-key');
    if (!key || key.length > 128 || !/^[\x21-\x7e]+$/.test(key)) {
      throw new HttpError(400, 'idempotency_key_required', 'Send an Idempotency-Key header (1 to 128 printable characters, no spaces)');
    }
    const { replay, body } = await booking.confirmHold(req.userId, id, key);
    if (replay) res.set('Idempotent-Replay', 'true');
    res.status(200).json({ booking: body });
  }));

  app.post('/api/reservations/:id/cancel', requireAuth, wrap(async (req, res) => {
    res.json({ reservation: await booking.cancelReservation(req.userId, uuidParam(req.params.id)) });
  }));
  app.delete('/api/reservations/:id', requireAuth, wrap(async (req, res) => {
    res.json({ reservation: await booking.cancelReservation(req.userId, uuidParam(req.params.id)) });
  }));

  app.get('/api/me/reservations', requireAuth, wrap(async (req, res) => {
    res.json({ reservations: await booking.listMine(req.userId) });
  }));

  // ------------------------------------------------------------ frontend ---
  app.use(express.static(path.join(__dirname, '..', 'public')));
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'not_found', 'No such endpoint')));

  // ---------------------------------------------------------------- errors ---
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
    }
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'invalid_json', message: 'Request body is not valid JSON' } });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: { code: 'too_large', message: 'Request body too large' } });
    console.error(err);
    res.status(500).json({ error: { code: 'internal_error', message: 'Something went wrong on our side' } });
  });

  return app;
}

module.exports = { createApp };
