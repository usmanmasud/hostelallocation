import { nullable, statement } from '../db/connection.js';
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

export function create({ studentId, roomId, category, title, description, submittedAt = nowIso() }) {
  const result = statement(
    `INSERT INTO complaints (student_id, room_id, category, title, description, submitted_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(studentId, nullable(roomId), category, title, description, submittedAt, submittedAt);
  return Number(result.lastInsertRowid);
}

export function findById(id) {
  return statement(`${COMPLAINT_SELECT} WHERE c.id = ?`).get(id);
}

export function listByStudent(studentId) {
  return statement(`${COMPLAINT_SELECT} WHERE c.student_id = ? ORDER BY c.submitted_at DESC`).all(studentId);
}

/** Hostel Administrator's list: unattended complaints first, oldest first. */
export function list({ status, category } = {}) {
  return statement(
    `${COMPLAINT_SELECT}
      WHERE (:status IS NULL OR c.status = :status)
        AND (:category IS NULL OR c.category = :category)
      ORDER BY NOT (${UNATTENDED}), c.status = 'resolved', c.submitted_at`,
  ).all({ status: nullable(status), category: nullable(category) });
}

/** Dean's section: every complaint that has been escalated, awaiting confirmation first. */
export function listEscalated({ state } = {}) {
  return statement(
    `${COMPLAINT_SELECT}
      WHERE c.escalation_level > 0
        AND (:state IS NULL
             OR (:state = 'awaiting' AND c.confirmed_at IS NULL)
             OR (:state = 'confirmed' AND c.confirmed_at IS NOT NULL AND c.status <> 'resolved')
             OR (:state = 'resolved' AND c.status = 'resolved'))
      ORDER BY c.confirmed_at IS NOT NULL, c.status = 'resolved', c.escalated_at`,
  ).all({ state: nullable(state) });
}

/**
 * The Hostel Administrator opening a pending complaint marks it as seen; this alone does not
 * count as attending to it. Escalated or resolved complaints are left as they are.
 */
export function markSeen(id, now = nowIso()) {
  statement(`UPDATE complaints SET status = 'seen', seen_at = :now WHERE id = :id AND status = 'pending'`).run({ id, now });
}

/**
 * Records the Hostel Administrator's feedback and, optionally, marks the complaint resolved.
 * Escalated complaints belong to the Dean, so they are left alone. Returns true when applied.
 */
export function sendFeedback(id, { feedback, resolve }, now = nowIso()) {
  return statement(
    `UPDATE complaints
        SET feedback = :feedback, feedback_at = :now, updated_at = :now,
            seen_at = COALESCE(seen_at, :now),
            status = CASE WHEN :resolve THEN 'resolved' WHEN status = 'pending' THEN 'seen' ELSE status END,
            resolved_at = CASE WHEN :resolve THEN COALESCE(resolved_at, :now) ELSE resolved_at END
      WHERE id = :id AND status IN ('pending', 'seen', 'resolved') AND escalation_level = 0`,
  ).run({ id, feedback, resolve: resolve ? 1 : 0, now }).changes === 1;
}

/** The Dean's confirmation of an escalated complaint, with its updated status. Returns true when applied. */
export function confirmByDean(id, { deanId, confirmation, status }, now = nowIso()) {
  return statement(
    `UPDATE complaints
        SET confirmed_by = :deanId, confirmation = :confirmation, confirmed_at = COALESCE(confirmed_at, :now),
            status = :status, updated_at = :now,
            resolved_at = CASE WHEN :status = 'resolved' THEN COALESCE(resolved_at, :now) ELSE NULL END
      WHERE id = :id AND escalation_level > 0`,
  ).run({ id, deanId, confirmation, status, now }).changes === 1;
}

/** Unattended complaints submitted on or before `cutoffIso` whose reminder has not been sent. */
export function listDueForReminder(cutoffIso) {
  return statement(
    `${COMPLAINT_SELECT} WHERE ${UNATTENDED} AND c.reminder_sent = 0 AND c.submitted_at <= ? ORDER BY c.submitted_at`,
  ).all(cutoffIso);
}

/** Returns true when this call recorded the reminder (so it is sent only once). */
export function markReminderSent(id) {
  return statement(`UPDATE complaints AS c SET reminder_sent = 1 WHERE id = ? AND reminder_sent = 0 AND ${UNATTENDED}`)
    .run(id).changes === 1;
}

/** Unattended complaints submitted on or before `cutoffIso` (opened-but-unanswered ones included). */
export function listDueForEscalation(cutoffIso) {
  return statement(`${COMPLAINT_SELECT} WHERE ${UNATTENDED} AND c.submitted_at <= ? ORDER BY c.submitted_at`).all(cutoffIso);
}

/**
 * Moves a complaint to the Dean's section. The WHERE clause re-checks that it is still
 * unattended, so one answered in the meantime is left alone. Returns true when escalated.
 */
export function markEscalated(id, now = nowIso()) {
  return statement(
    `UPDATE complaints AS c
        SET status = 'escalated', escalation_level = escalation_level + 1, escalated_at = ?, updated_at = ?
      WHERE id = ? AND ${UNATTENDED}`,
  ).run(now, now, id).changes === 1;
}

export function countsByStatus() {
  const rows = statement('SELECT status, COUNT(*) AS count FROM complaints GROUP BY status').all();
  const counts = { pending: 0, seen: 0, escalated: 0, resolved: 0 };
  for (const row of rows) counts[row.status] = row.count;
  return counts;
}

export function countAwaitingDean() {
  return statement('SELECT COUNT(*) AS count FROM complaints WHERE escalation_level > 0 AND confirmed_at IS NULL').get().count;
}
