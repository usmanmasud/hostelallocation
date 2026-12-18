import * as notifications from '../repositories/notifications.js';
import * as users from '../repositories/users.js';

export async function notifyUser(userId, { subject, body, link }) {
  await notifications.create({ userId, subject, body, link });
}

/** Sends an in-app notification to every active user with the given role. */
export async function notifyRole(role, message) {
  for (const user of await users.listActiveByRole(role)) await notifyUser(user.id, message);
}
