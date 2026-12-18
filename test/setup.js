// Imported first by every test file. Tests need a PostgreSQL server: set TEST_DATABASE_URL
// (or DATABASE_URL). Each test process works in its own schema, which it drops at the end,
// so test files can run in parallel and never touch the application's tables.
import { after } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
process.env.DATABASE_SCHEMA = `test_${process.pid}`;
process.env.SESSION_SECRET = 'test-secret';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_example';
process.env.APP_URL = '';

const { closeDb, dropTestSchema, truncateAll } = await import('../src/db/connection.js');

/** Empties every table, so each test starts from a blank database. */
export async function resetDatabase() {
  await truncateAll();
}

after(async () => {
  await dropTestSchema();
  await closeDb();
});
