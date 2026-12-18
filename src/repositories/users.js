import { all, nullable, one, run } from '../db/connection.js';
import { nowIso } from '../lib/time.js';

const PUBLIC_COLUMNS = 'id, name, email, role, is_active, created_at, last_login_at';

export function findById(id) {
  return one(`SELECT ${PUBLIC_COLUMNS} FROM users WHERE id = $1`, [id]);
}

/** Includes the password hash; use only for authentication. */
export function findByEmailWithHash(email) {
  return one(`SELECT ${PUBLIC_COLUMNS}, password_hash FROM users WHERE lower(email) = lower($1)`, [email]);
}

export async function findHashById(id) {
  return (await one('SELECT password_hash FROM users WHERE id = $1', [id]))?.password_hash;
}

export async function emailExists(email) {
  return Boolean(await one('SELECT 1 FROM users WHERE lower(email) = lower($1)', [email]));
}

export async function create({ name, email, passwordHash, role }) {
  const row = await one(
    `INSERT INTO users (name, email, password_hash, role, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [name, email, passwordHash, role, nowIso()],
  );
  return row.id;
}

export function list({ role, search } = {}) {
  const pattern = search ? `%${search}%` : null;
  return all(
    `SELECT ${PUBLIC_COLUMNS} FROM users
      WHERE (:role::text IS NULL OR role = :role)
        AND (:pattern::text IS NULL OR name ILIKE :pattern OR email ILIKE :pattern)
      ORDER BY role, name`,
    { role: nullable(role), pattern },
  );
}

export function listActiveByRole(role) {
  return all(`SELECT ${PUBLIC_COLUMNS} FROM users WHERE role = $1 AND is_active`, [role]);
}

export async function countActiveByRole(role) {
  return (await one('SELECT COUNT(*) AS count FROM users WHERE role = $1 AND is_active', [role])).count;
}

export function countsByRole() {
  return all('SELECT role, COUNT(*) AS count FROM users GROUP BY role');
}

export async function update(id, { name, email }) {
  await run('UPDATE users SET name = $1, email = $2 WHERE id = $3', [name, email, id]);
}

export async function setActive(id, isActive) {
  await run('UPDATE users SET is_active = $1 WHERE id = $2', [Boolean(isActive), id]);
}

export async function setPasswordHash(id, passwordHash) {
  await run('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, id]);
}

export async function recordLogin(id) {
  await run('UPDATE users SET last_login_at = $1 WHERE id = $2', [nowIso(), id]);
}

/** Deletes the user; profile, application, allocation, complaints and payments cascade. */
export async function remove(id) {
  await run('DELETE FROM users WHERE id = $1', [id]);
}
