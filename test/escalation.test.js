import { resetDatabase } from './setup.js';
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { ROLES } from '../src/lib/constants.js';
import { HOUR_MS } from '../src/lib/time.js';
import * as complaints from '../src/repositories/complaints.js';
import * as notifications from '../src/repositories/notifications.js';
import * as settings from '../src/repositories/settings.js';
import { runComplaintCheck } from '../src/services/escalationService.js';
import { confirmEscalatedComplaint, openComplaint, sendComplaintFeedback } from '../src/services/hostelService.js';
import { createStaff, createStudent } from './fixtures.js';

beforeEach(async () => {
  await resetDatabase();
  await settings.update({ escalationHours: 48 });
});

const NOW = new Date('2026-11-10T12:00:00Z');
const hoursAgo = (hours) => new Date(NOW.getTime() - hours * HOUR_MS).toISOString();

async function fileComplaint(studentId, submittedHoursAgo, title = 'Leaking tap') {
  return complaints.create({
    studentId,
    category: 'plumbing',
    title,
    description: 'The tap in the bathroom keeps leaking.',
    submittedAt: hoursAgo(submittedHoursAgo),
  });
}

describe('complaint reminder and escalation (FR11, FR12)', () => {
  test('reminds the Hostel Administrator 24 hours before the 48-hour deadline, once', async () => {
    const adminId = await createStaff(ROLES.HOSTEL_ADMIN);
    const { studentId } = await createStudent();
    const due = await fileComplaint(studentId, 25);
    await fileComplaint(studentId, 23);

    const first = await runComplaintCheck({ now: NOW });
    const second = await runComplaintCheck({ now: NOW });

    assert.deepEqual(first.reminderIds, [due]);
    assert.deepEqual(second.reminderIds, []);
    assert.equal((await complaints.findById(due)).reminder_sent, true);
    assert.match((await notifications.listForUser(adminId))[0].subject, /Reminder: complaint #\d+ escalates soon/);
  });

  test('escalates unattended complaints after 48 hours, even if they were opened', async () => {
    const { studentId } = await createStudent();
    const unseen = await fileComplaint(studentId, 49);
    const openedOnly = await fileComplaint(studentId, 48);
    await openComplaint(openedOnly);
    const recent = await fileComplaint(studentId, 47);

    const { escalatedIds } = await runComplaintCheck({ now: NOW });

    assert.deepEqual(escalatedIds.sort(), [unseen, openedOnly].sort());
    const escalated = await complaints.findById(openedOnly);
    assert.equal(escalated.status, 'escalated');
    assert.equal(escalated.escalation_level, 1);
    assert.ok(escalated.seen_at, 'it keeps its seen date');
    assert.equal((await complaints.findById(recent)).status, 'pending');
  });

  test('feedback or resolving attends to a complaint and stops escalation', async () => {
    const { studentId } = await createStudent();
    const withFeedback = await fileComplaint(studentId, 60);
    const resolved = await fileComplaint(studentId, 60);
    await sendComplaintFeedback(withFeedback, { feedback: 'A plumber is coming tomorrow.', resolve: false });
    await sendComplaintFeedback(resolved, { feedback: 'Fixed.', resolve: true });

    const { escalatedIds, reminderIds } = await runComplaintCheck({ now: NOW });

    assert.deepEqual(escalatedIds, []);
    assert.deepEqual(reminderIds, []);
    assert.equal((await complaints.findById(withFeedback)).status, 'seen');
    assert.equal((await complaints.findById(resolved)).status, 'resolved');
  });

  test('notifies the Dean and the student on escalation', async () => {
    const deanId = await createStaff(ROLES.DEAN);
    const { studentId, userId } = await createStudent();
    await fileComplaint(studentId, 50, 'Broken window');

    await runComplaintCheck({ now: NOW });

    assert.match((await notifications.listForUser(deanId))[0].subject, /escalated to you/);
    assert.match((await notifications.listForUser(userId))[0].subject, /escalated to the Dean/);
  });

  test('escalates each complaint only once and uses the configured time limit', async () => {
    await settings.update({ escalationHours: 72 });
    const { studentId } = await createStudent();
    const id = await fileComplaint(studentId, 60);

    assert.deepEqual((await runComplaintCheck({ now: NOW })).escalatedIds, [], 'not due under a 72-hour limit');
    assert.deepEqual((await runComplaintCheck({ now: new Date(NOW.getTime() + 13 * HOUR_MS) })).escalatedIds, [id]);
    assert.deepEqual((await runComplaintCheck({ now: new Date(NOW.getTime() + 50 * HOUR_MS) })).escalatedIds, []);
  });
});

describe('after escalation (FR13)', () => {
  test('the Hostel Administrator can no longer send feedback', async () => {
    const { studentId } = await createStudent();
    const id = await fileComplaint(studentId, 50);
    await runComplaintCheck({ now: NOW });

    await assert.rejects(() => sendComplaintFeedback(id, { feedback: 'Too late', resolve: true }), /escalated to the Dean/);
  });

  test('the Dean confirms the complaint and updates its status; the student is told', async () => {
    const deanId = await createStaff(ROLES.DEAN);
    const { studentId, userId } = await createStudent();
    const id = await fileComplaint(studentId, 50);
    await runComplaintCheck({ now: NOW });

    await confirmEscalatedComplaint(id, deanId, { confirmation: 'Works department will fix it today.', status: 'resolved' });

    const complaint = await complaints.findById(id);
    assert.equal(complaint.status, 'resolved');
    assert.equal(complaint.confirmed_by, deanId);
    assert.equal(complaint.confirmation, 'Works department will fix it today.');
    assert.ok(complaint.resolved_at);
    assert.equal(complaint.escalation_level, 1, 'the escalation history is kept');
    assert.match((await notifications.listForUser(userId))[0].subject, /The Dean has confirmed your complaint/);
  });

  test('the Dean cannot confirm a complaint that was never escalated', async () => {
    const deanId = await createStaff(ROLES.DEAN);
    const { studentId } = await createStudent();
    const id = await fileComplaint(studentId, 1);
    await assert.rejects(() => confirmEscalatedComplaint(id, deanId, { confirmation: 'x', status: 'resolved' }), /not been escalated/);
  });
});

describe('seen status (FR9, FR10)', () => {
  test('opening marks a pending complaint seen, but not one that has been escalated', async () => {
    const { studentId } = await createStudent();
    const fresh = await fileComplaint(studentId, 1);
    const old = await fileComplaint(studentId, 50);
    await runComplaintCheck({ now: NOW });

    await openComplaint(fresh);
    await openComplaint(old);

    assert.equal((await complaints.findById(fresh)).status, 'seen');
    assert.ok((await complaints.findById(fresh)).seen_at);
    assert.equal((await complaints.findById(old)).status, 'escalated');
    assert.equal((await complaints.findById(old)).seen_at, null);
  });
});
