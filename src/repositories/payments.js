import { all, nullable, one, run } from '../db/connection.js';
import { nowIso } from '../lib/time.js';

/** Records a new Paystack attempt as pending until Paystack reports the result. */
export async function createAttempt({ studentId, amount, reference }) {
  const now = nowIso();
  await run(
    `INSERT INTO payments (student_id, amount, paystack_reference, status, created_at, updated_at)
     VALUES ($1, $2, $3, 'pending', $4, $4)`,
    [studentId, amount, reference, now],
  );
}

export function findByReference(reference) {
  return one('SELECT * FROM payments WHERE paystack_reference = $1', [reference]);
}

export function listByStudent(studentId) {
  return all('SELECT * FROM payments WHERE student_id = $1 ORDER BY created_at DESC, id DESC', [studentId]);
}

export function findSuccessful(studentId) {
  return one(`SELECT * FROM payments WHERE student_id = $1 AND status = 'successful' ORDER BY id LIMIT 1`, [studentId]);
}

/**
 * Saves the result Paystack reported for an attempt. A successful attempt is final, so it
 * is never downgraded by a late or repeated report.
 */
export async function recordResult(reference, { status, gatewayResponse, paidAt }) {
  await run(
    `UPDATE payments
        SET status = :status::text, gateway_response = :gatewayResponse, updated_at = :now::timestamptz,
            payment_date = CASE WHEN :status::text = 'successful'
                                THEN COALESCE(:paidAt::timestamptz, :now::timestamptz) ELSE payment_date END
      WHERE paystack_reference = :reference AND status <> 'successful'`,
    { reference, status, gatewayResponse: nullable(gatewayResponse), paidAt: nullable(paidAt), now: nowIso() },
  );
}

/** How many allocated students there are and how many of them have paid. */
export function allocatedSummary() {
  return one(
    `SELECT COUNT(*) AS allocated,
            COUNT(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM payments p WHERE p.student_id = a.student_id AND p.status = 'successful'
            )) AS paid
       FROM allocations a
      WHERE a.vacated_at IS NULL`,
  );
}
