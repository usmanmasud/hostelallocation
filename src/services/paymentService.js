import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { DomainError } from '../lib/errors.js';
import * as allocations from '../repositories/allocations.js';
import * as payments from '../repositories/payments.js';
import * as settings from '../repositories/settings.js';
import * as students from '../repositories/students.js';
import { notifyUser } from './notificationService.js';

const CURRENCY = 'NGN';

/** How Paystack transaction statuses map to the three statuses students see (FR7). */
const STATUS_FROM_PAYSTACK = { success: 'successful', failed: 'failed', abandoned: 'failed', reversed: 'failed' };

export class PaystackError extends Error {
  constructor(message, httpStatus) {
    super(message);
    this.httpStatus = httpStatus;
  }
}

function isPaystackConfigured() {
  return Boolean(config.paystack.secretKey);
}

async function paystack(method, path, body) {
  let response;
  try {
    response = await fetch(`${config.paystack.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${config.paystack.secretKey}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    throw new PaystackError(`Could not reach Paystack (${error.message}).`);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.status) {
    throw new PaystackError(payload.message || `Paystack returned HTTP ${response.status}.`, response.status);
  }
  return payload.data;
}

/** Whether the student may start a payment now, and why not if they may not. */
export async function paymentEligibility(studentId) {
  if (!(await allocations.findActiveByStudent(studentId))) {
    return { allowed: false, reason: 'You can pay the hostel fee once a room has been allocated to you.' };
  }
  if (await payments.findSuccessful(studentId)) return { allowed: false, reason: 'Your hostel fee has been paid.' };
  if (!isPaystackConfigured()) {
    return { allowed: false, reason: 'Online payment is not available yet. Please try again later.' };
  }
  return { allowed: true };
}

/**
 * Starts a Paystack payment for the hostel fee (FR6) and returns the Paystack checkout URL.
 * The attempt is saved as pending first, so it is shown to the student whatever happens next.
 */
export async function startPayment(studentId, { callbackUrl }) {
  const eligibility = await paymentEligibility(studentId);
  if (!eligibility.allowed) throw new DomainError(eligibility.reason);

  const student = await students.findById(studentId);
  const amount = await settings.get('hostelFee');
  const reference = `BUKHMS-${studentId}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  await payments.createAttempt({ studentId, amount, reference });

  try {
    const data = await paystack('POST', '/transaction/initialize', {
      email: student.email,
      amount: amount * 100, // Paystack amounts are in kobo
      currency: CURRENCY,
      reference,
      callback_url: callbackUrl,
      metadata: { student_id: studentId, matric_number: student.matric_number },
    });
    return data.authorization_url;
  } catch (error) {
    if (!(error instanceof PaystackError)) throw error;
    await payments.recordResult(reference, { status: 'failed', gatewayResponse: error.message });
    throw new DomainError(`The payment could not be started: ${error.message}`);
  }
}

/**
 * Asks Paystack for the result of an attempt and saves it. A successful result is accepted
 * only when the amount and currency match what was requested.
 */
export async function verifyPayment(reference) {
  const payment = await payments.findByReference(reference);
  if (!payment || payment.status === 'successful') return payment;

  let data;
  try {
    data = await paystack('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
  } catch (error) {
    // Paystack has no completed transaction for this reference yet: it stays pending.
    if (error instanceof PaystackError && [400, 404].includes(error.httpStatus)) return payment;
    throw error;
  }

  let status = STATUS_FROM_PAYSTACK[data.status] ?? 'pending';
  let gatewayResponse = data.gateway_response;
  // When the Paystack account passes its charges to the customer, `amount` is the fee plus
  // those charges and `requested_amount` is the fee itself, so the fee is checked against that.
  const feePaid = data.requested_amount ?? data.amount;
  if (status === 'successful' && (feePaid !== payment.amount * 100 || data.amount < feePaid || data.currency !== CURRENCY)) {
    status = 'failed';
    gatewayResponse = 'The amount paid did not match the hostel fee.';
  }
  await payments.recordResult(reference, { status, gatewayResponse, paidAt: data.paid_at });

  const updated = await payments.findByReference(reference);
  if (updated.status !== payment.status && updated.status !== 'pending') {
    const student = await students.findById(payment.student_id);
    await notifyUser(student.user_id, {
      subject: updated.status === 'successful' ? 'Hostel fee payment successful' : 'Hostel fee payment failed',
      body:
        updated.status === 'successful'
          ? `Your payment of ₦${payment.amount.toLocaleString('en-NG')} was confirmed by Paystack.`
          : `Your payment attempt failed${updated.gateway_response ? `: ${updated.gateway_response}` : ''}. You can try again.`,
      link: '/student/payment',
    });
  }
  return updated;
}

/** Checks the `x-paystack-signature` header: an HMAC-SHA512 of the raw body with the secret key. */
export function isValidWebhookSignature(rawBody, signature) {
  if (!isPaystackConfigured() || typeof signature !== 'string') return false;
  const expected = createHmac('sha512', config.paystack.secretKey).update(rawBody).digest('hex');
  return signature.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

/** Handles a Paystack webhook event by re-verifying the referenced transaction. */
export async function handleWebhookEvent(event) {
  const reference = event?.data?.reference;
  if (typeof event?.event === 'string' && event.event.startsWith('charge.') && typeof reference === 'string') {
    await verifyPayment(reference);
  }
}
