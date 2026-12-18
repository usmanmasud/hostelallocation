import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { config } from '../config.js';

/** Bump when schema.sql changes in a way an existing database cannot pick up. */
const SCHEMA_VERSION = 1;

/** Tables created by schema.sql, children first so they can be dropped in order. */
const TABLES = [
  'sessions', 'notifications', 'settings', 'payments', 'complaints',
  'allocations', 'preferences', 'rooms', 'student_profiles', 'users', 'schema_info',
];

/** Key of the advisory lock that serialises write transactions (see `transaction`). */
const WRITE_LOCK_KEY = 4_826_001;

// Return COUNT/SUM (bigint) and AVG (numeric) results as numbers, and timestamps as the
// ISO-8601 strings the rest of the application works with.
const parseTimestamp = pg.types.getTypeParser(pg.types.builtins.TIMESTAMPTZ);
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => Number(value));
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (value) => Number(value));
pg.types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, (value) => parseTimestamp(value).toISOString());

let pool = null;
let ready = null;
const transactionContext = new AsyncLocalStorage();

function quoteIdentifier(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * With DATABASE_SSL=true, drops any ssl settings from the URL: pg lets them override the
 * `ssl` option, and treats `sslmode=require` as full certificate verification, which
 * hosted databases such as Supabase fail.
 */
function connectionString() {
  if (!config.databaseSsl) return config.databaseUrl;
  const url = new URL(config.databaseUrl);
  for (const key of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) url.searchParams.delete(key);
  return url.toString();
}

function createPool() {
  if (!config.databaseUrl) {
    throw new Error('DATABASE_URL is not set. Point it at a PostgreSQL database, e.g. postgres://user:pass@localhost:5432/hostel');
  }
  const created = new pg.Pool({
    connectionString: connectionString(),
    ssl: config.databaseSsl ? { rejectUnauthorized: false } : undefined,
    // Tests give each process its own schema so parallel test files never share tables.
    options: config.databaseSchema ? `-c search_path=${quoteIdentifier(config.databaseSchema)}` : undefined,
    max: 10,
    connectionTimeoutMillis: 20_000,
    keepAlive: true,
    allowExitOnIdle: config.isTest,
  });
  created.on('error', (error) => console.error('[db] Idle connection error:', error.message));
  return created;
}

async function migrate(client) {
  if (config.databaseSchema) await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(config.databaseSchema)}`);
  await client.query('SELECT pg_advisory_lock($1)', [WRITE_LOCK_KEY]);
  try {
    const { rows } = await client.query(`SELECT to_regclass('schema_info') AS info, to_regclass('users') AS users`);
    if (rows[0].users) {
      const version = rows[0].info ? (await client.query('SELECT version FROM schema_info')).rows[0]?.version : 0;
      if (version !== SCHEMA_VERSION) {
        throw new Error(
          `The database uses an older schema (version ${version ?? 0}). ` +
            'Run `npm run seed -- --reset` to recreate it (this deletes all data).',
        );
      }
    }
    await client.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    await client.query('DELETE FROM schema_info');
    await client.query('INSERT INTO schema_info (version) VALUES ($1)', [SCHEMA_VERSION]);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [WRITE_LOCK_KEY]);
  }
}

/** Connection failures that are worth retrying: network drops, timeouts, a busy or restarting server. */
function isTransient(error) {
  return (
    /Connection terminated|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE/i.test(error.message) ||
    ['57P01', '57P03', '53300', '08006', '08001', 'XX000'].includes(error.code)
  );
}

/** Takes a connection from the pool, retrying a few times so a brief network hiccup does not stop the app. */
async function connectWithRetry(attempts = 5) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await pool.connect();
    } catch (error) {
      if (attempt >= attempts || !isTransient(error)) throw error;
      const delay = 1000 * 2 ** (attempt - 1);
      console.warn(`[db] Could not connect (${error.message}); retrying in ${delay / 1000}s (attempt ${attempt + 1} of ${attempts})…`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * Connects to PostgreSQL and creates any missing tables. Existing data is never touched,
 * so it survives restarts and deploys. Safe to call more than once.
 */
export function initDb() {
  if (!ready) {
    pool ??= createPool();
    ready = (async () => {
      const client = await connectWithRetry();
      try {
        await migrate(client);
      } finally {
        client.release();
      }
    })().catch((error) => {
      ready = null;
      throw error;
    });
  }
  return ready;
}

export async function closeDb() {
  const closing = pool;
  pool = null;
  ready = null;
  if (closing) await closing.end();
}

/** Deletes every table and recreates the empty schema. Used by `npm run seed -- --reset`. */
export async function resetSchema() {
  pool ??= createPool();
  await pool.query(`DROP TABLE IF EXISTS ${TABLES.join(', ')} CASCADE`);
  ready = null;
  await initDb();
}

/** Empties every table and restarts id numbering. Used between tests. */
export async function truncateAll() {
  await initDb();
  await pool.query(`TRUNCATE ${TABLES.filter((t) => t !== 'schema_info').join(', ')} RESTART IDENTITY CASCADE`);
}

/** Drops the test schema (only when one is configured). */
export async function dropTestSchema() {
  if (!pool || !config.databaseSchema) return;
  await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(config.databaseSchema)} CASCADE`);
}

/** The connection queries should run on: the current transaction's client, or the pool. */
async function executor() {
  const current = transactionContext.getStore();
  if (current) return current.client;
  await initDb();
  return pool;
}

/**
 * Runs a query. `params` is either an array for `$1, $2…` placeholders, or an object for
 * `:name` placeholders (each name may appear several times).
 */
export async function query(sql, params = []) {
  let text = sql;
  let values = params;
  if (!Array.isArray(params)) {
    const names = [];
    text = sql.replace(/(?<!:):([A-Za-z_]\w*)/g, (_, name) => {
      if (!(name in params)) throw new Error(`Missing SQL parameter :${name}`);
      let index = names.indexOf(name);
      if (index === -1) index = names.push(name) - 1;
      return `$${index + 1}`;
    });
    values = names.map((name) => params[name]);
  }
  return (await executor()).query(text, values);
}

/** First row of the result, or undefined. */
export async function one(sql, params) {
  return (await query(sql, params)).rows[0];
}

/** Every row of the result. */
export async function all(sql, params) {
  return (await query(sql, params)).rows;
}

/** Runs a statement and returns how many rows it changed. */
export async function run(sql, params) {
  return (await query(sql, params)).rowCount;
}

/**
 * Runs `work` inside a transaction. Nested calls become savepoints, so services can
 * compose each other freely; any thrown error rolls back to the matching level.
 *
 * Top-level transactions also take a shared advisory lock, so write transactions run one
 * at a time. That keeps check-then-write rules (free beds, escalation, allocation runs)
 * correct when a request and the background jobs act at the same moment.
 */
export async function transaction(work) {
  const current = transactionContext.getStore();
  if (current) {
    const savepoint = `sp_${current.depth}`;
    await current.client.query(`SAVEPOINT ${savepoint}`);
    try {
      const result = await transactionContext.run({ client: current.client, depth: current.depth + 1 }, work);
      await current.client.query(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      await current.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      await current.client.query(`RELEASE SAVEPOINT ${savepoint}`);
      throw error;
    }
  }

  await initDb();
  const client = await pool.connect();
  let broken = null;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [WRITE_LOCK_KEY]);
    const result = await transactionContext.run({ client, depth: 1 }, work);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError) => {
      broken = rollbackError;
    });
    throw error;
  } finally {
    client.release(broken ?? undefined);
  }
}

/** Normalises optional values ('' and undefined) to NULL. */
export function nullable(value) {
  return value === undefined || value === '' ? null : value;
}
