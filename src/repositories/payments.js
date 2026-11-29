import { nullable, statement } from '../db/connection.js';
import { nowIso } from '../lib/time.js';

/** Records a new Paystack attempt as pending until Paystack reports the result. */
export function createAttempt({ studentId, amount, reference }) {
  const now = nowIso();
  statement(
    `INSERT INTO payments (student_id, amount, paystack_reference, status, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', ?, ?)`,
  ).run(studentId, amount, reference, now, now);
}

export function findByReference(reference) {
  return statement('SELECT * FROM payments WHERE paystack_reference = ?').get(reference);
}

export function listByStudent(studentId) {
  return statement('SELECT * FROM payments WHERE student_id = ? ORDER BY created_at DESC, id DESC').all(studentId);
}

export function findSuccessful(studentId) {
  return statement(`SELECT * FROM payments WHERE student_id = ? AND status = 'successful' ORDER BY id LIMIT 1`).get(studentId);
}

/**
 * Saves the result Paystack reported for an attempt. A successful attempt is final, so it
 * is never downgraded by a late or repeated report.
 */
export function recordResult(reference, { status, gatewayResponse, paidAt }) {
  statement(
    `UPDATE payments
        SET status = :status, gateway_response = :gatewayResponse, updated_at = :now,
            payment_date = CASE WHEN :status = 'successful' THEN COALESCE(:paidAt, :now) ELSE payment_date END
      WHERE paystack_reference = :reference AND status <> 'successful'`,
  ).run({ reference, status, gatewayResponse: nullable(gatewayResponse), paidAt: nullable(paidAt), now: nowIso() });
}

/** How many allocated students there are and how many of them have paid. */
export function allocatedSummary() {
  return statement(
    `SELECT COUNT(*) AS allocated,
            SUM(EXISTS (SELECT 1 FROM payments p WHERE p.student_id = a.student_id AND p.status = 'successful')) AS paid
       FROM allocations a
      WHERE a.vacated_at IS NULL`,
  ).get();
}
