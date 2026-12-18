import { all, nullable, one, run } from '../db/connection.js';
import { nowIso } from '../lib/time.js';

const COMPLAINT_SELECT = `
  SELECT c.*, s.user_id AS student_user_id, u.name AS student_name, u.email AS student_email, s.matric_number,
         r.hostel_name, r.room_number, d.name AS confirmed_by_name
    FROM complaints c
    JOIN student_profiles s ON s.id = c.student_id
    JOIN users u ON u.id = s.user_id
    LEFT JOIN rooms r ON r.id = c.room_id
    LEFT JOIN users d ON d.id = c.confirmed_by`;

/** Complaints still waiting for the Hostel Administrator: no feedback sent and not resolved or escalated. */
const UNATTENDED = `c.status IN ('pending', 'seen') AND c.feedback IS NULL`;

export async function create({ studentId, roomId, category, title, description, submittedAt = nowIso() }) {
  const row = await one(
    `INSERT INTO complaints (student_id, room_id, category, title, description, submitted_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
    [studentId, nullable(roomId), category, title, description, submittedAt],
  );
  return row.id;
}

export function findById(id) {
  return one(`${COMPLAINT_SELECT} WHERE c.id = $1`, [id]);
}

export function listByStudent(studentId) {
  return all(`${COMPLAINT_SELECT} WHERE c.student_id = $1 ORDER BY c.submitted_at DESC`, [studentId]);
}

/** Hostel Administrator's list: unattended complaints first, oldest first. */
export function list({ status, category } = {}) {
  return all(
    `${COMPLAINT_SELECT}
      WHERE (:status::text IS NULL OR c.status = :status)
        AND (:category::text IS NULL OR c.category = :category)
      ORDER BY NOT (${UNATTENDED}), c.status = 'resolved', c.submitted_at`,
    { status: nullable(status), category: nullable(category) },
  );
}

/** Dean's section: every complaint that has been escalated, awaiting confirmation first. */
export function listEscalated({ state } = {}) {
  return all(
    `${COMPLAINT_SELECT}
      WHERE c.escalation_level > 0
        AND (:state::text IS NULL
             OR (:state = 'awaiting' AND c.confirmed_at IS NULL)
             OR (:state = 'confirmed' AND c.confirmed_at IS NOT NULL AND c.status <> 'resolved')
             OR (:state = 'resolved' AND c.status = 'resolved'))
      ORDER BY c.confirmed_at IS NOT NULL, c.status = 'resolved', c.escalated_at`,
    { state: nullable(state) },
  );
}

/**
 * The Hostel Administrator opening a pending complaint marks it as seen; this alone does not
 * count as attending to it. Escalated or resolved complaints are left as they are.
 */
export async function markSeen(id, now = nowIso()) {
  await run(`UPDATE complaints SET status = 'seen', seen_at = $1 WHERE id = $2 AND status = 'pending'`, [now, id]);
}

/**
 * Records the Hostel Administrator's feedback and, optionally, marks the complaint resolved.
 * Escalated complaints belong to the Dean, so they are left alone. Returns true when applied.
 */
export async function sendFeedback(id, { feedback, resolve }, now = nowIso()) {
  const changed = await run(
    `UPDATE complaints
        SET feedback = :feedback, feedback_at = :now::timestamptz, updated_at = :now::timestamptz,
            seen_at = COALESCE(seen_at, :now::timestamptz),
            status = CASE WHEN :resolve::boolean THEN 'resolved' WHEN status = 'pending' THEN 'seen' ELSE status END,
            resolved_at = CASE WHEN :resolve::boolean THEN COALESCE(resolved_at, :now::timestamptz) ELSE resolved_at END
      WHERE id = :id AND status IN ('pending', 'seen', 'resolved') AND escalation_level = 0`,
    { id, feedback, resolve: Boolean(resolve), now },
  );
  return changed === 1;
}

/** The Dean's confirmation of an escalated complaint, with its updated status. Returns true when applied. */
export async function confirmByDean(id, { deanId, confirmation, status }, now = nowIso()) {
  const changed = await run(
    `UPDATE complaints
        SET confirmed_by = :deanId, confirmation = :confirmation,
            confirmed_at = COALESCE(confirmed_at, :now::timestamptz),
            status = :status::text, updated_at = :now::timestamptz,
            resolved_at = CASE WHEN :status::text = 'resolved' THEN COALESCE(resolved_at, :now::timestamptz) ELSE NULL END
      WHERE id = :id AND escalation_level > 0`,
    { id, deanId, confirmation, status, now },
  );
  return changed === 1;
}

/** Unattended complaints submitted on or before `cutoffIso` whose reminder has not been sent. */
export function listDueForReminder(cutoffIso) {
  return all(
    `${COMPLAINT_SELECT} WHERE ${UNATTENDED} AND NOT c.reminder_sent AND c.submitted_at <= $1 ORDER BY c.submitted_at`,
    [cutoffIso],
  );
}

/** Returns true when this call recorded the reminder (so it is sent only once). */
export async function markReminderSent(id) {
  const changed = await run(
    `UPDATE complaints AS c SET reminder_sent = TRUE WHERE id = $1 AND NOT reminder_sent AND ${UNATTENDED}`,
    [id],
  );
  return changed === 1;
}

/** Unattended complaints submitted on or before `cutoffIso` (opened-but-unanswered ones included). */
export function listDueForEscalation(cutoffIso) {
  return all(`${COMPLAINT_SELECT} WHERE ${UNATTENDED} AND c.submitted_at <= $1 ORDER BY c.submitted_at`, [cutoffIso]);
}

/**
 * Moves a complaint to the Dean's section. The WHERE clause re-checks that it is still
 * unattended, so one answered in the meantime is left alone. Returns true when escalated.
 */
export async function markEscalated(id, now = nowIso()) {
  const changed = await run(
    `UPDATE complaints AS c
        SET status = 'escalated', escalation_level = escalation_level + 1, escalated_at = $1, updated_at = $1
      WHERE id = $2 AND ${UNATTENDED}`,
    [now, id],
  );
  return changed === 1;
}

export async function countsByStatus() {
  const rows = await all('SELECT status, COUNT(*) AS count FROM complaints GROUP BY status');
  const counts = { pending: 0, seen: 0, escalated: 0, resolved: 0 };
  for (const row of rows) counts[row.status] = row.count;
  return counts;
}

export async function countAwaitingDean() {
  const row = await one('SELECT COUNT(*) AS count FROM complaints WHERE escalation_level > 0 AND confirmed_at IS NULL');
  return row.count;
}
