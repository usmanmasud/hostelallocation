import { resetDatabase } from './setup.js';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import * as payments from '../src/repositories/payments.js';
import * as settings from '../src/repositories/settings.js';
import { runAllocation } from '../src/services/allocationService.js';
import {
  handleWebhookEvent,
  isValidWebhookSignature,
  paymentEligibility,
  startPayment,
  verifyPayment,
} from '../src/services/paymentService.js';
import { createRoom, createStudent } from './fixtures.js';

/** Replaces fetch with a fake Paystack API; `routes` maps "METHOD /path-prefix" to a handler. */
function fakePaystack(routes) {
  const calls = [];
  mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const { pathname } = new URL(url);
    const key = Object.keys(routes).find((route) => {
      const [method, prefix] = route.split(' ');
      return method === (init.method ?? 'GET') && pathname.startsWith(prefix);
    });
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const { status = 200, json } = routes[key]({ pathname, body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
  });
  return calls;
}

async function allocatedStudent() {
  await createRoom();
  const student = await createStudent();
  await runAllocation();
  return student;
}

beforeEach(async () => {
  await resetDatabase();
  await settings.update({ hostelFee: 45000 });
});
afterEach(() => mock.restoreAll());

describe('Paystack payments (FR6, FR7)', () => {
  test('are only available after a room has been allocated', async () => {
    const { studentId } = await createStudent();
    assert.equal((await paymentEligibility(studentId)).allowed, false);
    await assert.rejects(startPayment(studentId, { callbackUrl: 'http://x/cb' }), /once a room has been allocated/);
  });

  test('start a pending attempt and return the Paystack checkout URL', async () => {
    const { studentId } = await allocatedStudent();
    const calls = fakePaystack({
      'POST /transaction/initialize': () => ({ json: { status: true, data: { authorization_url: 'https://checkout.paystack.com/abc' } } }),
    });

    const url = await startPayment(studentId, { callbackUrl: 'http://localhost/student/payment/callback' });

    assert.equal(url, 'https://checkout.paystack.com/abc');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer sk_test_example');
    assert.equal(calls[0].body.amount, 4_500_000, 'amount is sent in kobo');
    assert.equal(calls[0].body.currency, 'NGN');
    assert.equal(calls[0].body.callback_url, 'http://localhost/student/payment/callback');
    const [attempt] = await payments.listByStudent(studentId);
    assert.equal(attempt.status, 'pending');
    assert.equal(attempt.paystack_reference, calls[0].body.reference);
  });

  test('a failed initialisation is recorded as a failed attempt', async () => {
    const { studentId } = await allocatedStudent();
    fakePaystack({ 'POST /transaction/initialize': () => ({ status: 401, json: { status: false, message: 'Invalid key' } }) });

    await assert.rejects(startPayment(studentId, { callbackUrl: 'http://x/cb' }), /Invalid key/);
    assert.equal((await payments.listByStudent(studentId))[0].status, 'failed');
  });

  test('verification saves a successful payment and stops further attempts', async () => {
    const { studentId } = await allocatedStudent();
    await payments.createAttempt({ studentId, amount: 45000, reference: 'REF-1' });
    fakePaystack({
      'GET /transaction/verify': () => ({
        json: { status: true, data: { status: 'success', amount: 4_500_000, currency: 'NGN', paid_at: '2026-11-10T10:00:00.000Z', gateway_response: 'Approved' } },
      }),
    });

    const payment = await verifyPayment('REF-1');

    assert.equal(payment.status, 'successful');
    assert.equal(payment.payment_date, '2026-11-10T10:00:00.000Z');
    assert.equal((await paymentEligibility(studentId)).allowed, false);
    await assert.rejects(startPayment(studentId, { callbackUrl: 'http://x/cb' }), /has been paid/);
  });

  test('maps abandoned and failed transactions to failed, and in-progress ones to pending', async () => {
    const { studentId } = await allocatedStudent();
    for (const [reference, paystackStatus, expected] of [['A', 'abandoned', 'failed'], ['F', 'failed', 'failed'], ['O', 'ongoing', 'pending']]) {
      await payments.createAttempt({ studentId, amount: 45000, reference });
      fakePaystack({ 'GET /transaction/verify': () => ({ json: { status: true, data: { status: paystackStatus, amount: 4_500_000, currency: 'NGN' } } }) });
      assert.equal((await verifyPayment(reference)).status, expected, paystackStatus);
      mock.restoreAll();
    }
    assert.equal((await paymentEligibility(studentId)).allowed, true, 'the student may try again');
  });

  test('rejects a "successful" payment for the wrong amount', async () => {
    const { studentId } = await allocatedStudent();
    await payments.createAttempt({ studentId, amount: 45000, reference: 'CHEAP' });
    fakePaystack({ 'GET /transaction/verify': () => ({ json: { status: true, data: { status: 'success', amount: 100, currency: 'NGN' } } }) });

    const payment = await verifyPayment('CHEAP');

    assert.equal(payment.status, 'failed');
    assert.match(payment.gateway_response, /did not match/);
  });

  test('accepts a payment whose Paystack charges were passed to the student', async () => {
    const { studentId } = await allocatedStudent();
    await payments.createAttempt({ studentId, amount: 45000, reference: 'WITH-FEES' });
    fakePaystack({
      'GET /transaction/verify': () => ({
        json: { status: true, data: { status: 'success', amount: 4_578_681, requested_amount: 4_500_000, fees: 78_681, currency: 'NGN' } },
      }),
    });
    assert.equal((await verifyPayment('WITH-FEES')).status, 'successful');
  });

  test('keeps an attempt pending when Paystack has no transaction for it yet', async () => {
    const { studentId } = await allocatedStudent();
    await payments.createAttempt({ studentId, amount: 45000, reference: 'NEW' });
    fakePaystack({ 'GET /transaction/verify': () => ({ status: 400, json: { status: false, message: 'Transaction reference not found' } }) });
    assert.equal((await verifyPayment('NEW')).status, 'pending');
  });
});

describe('Paystack webhook', () => {
  test('accepts only correctly signed payloads', () => {
    const body = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: 'X' } }));
    const signature = createHmac('sha512', 'sk_test_example').update(body).digest('hex');
    assert.equal(isValidWebhookSignature(body, signature), true);
    assert.equal(isValidWebhookSignature(body, 'forged'), false);
    assert.equal(isValidWebhookSignature(Buffer.from('{}'), signature), false);
  });

  test('a charge event re-verifies the payment with Paystack', async () => {
    const { studentId } = await allocatedStudent();
    await payments.createAttempt({ studentId, amount: 45000, reference: 'HOOK' });
    const calls = fakePaystack({ 'GET /transaction/verify': () => ({ json: { status: true, data: { status: 'success', amount: 4_500_000, currency: 'NGN' } } }) });

    await handleWebhookEvent({ event: 'charge.success', data: { reference: 'HOOK' } });

    assert.match(calls[0].url, /\/transaction\/verify\/HOOK$/);
    assert.equal((await payments.findByReference('HOOK')).status, 'successful');
  });
});
