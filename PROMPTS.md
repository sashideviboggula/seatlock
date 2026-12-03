# PROMPTS.md

> **Read this first (delete this box before submitting).** This file is meant to be *your* honest log of where the AI was wrong and what you did about it. The entries below are real problems from the build session that produced this code, and they are a starting point. For each one: confirm you understand it, re-run it yourself if you can, and rewrite it in your own words. Then add your own entries as you review, run, and change the code. Do not submit entries you did not actually see or cannot explain.

## How I used AI

- Used Claude to scaffold the project from the hackathon problem statement (Express + Postgres), then reviewed the SQL line by line against G1-G5.
- Ran the tests and a mutation check myself (below) rather than trusting "all green".

## Where the AI was wrong (or nearly), and what I did

### 1. Stale-snapshot oversell trap (design review, caught before shipping)
- **The tempting design:** one SQL statement, `WITH ev AS (SELECT ... FOR UPDATE) INSERT ... WHERE capacity - (SELECT SUM ...) >= n`. It looks atomic.
- **Why it is wrong:** in `READ COMMITTED`, a statement's snapshot is fixed when it *starts*. A request that waits on the lock gets the lock but sums with a stale snapshot, so two people can take the last seat.
- **What I did:** lock the event row in one statement, then run the capacity-checked `INSERT` as a separate statement in the same transaction (fresh snapshot). Documented in `src/booking.js` and README.
- **How I verified:** removed the `FOR UPDATE` as an experiment and watched `G1` tests fail (2 failures), then restored it.

### 2. A "commit on error" flag the code never honoured
- **What happened:** the first draft of `confirmHold` threw an error tagged `{ commit: true }` so a lapsed hold's `expired` status would be saved, but the `tx()` helper always rolled back on any error, so the flag did nothing.
- **How it was caught:** reading the draft back before running it.
- **Fix:** `tx()` now commits when `err.commit` is set. Test `G2: a lapsed hold stops counting...` asserts the row really is `expired` after the refused confirm.

### 3. Fragile string-replace to reuse SQL
- **What happened:** the first draft built the "what counts as a taken seat" SQL for aliased queries by running regexes over another SQL string (`COUNTS.replace(/status/g, 'r.status')`). That breaks silently the moment the text changes.
- **Fix:** replaced it with a small `counts(alias)` function so the definition lives in exactly one place.

### 4. "All tests passed first time" was not good enough
- **What happened:** the whole suite was green on the first run, which proves nothing if the tests cannot fail.
- **What I did:** mutation-tested the guarantees. Removing the event row lock failed the G1 tests; disabling the idempotency lookup failed 3 G3 tests; removing the confirm owner check failed the G4 test. All three were restored and the suite is green again.
- **Side finding:** the milder "churn" test did *not* fail without the lock; only the high-contention tests did. So I kept the high-contention tests (30 users on one seat, 200 concurrent requests with a DB watcher) as the real G1 guards.

### 5. Tooling slips
- `mkdir -p src public tests` written with `{a,b,c}` brace expansion under `sh` created one literal directory named `{src,public,tests}`. Noticed from the failed file writes; removed it and recreated the directories.
- `node --test tests/` works on Node 20 but fails on Node 22 (it treats the directory as a module). Switched the npm script to the glob `tests/*.test.js`.
- A background server started in one shell call was killed when the call ended, which looked like an app failure. The app was fine; the test harness was wrong. Now the server and the checks run in the same command.

## My own entries

<!-- Add what YOU found. Examples of things worth checking and recording:
- Did the AI suggest `if (available >= n)` in JS at any point? What did you replace it with?
- Did you change the hold TTL, max seats, or status codes? Why?
- A bug you hit on the deployed site that did not happen locally (SSL, env vars, sleeping instance)?
- Something in the UI that looked right but behaved wrong?
-->
