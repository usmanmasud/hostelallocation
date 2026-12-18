import { all, nullable, one } from '../db/connection.js';

const STUDENT_SELECT = `
  SELECT s.id, s.user_id, s.matric_number, s.gender, s.course, s.level, s.phone,
         u.name, u.email, u.is_active, u.created_at
    FROM student_profiles s
    JOIN users u ON u.id = s.user_id`;

/** Applicants waiting for a room: active account, application submitted, no active allocation. */
const AWAITING = `
  FROM student_profiles s
  JOIN users u ON u.id = s.user_id AND u.is_active
  JOIN preferences p ON p.student_id = s.id
 WHERE NOT EXISTS (SELECT 1 FROM allocations a WHERE a.student_id = s.id AND a.vacated_at IS NULL)`;

/** The payment status shown for a student: successful if any attempt succeeded, else the latest attempt's. */
const PAYMENT_STATUS = `
  COALESCE(
    (SELECT 'successful' FROM payments x WHERE x.student_id = s.id AND x.status = 'successful' LIMIT 1),
    (SELECT x.status FROM payments x WHERE x.student_id = s.id ORDER BY x.created_at DESC, x.id DESC LIMIT 1)
  )`;

export async function create({ userId, matricNumber, gender, course, level, phone }) {
  const row = await one(
    `INSERT INTO student_profiles (user_id, matric_number, gender, course, level, phone)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [userId, matricNumber, gender, course, level, nullable(phone)],
  );
  return row.id;
}

export function findById(id) {
  return one(`${STUDENT_SELECT} WHERE s.id = $1`, [id]);
}

export function findByUserId(userId) {
  return one(`${STUDENT_SELECT} WHERE s.user_id = $1`, [userId]);
}

export async function matricExists(matricNumber) {
  return Boolean(await one('SELECT 1 FROM student_profiles WHERE lower(matric_number) = lower($1)', [matricNumber]));
}

/**
 * Lists students with their application, allocation and payment state for the admin views.
 * `allocation` filters by 'allocated' | 'waiting' (applied, no room yet) | 'not_applied'.
 */
export function listWithStatus({ search, gender, level, allocation } = {}) {
  const pattern = search ? `%${search}%` : null;
  return all(
    `SELECT s.id, s.matric_number, s.gender, s.course, s.level, u.name, u.email, u.is_active,
            p.date_applied,
            a.id AS allocation_id, a.compatibility_score, r.hostel_name, r.room_number,
            ${PAYMENT_STATUS} AS payment_status
       FROM student_profiles s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN preferences p ON p.student_id = s.id
       LEFT JOIN allocations a ON a.student_id = s.id AND a.vacated_at IS NULL
       LEFT JOIN rooms r ON r.id = a.room_id
      WHERE (:pattern::text IS NULL OR u.name ILIKE :pattern OR s.matric_number ILIKE :pattern OR s.course ILIKE :pattern)
        AND (:gender::text IS NULL OR s.gender = :gender)
        AND (:level::integer IS NULL OR s.level = :level)
        AND (:allocation::text IS NULL
             OR (:allocation = 'allocated' AND a.id IS NOT NULL)
             OR (:allocation = 'waiting' AND a.id IS NULL AND p.id IS NOT NULL)
             OR (:allocation = 'not_applied' AND p.id IS NULL))
      ORDER BY u.name`,
    { pattern, gender: nullable(gender), level: level ? Number(level) : null, allocation: nullable(allocation) },
  );
}

/** Applicants of one gender and level waiting for a room, with their answers, earliest application first. */
export function listAwaitingAllocation(gender, level) {
  return all(
    `SELECT s.id, s.gender, s.course, s.level, u.name,
            p.sleep_schedule, p.social_habits, p.noise_tolerance, p.study_habits, p.date_applied
     ${AWAITING} AND s.gender = $1 AND s.level = $2
      ORDER BY p.date_applied, s.id`,
    [gender, level],
  );
}

export async function countAwaitingAllocation({ gender, level } = {}) {
  const row = await one(
    `SELECT COUNT(*) AS count ${AWAITING}
       AND (:gender::text IS NULL OR s.gender = :gender) AND (:level::integer IS NULL OR s.level = :level)`,
    { gender: nullable(gender), level: level ?? null },
  );
  return row.count;
}

/**
 * Gender/level groups with waiting applicants. With `cutoffIso`, only groups whose earliest
 * waiting application was made on or before it.
 */
export function waitingGroups(cutoffIso = null) {
  return all(
    `SELECT s.gender, s.level, MIN(p.date_applied) AS earliest, COUNT(*) AS applicants
     ${AWAITING}
      GROUP BY s.gender, s.level
     HAVING :cutoff::timestamptz IS NULL OR MIN(p.date_applied) <= :cutoff::timestamptz
      ORDER BY earliest`,
    { cutoff: cutoffIso },
  );
}
