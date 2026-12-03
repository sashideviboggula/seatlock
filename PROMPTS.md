# PROMPTS.md

A log of where the AI (Claude) was wrong or nearly wrong while building this project, and what I did about it.

## How I used AI

- I gave Claude the hackathon problem statement and asked it to build the booking backend. It produced the Node.js + Express + PostgreSQL project (backend, simple web UI, tests, deploy config).
- Claude also wrote and ran the first tests and load test in its own environment. I then ran the test commands, the load test and the app myself on the deployed site, and used Claude to guide me through GitHub and Render step by step.
- Other AI tools: none.

## Where the AI was wrong (or nearly), and what was done

### 1. Rejected approach: one SQL statement for lock + capacity check
- **The tempting design:** a single statement like `WITH ev AS (SELECT ... FOR UPDATE) INSERT ... WHERE capacity - (SELECT SUM ...) >= n`. It looks atomic.
- **Why it is wrong:** in PostgreSQL `READ COMMITTED`, a statement takes its snapshot when it starts. A request waiting on the lock gets the lock but still counts seats with an old snapshot, so two people could take the last seat.
- **What the code does instead:** `createHold` in `src/booking.js` locks the event row with `SELECT ... FOR UPDATE`, then runs the capacity-checked `INSERT` as a second statement in the same transaction, so it sees a fresh snapshot.
- **How it was checked:** Claude removed the `FOR UPDATE` as an experiment and the concurrency tests failed (the "last seat" test and the 200-request test), then it restored the lock.

### 2. A "commit on error" flag that did nothing
- **What happened:** Claude's first draft of `confirmHold` threw an error marked `{ commit: true }` so a lapsed hold would still be saved as `expired`. But the `tx()` helper in `src/db.js` always rolled back on any error, so the flag was ignored.
- **How it was caught:** by reading the draft back before running it.
- **Fix:** `tx()` now commits when the error has `commit` set. A test checks that a hold refused with 410 really ends up as `expired` in the database.

### 3. Fragile SQL built with a regex
- **What happened:** the first draft reused the "which seats count" SQL by running `.replace(/status/g, 'r.status')` on another SQL string. That breaks silently if the text changes.
- **Fix:** replaced with a small `counts(alias)` function, so the rule for what counts as a taken seat is written in one place.

### 4. "All tests passed the first time" proved nothing
- **What happened:** all 14 tests passed on the first run. A test suite that cannot fail is useless.
- **What was done:** Claude broke the code on purpose (mutation testing). Removing the event row lock failed the oversell tests, disabling the idempotency lookup failed 3 idempotency tests, and removing the owner check failed the ownership test. After each experiment the code was restored and all 14 tests passed again.
- **Side finding:** the milder "churn" test did not fail without the lock; only the high-pressure tests did. Those are the real guards for no-oversell.

### 5. Small tooling mistakes by the AI
- A `mkdir -p src public tests` using `{a,b,c}` brace syntax created one folder literally named `{src,public,tests}` under `sh`. It was noticed from failed file writes and fixed.
- `node --test tests/` works on Node 20 but fails on Node 22, so the npm script now uses `tests/*.test.js`.
- A background server was killed when its shell command ended, which looked like an app failure. The app was fine; the test harness was wrong.

### 6. Wrong guidance about the repo being Private
- **What happened:** Claude first told me to keep the GitHub repo **Private** until the deadline. The submission page on the hiring site says the repository link must be **Public**.
- **What I did:** I read the instructions page myself, noticed the difference, and created the repo as **Public** from the start.

## Problems I hit myself while deploying

- **Unzipped folder:** `cd Downloads/seatlock` failed because the download was still a zip file. I unzipped it first, then it worked.
- **Render connected to the wrong GitHub account:** Render showed a different account's repo list, so `seatlock` did not appear. Since my repo is public, I pasted the repo URL and used Render's "deploy as a public repository" option. Result: Render does not auto-deploy on push, so after code changes I need to use **Manual Deploy**.
- **Load test result looked odd:** I ran `node scripts/loadtest.js` against my live site with 50 seats and 300 requests. It granted 28 holds and refused 272. At first this looked wrong, but each hold takes 1 to 3 seats, so 28 holds adds up to exactly 50 seats. All four PASS checks printed.
- **Seats coming back by themselves:** after the load test, the load-test event showed 50 seats free again. Nobody had confirmed those holds, so they expired after 2 minutes and the seats returned. This is the hold-expiry rule working on the live site.

## What is not finished

- Login tokens last 12 hours and there is no "log out everywhere" feature.
- No rate limiting on signup and login.
- No payments: "confirm" just books the seats.
- The free Render instance sleeps when idle, so the first request after a quiet period can take about a minute.

## A change I made and tested myself

- I changed the hold time from 120 to 60 seconds using the `HOLD_TTL_SECONDS` setting in Render, without touching the code. The page text and the countdown on My bookings changed to 1:00.
- I let a hold run out without confirming it. The badge changed to Expired and the seats went back to the event, which is the hold-expiry rule working on the live site.
- I then set it back to 120 so it matches the README.