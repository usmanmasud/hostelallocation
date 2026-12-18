import { createApp } from './app.js';
import { config } from './config.js';
import { closeDb, initDb } from './db/connection.js';
import { ensureBootstrapAdmin } from './services/accountService.js';
import { startScheduler } from './services/scheduler.js';

await initDb();

const admin = await ensureBootstrapAdmin();
if (admin) {
  console.log('\nCreated the first System Administrator account:');
  console.log(`  Email:    ${admin.email}`);
  if (admin.generated) console.log(`  Password: ${admin.password}   (shown once — change it after signing in)`);
  console.log('');
}

const app = createApp();
const stopJobs = startScheduler(config.jobIntervalMinutes);
const pruneSessions = setInterval(() => {
  app.locals.sessionStore.pruneExpired().catch((error) => console.error('[sessions] Pruning failed:', error.message));
}, 60 * 60 * 1000);
pruneSessions.unref();

const server = app.listen(config.port, () => {
  console.log(`Hostel Management System (BUK) running at http://localhost:${config.port}`);
  console.log(`Automatic allocation and complaint checks run every ${config.jobIntervalMinutes} minute(s).`);
});

function shutdown(signal) {
  console.log(`\n${signal} received, shutting down…`);
  stopJobs();
  server.close(async () => {
    await closeDb().catch(() => {});
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
