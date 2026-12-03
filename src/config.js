const int = (v, d) => (v === undefined || v === '' ? d : parseInt(v, 10));

const config = {
  port: int(process.env.PORT, 3000),
  databaseUrl: process.env.DATABASE_URL,
  jwtSecret: process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? null : 'dev-only-secret'),
  holdTtlSeconds: int(process.env.HOLD_TTL_SECONDS, 120),
  maxSeatsPerHold: int(process.env.MAX_SEATS_PER_HOLD, 6),
  sweepIntervalMs: int(process.env.SWEEP_INTERVAL_MS, 5000),
  bcryptRounds: int(process.env.BCRYPT_ROUNDS, 10),
  pgSsl: process.env.PGSSL === 'true',
  poolMax: int(process.env.PG_POOL_MAX, 20),
};

if (!config.databaseUrl) throw new Error('DATABASE_URL is required');
if (!config.jwtSecret) throw new Error('JWT_SECRET is required in production');

module.exports = config;
