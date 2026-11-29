import { nullable, statement } from '../db/connection.js';
import { nowIso } from '../lib/time.js';

export function create({ userId, subject, body, link }) {
  statement(
    `INSERT INTO notifications (user_id, subject, body, link, created_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(userId, subject, body, nullable(link), nowIso());
}

export function listForUser(userId, limit = 50) {
  return statement(
    `SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
  ).all(userId, limit);
}

export function unreadCount(userId) {
  return statement(`SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND is_read = 0`).get(userId).count;
}

/** Marks one notification read and returns it, or undefined when it is not the user's. */
export function markRead(id, userId) {
  statement('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?').run(id, userId);
  return statement('SELECT * FROM notifications WHERE id = ? AND user_id = ?').get(id, userId);
}

export function markAllRead(userId) {
  statement('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0').run(userId);
}
