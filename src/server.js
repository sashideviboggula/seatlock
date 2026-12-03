const config = require('./config');
const { migrate, pool } = require('./db');
const { createApp } = require('./app');
const { sweepExpired } = require('./booking');

async function main() {
  await migrate();
  const app = createApp();
  const server = app.listen(config.port, () => console.log(`seatlock listening on :${config.port}`));

  // G2: background sweeper. Lazy expiry already keeps the numbers right;
  // this keeps the status column honest too.
  const timer = setInterval(() => {
    sweepExpired().then((n) => n && console.log(`sweeper: expired ${n} hold(s)`)).catch((e) => console.error('sweeper failed', e.message));
  }, config.sweepIntervalMs);
  timer.unref();

  const shutdown = () => {
    clearInterval(timer);
    server.close(() => pool.end().then(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => { console.error(err); process.exit(1); });
