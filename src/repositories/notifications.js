import { all, nullable, one, run } from '../db/connection.js';
import { nowIso } from '../lib/time.js';

export async function create({ userId, subject, body, link }) {
  await run(
    `INSERT INTO notifications (user_id, subject, body, link, created_at) VALUES ($1, $2, $3, $4, $5)`,
    [userId, subject, body, nullable(link), nowIso()],
  );
}

export function listForUser(userId, limit = 50) {
  return all(
    `SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
    [userId, limit],
  );
}

export async function unreadCount(userId) {
  const row = await one(`SELECT COUNT(*) AS count FROM notifications WHERE user_id = $1 AND NOT is_read`, [userId]);
  return row.count;
}

/** Marks one notification read and returns it, or undefined when it is not the user's. */
export function markRead(id, userId) {
  return one('UPDATE notifications SET is_read = TRUE WHERE id = $1 AND user_id = $2 RETURNING *', [id, userId]);
}

export async function markAllRead(userId) {
  await run('UPDATE notifications SET is_read = TRUE WHERE user_id = $1 AND NOT is_read', [userId]);
}
