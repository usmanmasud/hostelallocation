import { config } from '../config.js';
import { transaction } from '../db/connection.js';
import { ADMIN_ROLES, ROLES } from '../lib/constants.js';
import { DomainError } from '../lib/errors.js';
import { generatePassword, hashPassword, verifyPassword } from '../lib/password.js';
import * as students from '../repositories/students.js';
import * as users from '../repositories/users.js';
import { releaseAllocation } from './allocationService.js';

// Compared against when the email is unknown, so failed logins take the same time either way.
const DUMMY_HASH = await hashPassword(generatePassword());

/** Creates a student account and its profile (FR1). */
export async function registerStudent({ name, email, password, matricNumber, gender, course, level, phone }) {
  if (await users.emailExists(email)) throw new DomainError('An account with this email address already exists.');
  if (await students.matricExists(matricNumber)) throw new DomainError('An account with this matric number already exists.');
  const passwordHash = await hashPassword(password);
  return transaction(async () => {
    const userId = await users.create({ name, email, passwordHash, role: ROLES.STUDENT });
    await students.create({ userId, matricNumber, gender, course, level, phone });
    return userId;
  });
}

/** Returns the user for valid, active credentials; otherwise throws a DomainError. */
export async function authenticate(email, password) {
  const user = await users.findByEmailWithHash(email);
  const valid = await verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
  if (!user || !valid) throw new DomainError('Incorrect email address or password.');
  if (!user.is_active) throw new DomainError('This account has been deactivated. Please contact the hostel office.');
  await users.recordLogin(user.id);
  const { password_hash: _hash, ...publicUser } = user;
  return publicUser;
}

export async function changePassword(userId, currentPassword, newPassword) {
  if (!(await verifyPassword(currentPassword, await users.findHashById(userId)))) {
    throw new DomainError('Your current password is incorrect.');
  }
  await users.setPasswordHash(userId, await hashPassword(newPassword));
}

export async function createStaffAccount({ name, email, password, role }) {
  if (!ADMIN_ROLES.includes(role)) throw new DomainError('Choose one of the three admin roles.');
  if (await users.emailExists(email)) throw new DomainError('An account with this email address already exists.');
  return users.create({ name, email, passwordHash: await hashPassword(password), role });
}

export async function updateAccount(userId, { name, email }) {
  const user = await users.findById(userId);
  if (!user) throw new DomainError('That user no longer exists.');
  const owner = await users.findByEmailWithHash(email);
  if (owner && owner.id !== userId) throw new DomainError('Another account already uses this email address.');
  await users.update(userId, { name, email });
}

/** Activates or deactivates an account, never leaving the system without an active System Administrator. */
export async function setAccountActive(actorId, userId, isActive) {
  await transaction(async () => {
    const user = await users.findById(userId);
    if (!user) throw new DomainError('That user no longer exists.');
    if (!isActive && user.id === actorId) throw new DomainError('You cannot deactivate your own account.');
    if (!isActive) await assertKeepsASystemAdmin(user);
    await users.setActive(userId, isActive);
  });
}

async function assertKeepsASystemAdmin(user) {
  if (user.role === ROLES.SYSTEM_ADMIN && user.is_active && (await users.countActiveByRole(ROLES.SYSTEM_ADMIN)) <= 1) {
    throw new DomainError('At least one active System Administrator is required.');
  }
}

/**
 * Removes an account and everything that belongs to it (FR16). A student's bed is freed
 * first so room occupancy stays correct.
 */
export async function removeAccount(actorId, userId) {
  await transaction(async () => {
    const user = await users.findById(userId);
    if (!user) throw new DomainError('That user no longer exists.');
    if (user.id === actorId) throw new DomainError('You cannot remove your own account.');
    await assertKeepsASystemAdmin(user);
    const student = user.role === ROLES.STUDENT ? await students.findByUserId(userId) : null;
    if (student) await releaseAllocation(student.id);
    await users.remove(userId);
  });
}

/** Sets a new random password for a user and returns it so it can be passed on once. */
export async function resetPassword(userId) {
  if (!(await users.findById(userId))) throw new DomainError('That user no longer exists.');
  const password = generatePassword();
  await users.setPasswordHash(userId, await hashPassword(password));
  return password;
}

/** Creates the first System Administrator when none exists, so a fresh install can be signed into. */
export async function ensureBootstrapAdmin() {
  if ((await users.countActiveByRole(ROLES.SYSTEM_ADMIN)) > 0) return null;
  const email = config.bootstrapAdmin.email.toLowerCase();
  if (await users.emailExists(email)) return null;
  const password = config.bootstrapAdmin.password || generatePassword();
  await users.create({ name: 'System Administrator', email, passwordHash: await hashPassword(password), role: ROLES.SYSTEM_ADMIN });
  return { email, password, generated: !config.bootstrapAdmin.password };
}
