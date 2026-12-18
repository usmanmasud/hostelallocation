import { resetDatabase } from './setup.js';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, describe, mock, test } from 'node:test';
import { createApp } from '../src/app.js';
import { ROLES } from '../src/lib/constants.js';
import { HOUR_MS } from '../src/lib/time.js';
import { hashPassword } from '../src/lib/password.js';
import * as complaints from '../src/repositories/complaints.js';
import * as payments from '../src/repositories/payments.js';
import * as settings from '../src/repositories/settings.js';
import * as students from '../src/repositories/students.js';
import * as users from '../src/repositories/users.js';
import { runComplaintCheck } from '../src/services/escalationService.js';

let server;
let baseUrl;
const realFetch = globalThis.fetch;

/** A minimal browser: keeps cookies, reads CSRF tokens from pages and never follows redirects. */
class Browser {
  cookies = new Map();
  csrf = '';

  async request(method, path, form) {
    const headers = { Accept: 'text/html', Cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') };
    let body;
    if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams({ _csrf: this.csrf, ...form }).toString();
    }
    const response = await realFetch(baseUrl + path, { method, headers, body, redirect: 'manual' });
    for (const cookie of response.headers.getSetCookie()) {
      const [name, value] = cookie.split(';')[0].split('=');
      this.cookies.set(name, value);
    }
    const text = await response.text();
    const token = text.match(/name="_csrf" value="([^"]+)"/);
    if (token) this.csrf = token[1];
    return { status: response.status, location: response.headers.get('location'), text };
  }

  get(path) {
    return this.request('GET', path);
  }

  post(path, form = {}) {
    return this.request('POST', path, form);
  }

  async login(email, password) {
    await this.get('/login');
    return this.post('/login', { email, password });
  }
}

/** Sends Paystack API calls to a fake that approves every payment for the hostel fee. */
function fakePaystack() {
  mock.method(globalThis, 'fetch', async (url, init = {}) => {
    if (!String(url).startsWith('https://api.paystack.co')) return realFetch(url, init);
    const { pathname } = new URL(url);
    const data = pathname.startsWith('/transaction/initialize')
      ? { authorization_url: 'https://checkout.paystack.com/test-session' }
      : { status: 'success', amount: 4_500_000, currency: 'NGN', paid_at: new Date().toISOString(), gateway_response: 'Approved' };
    return new Response(JSON.stringify({ status: true, data }), { headers: { 'Content-Type': 'application/json' } });
  });
}

before(async () => {
  await resetDatabase();
  await settings.update({ allocationDelayHours: 0, hostelFee: 45000 });
  const passwordHash = await hashPassword('Staff@1234');
  await users.create({ name: 'Sys Admin', email: 'sys@test.local', passwordHash, role: ROLES.SYSTEM_ADMIN });
  await users.create({ name: 'Hostel Admin', email: 'hostel@test.local', passwordHash, role: ROLES.HOSTEL_ADMIN });
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  mock.restoreAll();
  server?.close();
});

const PREFERENCES = { sleepSchedule: 'early', socialHabits: 'privacy', noiseTolerance: 'quiet', studyHabits: 'in_room' };

async function registerStudent(browser, overrides = {}) {
  await browser.get('/register');
  return browser.post('/register', {
    name: 'Amina Bello',
    email: 'amina@test.local',
    matricNumber: 'csc/2026/001',
    gender: 'female',
    course: 'Computer Science',
    level: '100',
    phone: '08012345678',
    password: 'Student123',
    confirmPassword: 'Student123',
    ...overrides,
  });
}

describe('end-to-end workflow', () => {
  const student = new Browser();
  const hostelAdmin = new Browser();
  const dean = new Browser();
  const system = new Browser();

  test('anonymous visitors are sent to the sign-in page', async () => {
    const response = await new Browser().get('/student');
    assert.equal(response.status, 302);
    assert.equal(response.location, '/login');
  });

  test('registration validates input and creates the account (FR1)', async () => {
    const invalid = await registerStudent(student, { email: 'not-an-email', confirmPassword: 'different1' });
    assert.equal(invalid.status, 422);
    assert.match(invalid.text, /not a valid email address/);

    assert.equal((await registerStudent(student)).location, '/login');
    assert.equal((await registerStudent(new Browser())).status, 409);
  });

  test('form submissions without a valid CSRF token are rejected', async () => {
    const browser = new Browser();
    await browser.get('/login');
    browser.csrf = 'forged';
    assert.equal((await browser.post('/login', { email: 'amina@test.local', password: 'Student123' })).status, 403);
  });

  test('repeated failed sign-ins are throttled', async () => {
    const browser = new Browser();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.equal((await browser.login('nobody@test.local', 'wrong-password')).status, 401);
    }
    assert.match((await browser.login('nobody@test.local', 'wrong-password')).text, /Too many failed attempts/);
  });

  test('applications are closed while no room exists for the student\'s level', async () => {
    assert.equal((await student.login('amina@test.local', 'Student123')).location, '/student');
    assert.match((await student.get('/student/apply')).text, /Applications for 100 Level are closed/);
    assert.equal((await student.post('/student/apply', PREFERENCES)).status, 302);
    assert.match((await student.get('/student')).text, /are closed because all rooms/);
  });

  test('the Hostel Administrator manages room details with levels (FR19)', async () => {
    assert.equal((await hostelAdmin.login('hostel@test.local', 'Staff@1234')).location, '/admin');
    await hostelAdmin.get('/admin/rooms');
    const room = await hostelAdmin.post('/admin/rooms', { hostelName: 'Excellence Hall', roomNumber: 'E1', gender: 'female', level: '100', capacity: '2' });
    assert.equal(room.status, 302);
    assert.match((await hostelAdmin.get('/admin/rooms')).text, /Room E1/);
    assert.doesNotMatch((await hostelAdmin.get('/admin/allocations')).text, /Run matching/, 'admins do not allocate by hand');
  });

  test('the student applies while rooms are available (FR2)', async () => {
    await student.get('/student/apply');
    assert.equal((await student.post('/student/apply', { sleepSchedule: 'early' })).status, 422);
    assert.equal((await student.post('/student/apply', PREFERENCES)).location, '/student');
    assert.match((await student.get('/student')).text, /allocated a room and roommate automatically within 24 hours/);
  });

  test('each role sees only its own section (FR18)', async () => {
    for (const path of ['/admin', '/dean', '/system']) assert.equal((await student.get(path)).status, 403, path);
    assert.equal((await hostelAdmin.get('/dean')).status, 403);
    assert.equal((await hostelAdmin.get('/system')).status, 403);
  });

  test('the System Administrator creates a Dean account (FR16)', async () => {
    assert.equal((await system.login('sys@test.local', 'Staff@1234')).location, '/system');
    await system.get('/system/users/new');
    const created = await system.post('/system/users', {
      name: 'Prof. Dean', email: 'dean@test.local', role: 'dean', password: 'Deanpass1', confirmPassword: 'Deanpass1',
    });
    assert.equal(created.location, '/system/users');
    assert.equal((await dean.login('dean@test.local', 'Deanpass1')).location, '/dean');
  });

  test('the automatic allocation places the applicant and notifies the Hostel Administrator (FR3, FR5, FR15)', async () => {
    await system.get('/system');
    assert.equal((await system.post('/system/jobs/run')).location, '/system');

    assert.match((await student.get('/student/allocation')).text, /Excellence Hall — Room E1/);
    assert.match((await student.get('/student/apply')).text, /can no longer be changed/);
    assert.match((await hostelAdmin.get('/notifications')).text, /New room allocation made/);
    const stats = JSON.parse((await hostelAdmin.get('/admin/occupancy.json')).text);
    assert.equal(stats.occupiedBeds, 1);
  });

  test('the student pays through Paystack and sees the result (FR6, FR7)', async () => {
    fakePaystack();
    await student.get('/student/payment');
    const started = await student.post('/student/payment');
    assert.equal(started.status, 303);
    assert.equal(started.location, 'https://checkout.paystack.com/test-session');

    const profile = await students.findByUserId((await users.list({ search: 'amina@test.local' }))[0].id);
    const [attempt] = await payments.listByStudent(profile.id);
    assert.equal(attempt.status, 'pending');

    const callback = await student.get(`/student/payment/callback?reference=${encodeURIComponent(attempt.paystack_reference)}`);
    assert.equal(callback.location, '/student/payment');
    const page = await student.get('/student/payment');
    assert.match(page.text, /Payment successful/);
    assert.doesNotMatch(page.text, /Pay with Paystack/);
    mock.restoreAll();
  });

  test('another student cannot use someone else\'s payment reference', async () => {
    const other = new Browser();
    await registerStudent(other, { email: 'other@test.local', matricNumber: 'CSC/2026/002' });
    await other.login('other@test.local', 'Student123');
    const [attempt] = await payments.listByStudent((await students.findByUserId((await users.list({ search: 'amina@test.local' }))[0].id)).id);
    assert.equal((await other.get(`/student/payment/callback?reference=${attempt.paystack_reference}`)).status, 404);
    assert.equal((await other.get('/student/complaints/1')).status, 404);
  });

  test('complaints: opening marks them seen and feedback reaches the student (FR8–FR10)', async () => {
    await student.get('/student/complaints/new');
    const submitted = await student.post('/student/complaints', {
      category: 'plumbing',
      title: 'Leaking bathroom tap',
      description: 'The bathroom tap has been leaking for two days.',
    });
    const complaintPath = submitted.location;
    const id = complaintPath.split('/').pop();
    assert.match((await student.get(complaintPath)).text, /Not yet seen/);

    assert.match((await hostelAdmin.get(`/admin/complaints/${id}`)).text, /marked it as seen, but it still needs feedback/);
    assert.match((await student.get(complaintPath)).text, /Seen by the Hostel Administrator/);

    assert.equal((await hostelAdmin.post(`/admin/complaints/${id}`, { feedback: '' })).status, 422);
    await hostelAdmin.get(`/admin/complaints/${id}`);
    await hostelAdmin.post(`/admin/complaints/${id}`, { feedback: 'Washer replaced.', resolve: '1' });

    const view = await student.get(complaintPath);
    assert.match(view.text, /Washer replaced\./);
    assert.match(view.text, /Resolved/);
  });

  test('an unattended complaint escalates to the Dean, who confirms it (FR12, FR13)', async () => {
    const profile = await students.findByUserId((await users.list({ search: 'amina@test.local' }))[0].id);
    const id = await complaints.create({
      studentId: profile.id,
      category: 'security',
      title: 'Broken gate lock',
      description: 'The side gate lock has been broken for days.',
      submittedAt: new Date(Date.now() - 49 * HOUR_MS).toISOString(),
    });
    await runComplaintCheck();

    assert.match((await dean.get('/dean')).text, /Broken gate lock/);
    assert.match((await hostelAdmin.get(`/admin/complaints/${id}`)).text, /now handled in the Dean's section/);

    await dean.get(`/dean/complaints/${id}`);
    const confirmed = await dean.post(`/dean/complaints/${id}`, { confirmation: 'Works will replace the lock today.', status: 'resolved' });
    assert.equal(confirmed.location, `/dean/complaints/${id}`);
    assert.match((await student.get(`/student/complaints/${id}`)).text, /Confirmed by the Dean/);
    assert.match((await student.get(`/student/complaints/${id}`)).text, /Works will replace the lock today\./);
  });

  test('the System Administrator updates settings and removes an account (FR16, FR17)', async () => {
    await system.get('/system/settings');
    assert.equal((await system.post('/system/settings', { escalationHours: '0' })).status, 422);
    const saved = await system.post('/system/settings', {
      escalationHours: '72', allocationDelayHours: '4', hostelFee: '50000', academicSession: '2026/2027', courses: 'Computer Science\nLaw',
    });
    assert.equal(saved.status, 302);
    assert.equal(await settings.get('escalationHours'), 72);

    const other = (await users.list({ search: 'other@test.local' }))[0];
    await system.get(`/system/users/${other.id}`);
    assert.equal((await system.post(`/system/users/${other.id}/delete`)).location, '/system/users');
    assert.equal(await users.findById(other.id), undefined);
  });

  test('the Paystack webhook requires a valid signature', async () => {
    const body = JSON.stringify({ event: 'charge.success', data: { reference: 'unknown-ref' } });
    const post = (signature) =>
      realFetch(`${baseUrl}/paystack/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-paystack-signature': signature }, body });
    assert.equal((await post('forged')).status, 401);
    const signature = createHmac('sha512', 'sk_test_example').update(body).digest('hex');
    assert.equal((await post(signature)).status, 200);
  });

  test('unknown pages return 404', async () => {
    assert.equal((await system.get('/does-not-exist')).status, 404);
  });
});
