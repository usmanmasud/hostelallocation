import { all, one, run } from '../db/connection.js';
import { nowIso } from '../lib/time.js';

export async function create({ studentId, roomId, batchId, allocatedAt = nowIso() }) {
  const row = await one(
    `INSERT INTO allocations (student_id, room_id, batch_id, allocated_at) VALUES ($1, $2, $3, $4) RETURNING id`,
    [studentId, roomId, batchId, allocatedAt],
  );
  return row.id;
}

/** The student's current allocation joined with its room, or undefined. */
export function findActiveByStudent(studentId) {
  return one(
    `SELECT a.*, r.hostel_name, r.room_number, r.level, r.capacity, r.current_occupancy
       FROM allocations a
       JOIN rooms r ON r.id = a.room_id
      WHERE a.student_id = $1 AND a.vacated_at IS NULL`,
    [studentId],
  );
}

/** Current occupants of a room with their profile and preference answers. */
export function listOccupants(roomId) {
  return all(
    `SELECT a.id AS allocation_id, a.compatibility_score, a.allocated_at,
            s.id, s.matric_number, s.gender, s.course, s.level, u.name,
            p.sleep_schedule, p.social_habits, p.noise_tolerance, p.study_habits
       FROM allocations a
       JOIN student_profiles s ON s.id = a.student_id
       JOIN users u ON u.id = s.user_id
       LEFT JOIN preferences p ON p.student_id = s.id
      WHERE a.room_id = $1 AND a.vacated_at IS NULL
      ORDER BY a.allocated_at, s.id`,
    [roomId],
  );
}

export function listActive({ hostel, search } = {}) {
  const pattern = search ? `%${search}%` : null;
  return all(
    `SELECT a.id, a.compatibility_score, a.allocated_at, a.batch_id,
            s.id AS student_id, s.matric_number, s.course, s.level, s.gender, u.name,
            r.id AS room_id, r.hostel_name, r.room_number, r.level AS room_level, r.capacity, r.current_occupancy
       FROM allocations a
       JOIN student_profiles s ON s.id = a.student_id
       JOIN users u ON u.id = s.user_id
       JOIN rooms r ON r.id = a.room_id
      WHERE a.vacated_at IS NULL
        AND (:hostel::text IS NULL OR r.hostel_name = :hostel)
        AND (:pattern::text IS NULL OR u.name ILIKE :pattern OR s.matric_number ILIKE :pattern)
      ORDER BY r.hostel_name, r.room_number, u.name`,
    { hostel: hostel || null, pattern },
  );
}

export function listRecent(limit = 8) {
  return all(
    `SELECT a.id, a.compatibility_score, a.allocated_at, u.name, s.matric_number, r.hostel_name, r.room_number
       FROM allocations a
       JOIN student_profiles s ON s.id = a.student_id
       JOIN users u ON u.id = s.user_id
       JOIN rooms r ON r.id = a.room_id
      WHERE a.vacated_at IS NULL
      ORDER BY a.allocated_at DESC, a.id DESC
      LIMIT $1`,
    [limit],
  );
}

export async function setScore(id, score) {
  await run('UPDATE allocations SET compatibility_score = $1 WHERE id = $2', [score, id]);
}

export async function markVacated(id) {
  await run('UPDATE allocations SET vacated_at = $1 WHERE id = $2 AND vacated_at IS NULL', [nowIso(), id]);
}

export async function averageScore() {
  const row = await one(
    `SELECT AVG(compatibility_score) AS average FROM allocations
      WHERE vacated_at IS NULL AND compatibility_score IS NOT NULL`,
  );
  return row.average;
}
