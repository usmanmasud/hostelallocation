import session from 'express-session';
import { one, run } from '../db/connection.js';

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/** Calls an express-session callback with the result of `work`, or with its error. */
function settle(work, callback) {
  work().then((result) => callback(null, result), (error) => callback(error));
}

/** Stores express-session data in the application's PostgreSQL database. */
export class PgSessionStore extends session.Store {
  #expiresAt(sessionData) {
    const expires = sessionData?.cookie?.expires;
    return expires ? new Date(expires).getTime() : Date.now() + DEFAULT_TTL_MS;
  }

  get(sid, callback) {
    settle(async () => {
      const row = await one('SELECT data, expires_at FROM sessions WHERE sid = $1', [sid]);
      return row && row.expires_at > Date.now() ? JSON.parse(row.data) : null;
    }, callback);
  }

  set(sid, sessionData, callback = () => {}) {
    settle(async () => {
      await run(
        `INSERT INTO sessions (sid, data, expires_at) VALUES ($1, $2, $3)
         ON CONFLICT (sid) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at`,
        [sid, JSON.stringify(sessionData), this.#expiresAt(sessionData)],
      );
    }, callback);
  }

  touch(sid, sessionData, callback = () => {}) {
    settle(() => run('UPDATE sessions SET expires_at = $1 WHERE sid = $2', [this.#expiresAt(sessionData), sid]), callback);
  }

  destroy(sid, callback = () => {}) {
    settle(() => run('DELETE FROM sessions WHERE sid = $1', [sid]), callback);
  }

  async pruneExpired() {
    await run('DELETE FROM sessions WHERE expires_at <= $1', [Date.now()]);
  }
}
