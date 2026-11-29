import * as notifications from '../repositories/notifications.js';
import * as users from '../repositories/users.js';

export function notifyUser(userId, { subject, body, link }) {
  notifications.create({ userId, subject, body, link });
}

/** Sends an in-app notification to every active user with the given role. */
export function notifyRole(role, message) {
  for (const user of users.listActiveByRole(role)) notifyUser(user.id, message);
}
