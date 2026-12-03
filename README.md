# Seatlock

Booking backend for limited-capacity events (concerts, buses, workshops). Users place short-lived **holds** on seats, then **confirm** them into bookings. The system never sells a seat that does not exist, never books twice when a request is retried, and lets users act only on their own reservations.

- **Stack:** Node.js 20+, Express, PostgreSQL (`pg`), vanilla JS front end (no build step)
- **Live app:** `https://seatlock-kbc1.onrender.com`
- **Tests:** 14 integration tests against a real Postgres, including concurrency tests (`npm test`)

## How each guarantee is enforced

| | Guarantee | Where and how |
|---|---|---|
| **G1** | No oversell | `createHold` in `src/booking.js`. In one transaction: `SELECT ... FROM events WHERE id=$1 FOR UPDATE` (row lock, so holds for one event queue up), then a single `INSERT ... SELECT ... WHERE capacity - (seats in use) >= n`. The capacity check is part of the SQL statement, not an `if` in JavaScript. Different events never block each other. |
| **G2** | Holds release themselves | A seat "counts" only if `status='confirmed'` or (`status='held'` AND `expires_at > clock_timestamp()`). Expiry is evaluated by the database at read time (**lazy expiry**), so numbers are right even if nothing else runs. A background **sweeper** (`sweepExpired`, every 5 s, `SKIP LOCKED`, safe on many instances) also flips lapsed holds to `expired` so the status column is honest. |
| **G3** | Confirm is idempotent | `POST /api/reservations/:id/confirm` requires an `Idempotency-Key` header. The reservation row is locked, then `idempotency_keys` (`PRIMARY KEY (user_id, key)`) is consulted. A hit returns the stored booking (header `Idempotent-Replay: true`) and changes nothing. A miss confirms and stores the key **in the same transaction**. Same key on a different reservation gives 422; a different key on an already confirmed hold gives 409. |
| **G4** | Owners only | The user id comes only from the verified JWT, never from the body or URL. `confirmHold` and `cancelReservation` load the row `FOR UPDATE` and return **403** if `user_id` differs. A refused attempt writes nothing (not even an idempotency key). |
| **G5** | Books reconcile | There is no cached counter that could drift. `available = capacity - active_holds - confirmed` is always computed from the reservation rows. `GET /api/events/:id/reconcile` returns the breakdown and a `balanced` flag (the UI's "Check the books" button). |

### Design decisions worth knowing

- **Why two statements (lock, then insert) and not one CTE.** In Postgres `READ COMMITTED`, a statement sees one snapshot taken when it starts. If the lock and the `SUM` were in one statement, a waiting request would acquire the lock but still count with a stale snapshot, and two people could take the last seat. Running the `INSERT` as a *new* statement after the lock is granted gives it a fresh snapshot that includes the previous holder's committed row. `tests/booking.test.js` fails if the lock is removed.
- **One row is both the hold and the booking.** Confirming flips `status` on the same row. Seats are never copied between tables, so they cannot be lost or double counted.
- **Deadlock-free.** `createHold` locks only the event row; `confirm`/`cancel` lock only the reservation row. No transaction ever holds both.
- **Time is the database's.** All TTL comparisons use `clock_timestamp()` in SQL, so app-server clock skew cannot matter.
- **Refused confirm of a lapsed hold** still persists `status='expired'` (the transaction commits that one write, then returns 410).
- **Any signed-in user may create events** (they are recorded as the organiser). There is no separate admin role.
- **Fairness** is first-come-first-served at the row lock. A per-hold cap (`MAX_SEATS_PER_HOLD`, default 6) stops one request from taking the whole house.

## API

All endpoints except signup/login need `Authorization: Bearer <token>`. Errors look like `{"error": {"code": "...", "message": "..."}}`.

| Method & path | Purpose |
|---|---|
| `POST /api/auth/signup` `{name,email,password}` | Create account, returns token |
| `POST /api/auth/login` `{email,password}` | Returns token |
| `POST /api/events` `{name,capacity}` | Create event |
| `GET /api/events` | List events with live availability |
| `GET /api/events/:id` / `.../reconcile` | One event / its reconciliation |
| `POST /api/events/:id/holds` `{seats}` | Hold 1..N seats (201, or 409 `not_enough_seats`) |
| `POST /api/reservations/:id/confirm` + `Idempotency-Key` | Confirm a hold into a booking |
| `POST /api/reservations/:id/cancel` (or `DELETE /api/reservations/:id`) | Cancel a hold or booking |
| `GET /api/me/reservations` | The caller's own holds and bookings |
| `GET /healthz` | Liveness + DB check |

Status codes: 400 bad input, 401 not signed in, 403 not yours, 404 not found, 409 conflict (sold out / already confirmed / cancelled), 410 hold expired, 422 idempotency key misuse.

## Run locally

```bash
# 1. A Postgres (Docker example)
docker run -d --name seatlock-pg -e POSTGRES_USER=seat -e POSTGRES_PASSWORD=seat -e POSTGRES_DB=seatlock -p 5432:5432 postgres:16

# 2. App
cp .env.example .env            # then: export $(grep -v '^#' .env | xargs)   (or set the vars your way)
npm install
npm start                       # http://localhost:3000, tables are created on boot
```

## Tests

```bash
# use a THROWAWAY database; tests create data but never drop anything
docker exec seatlock-pg psql -U seat -c "CREATE DATABASE seatlock_test"
DATABASE_URL=postgres://seat:seat@localhost:5432/seatlock_test npm test
```

What is covered: last-seat race (30 users, 1 seat), 200 concurrent holds with a watcher sampling the DB for capacity violations, hold/confirm/cancel churn, 12 simultaneous confirms with one key, late retry, key misuse, ownership (confirm and cancel, plus DELETE), TTL lapse without the sweeper, the sweeper itself, cancel idempotence, validation, accounts, browse and my-bookings.

Load-test any running server (including your deployed one) from the outside:

```bash
node scripts/loadtest.js https://your-app.example.com 50 300   # capacity 50, 300 concurrent requests
```

## Deploy (Render, free tier)

1. Push this repo to GitHub.
2. Render dashboard, **New, Blueprint**, select the repo. `render.yaml` creates the web service and a Postgres database and wires `DATABASE_URL` and a generated `JWT_SECRET`.
3. When it is live, open `https://<your-service>.onrender.com/healthz`, expect `{"ok":true}`.

Other hosts: any platform that runs Node or the included `Dockerfile` works. Set `DATABASE_URL` and `JWT_SECRET`; set `PGSSL=true` if your managed Postgres requires SSL (for example Neon). Free instances sleep when idle, so open the app once before a demo.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | required | Postgres connection string |
| `JWT_SECRET` | required in production | Signs login tokens |
| `HOLD_TTL_SECONDS` | 120 | Hold lifetime |
| `MAX_SEATS_PER_HOLD` | 6 | The "N" in "1 to N seats" |
| `SWEEP_INTERVAL_MS` | 5000 | Sweeper period |
| `PGSSL` | false | SSL to Postgres |
| `PG_POOL_MAX` | 20 | DB pool size |

## Known limits (honest list)

- JWTs are stateless and last 12 h; there is no logout-everywhere or refresh flow.
- No rate limiting on login/signup.
- No payments; "confirm" just books the seats.
- The seat strip draws one square per seat up to 150 seats, then a proportional bar.

## Project layout

```
src/schema.sql   tables, constraints, indexes (run on boot)
src/booking.js   all booking logic and SQL (read this file first)
src/app.js       HTTP routes, auth, validation, error mapping
src/server.js    boot, migrations, sweeper, graceful shutdown
public/          the UI (index.html, style.css, app.js)
tests/           integration + concurrency tests
scripts/         external load test
```

