import { nullable, statement } from '../db/connection.js';

const STUDENT_SELECT = `
  SELECT s.id, s.user_id, s.matric_number, s.gender, s.course, s.level, s.phone,
         u.name, u.email, u.is_active, u.created_at
    FROM student_profiles s
    JOIN users u ON u.id = s.user_id`;

/** Applicants waiting for a room: active account, application submitted, no active allocation. */
const AWAITING = `
  FROM student_profiles s
  JOIN users u ON u.id = s.user_id AND u.is_active = 1
  JOIN preferences p ON p.student_id = s.id
 WHERE NOT EXISTS (SELECT 1 FROM allocations a WHERE a.student_id = s.id AND a.vacated_at IS NULL)`;

/** The payment status shown for a student: successful if any attempt succeeded, else the latest attempt's. */
const PAYMENT_STATUS = `
  COALESCE(
    (SELECT 'successful' FROM payments x WHERE x.student_id = s.id AND x.status = 'successful'),
    (SELECT x.status FROM payments x WHERE x.student_id = s.id ORDER BY x.created_at DESC, x.id DESC LIMIT 1)
  )`;

export function create({ userId, matricNumber, gender, course, level, phone }) {
  const result = statement(
    `INSERT INTO student_profiles (user_id, matric_number, gender, course, level, phone)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(userId, matricNumber, gender, course, level, nullable(phone));
  return Number(result.lastInsertRowid);
}

export function findById(id) {
  return statement(`${STUDENT_SELECT} WHERE s.id = ?`).get(id);
}

export function findByUserId(userId) {
  return statement(`${STUDENT_SELECT} WHERE s.user_id = ?`).get(userId);
}

export function matricExists(matricNumber) {
  return Boolean(statement('SELECT 1 FROM student_profiles WHERE matric_number = ?').get(matricNumber));
}

/**
 * Lists students with their application, allocation and payment state for the admin views.
 * `allocation` filters by 'allocated' | 'waiting' (applied, no room yet) | 'not_applied'.
 */
export function listWithStatus({ search, gender, level, allocation } = {}) {
  const pattern = search ? `%${search}%` : null;
  return statement(
    `SELECT s.id, s.matric_number, s.gender, s.course, s.level, u.name, u.email, u.is_active,
            p.date_applied,
            a.id AS allocation_id, a.compatibility_score, r.hostel_name, r.room_number,
            ${PAYMENT_STATUS} AS payment_status
       FROM student_profiles s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN preferences p ON p.student_id = s.id
       LEFT JOIN allocations a ON a.student_id = s.id AND a.vacated_at IS NULL
       LEFT JOIN rooms r ON r.id = a.room_id
      WHERE (:pattern IS NULL OR u.name LIKE :pattern OR s.matric_number LIKE :pattern OR s.course LIKE :pattern)
        AND (:gender IS NULL OR s.gender = :gender)
        AND (:level IS NULL OR s.level = :level)
        AND (:allocation IS NULL
             OR (:allocation = 'allocated' AND a.id IS NOT NULL)
             OR (:allocation = 'waiting' AND a.id IS NULL AND p.id IS NOT NULL)
             OR (:allocation = 'not_applied' AND p.id IS NULL))
      ORDER BY u.name`,
  ).all({ pattern, gender: nullable(gender), level: level ? Number(level) : null, allocation: nullable(allocation) });
}

/** Applicants of one gender and level waiting for a room, with their answers, earliest application first. */
export function listAwaitingAllocation(gender, level) {
  return statement(
    `SELECT s.id, s.gender, s.course, s.level, u.name,
            p.sleep_schedule, p.social_habits, p.noise_tolerance, p.study_habits, p.date_applied
     ${AWAITING} AND s.gender = ? AND s.level = ?
      ORDER BY p.date_applied, s.id`,
  ).all(gender, level);
}

export function countAwaitingAllocation({ gender, level } = {}) {
  return statement(
    `SELECT COUNT(*) AS count ${AWAITING}
       AND (:gender IS NULL OR s.gender = :gender) AND (:level IS NULL OR s.level = :level)`,
  ).get({ gender: nullable(gender), level: level ?? null }).count;
}

/**
 * Gender/level groups with waiting applicants. With `cutoffIso`, only groups whose earliest
 * waiting application was made on or before it.
 */
export function waitingGroups(cutoffIso = null) {
  return statement(
    `SELECT s.gender, s.level, MIN(p.date_applied) AS earliest, COUNT(*) AS applicants
     ${AWAITING}
      GROUP BY s.gender, s.level
     HAVING :cutoff IS NULL OR MIN(p.date_applied) <= :cutoff
      ORDER BY earliest`,
  ).all({ cutoff: cutoffIso });
}
