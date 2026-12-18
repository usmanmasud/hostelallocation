import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const envFile = path.join(ROOT_DIR, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;
const isProduction = env.NODE_ENV === 'production';
const isTest = env.NODE_ENV === 'test';

function integer(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

let temporarySecret;

/** Resolved on first use, so scripts that never start the web server need no secret. */
function sessionSecret() {
  if (env.SESSION_SECRET) return env.SESSION_SECRET;
  if (isProduction) throw new Error('SESSION_SECRET must be set in production.');
  if (!temporarySecret) {
    if (!isTest) console.warn('[config] SESSION_SECRET not set; using a temporary secret (sessions reset on restart).');
    temporarySecret = randomBytes(32).toString('hex');
  }
  return temporarySecret;
}

export const config = Object.freeze({
  isProduction,
  isTest,
  port: integer(env.PORT, 3000),
  get sessionSecret() {
    return sessionSecret();
  },
  /** PostgreSQL connection string, e.g. postgres://user:pass@host:5432/hostel */
  databaseUrl: env.DATABASE_URL || '',
  /** Connect over TLS (needed by most hosted databases when reached from outside their network). */
  databaseSsl: env.DATABASE_SSL === 'true',
  /** Optional schema to use instead of "public"; the tests give each process its own. */
  databaseSchema: env.DATABASE_SCHEMA || '',
  timezone: env.APP_TIMEZONE || 'Africa/Lagos',
  /** How often the background jobs check for due allocations and complaints. */
  jobIntervalMinutes: Math.max(1, integer(env.JOB_INTERVAL_MINUTES, 15)),
  /** Public base URL (e.g. https://hostel.example.edu); derived from the request when empty. */
  appUrl: (env.APP_URL || '').replace(/\/+$/, ''),
  bootstrapAdmin: {
    email: env.BOOTSTRAP_ADMIN_EMAIL || 'admin@hostel.local',
    password: env.BOOTSTRAP_ADMIN_PASSWORD || '',
  },
  paystack: {
    get secretKey() {
      return env.PAYSTACK_SECRET_KEY || '';
    },
    baseUrl: 'https://api.paystack.co',
  },
});
