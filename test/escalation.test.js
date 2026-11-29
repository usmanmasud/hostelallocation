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

beforeEach(() => {
  resetDatabase();
  settings.update({ escalationHours: 48 });
});

const NOW = new Date('2026-11-10T12:00:00Z');
const hoursAgo = (hours) => new Date(NOW.getTime() - hours * HOUR_MS).toISOString();

function fileComplaint(studentId, submittedHoursAgo, title = 'Leaking tap') {
  return complaints.create({
    studentId,
    category: 'plumbing',
    title,
    description: 'The tap in the bathroom keeps leaking.',
    submittedAt: hoursAgo(submittedHoursAgo),
  });
}

describe('complaint reminder and escalation (FR11, FR12)', () => {
  test('reminds the Hostel Administrator 24 hours before the 48-hour deadline, once', () => {
    const adminId = createStaff(ROLES.HOSTEL_ADMIN);
    const { studentId } = createStudent();
    const due = fileComplaint(studentId, 25);
    fileComplaint(studentId, 23);

    const first = runComplaintCheck({ now: NOW });
    const second = runComplaintCheck({ now: NOW });

    assert.deepEqual(first.reminderIds, [due]);
    assert.deepEqual(second.reminderIds, []);
    assert.equal(complaints.findById(due).reminder_sent, 1);
    assert.match(notifications.listForUser(adminId)[0].subject, /Reminder: complaint #\d+ escalates soon/);
  });

  test('escalates unattended complaints after 48 hours, even if they were opened', () => {
    const { studentId } = createStudent();
    const unseen = fileComplaint(studentId, 49);
    const openedOnly = fileComplaint(studentId, 48);
    openComplaint(openedOnly);
    const recent = fileComplaint(studentId, 47);

    const { escalatedIds } = runComplaintCheck({ now: NOW });

    assert.deepEqual(escalatedIds.sort(), [unseen, openedOnly].sort());
    const escalated = complaints.findById(openedOnly);
    assert.equal(escalated.status, 'escalated');
    assert.equal(escalated.escalation_level, 1);
    assert.ok(escalated.seen_at, 'it keeps its seen date');
    assert.equal(complaints.findById(recent).status, 'pending');
  });

  test('feedback or resolving attends to a complaint and stops escalation', () => {
    const { studentId } = createStudent();
    const withFeedback = fileComplaint(studentId, 60);
    const resolved = fileComplaint(studentId, 60);
    sendComplaintFeedback(withFeedback, { feedback: 'A plumber is coming tomorrow.', resolve: false });
    sendComplaintFeedback(resolved, { feedback: 'Fixed.', resolve: true });

    const { escalatedIds, reminderIds } = runComplaintCheck({ now: NOW });

    assert.deepEqual(escalatedIds, []);
    assert.deepEqual(reminderIds, []);
    assert.equal(complaints.findById(withFeedback).status, 'seen');
    assert.equal(complaints.findById(resolved).status, 'resolved');
  });

  test('notifies the Dean and the student on escalation', () => {
    const deanId = createStaff(ROLES.DEAN);
    const { studentId, userId } = createStudent();
    fileComplaint(studentId, 50, 'Broken window');

    runComplaintCheck({ now: NOW });

    assert.match(notifications.listForUser(deanId)[0].subject, /escalated to you/);
    assert.match(notifications.listForUser(userId)[0].subject, /escalated to the Dean/);
  });

  test('escalates each complaint only once and uses the configured time limit', () => {
    settings.update({ escalationHours: 72 });
    const { studentId } = createStudent();
    const id = fileComplaint(studentId, 60);

    assert.deepEqual(runComplaintCheck({ now: NOW }).escalatedIds, [], 'not due under a 72-hour limit');
    assert.deepEqual(runComplaintCheck({ now: new Date(NOW.getTime() + 13 * HOUR_MS) }).escalatedIds, [id]);
    assert.deepEqual(runComplaintCheck({ now: new Date(NOW.getTime() + 50 * HOUR_MS) }).escalatedIds, []);
  });
});

describe('after escalation (FR13)', () => {
  test('the Hostel Administrator can no longer send feedback', () => {
    const { studentId } = createStudent();
    const id = fileComplaint(studentId, 50);
    runComplaintCheck({ now: NOW });

    assert.throws(() => sendComplaintFeedback(id, { feedback: 'Too late', resolve: true }), /escalated to the Dean/);
  });

  test('the Dean confirms the complaint and updates its status; the student is told', () => {
    const deanId = createStaff(ROLES.DEAN);
    const { studentId, userId } = createStudent();
    const id = fileComplaint(studentId, 50);
    runComplaintCheck({ now: NOW });

    confirmEscalatedComplaint(id, deanId, { confirmation: 'Works department will fix it today.', status: 'resolved' });

    const complaint = complaints.findById(id);
    assert.equal(complaint.status, 'resolved');
    assert.equal(complaint.confirmed_by, deanId);
    assert.equal(complaint.confirmation, 'Works department will fix it today.');
    assert.ok(complaint.resolved_at);
    assert.equal(complaint.escalation_level, 1, 'the escalation history is kept');
    assert.match(notifications.listForUser(userId)[0].subject, /The Dean has confirmed your complaint/);
  });

  test('the Dean cannot confirm a complaint that was never escalated', () => {
    const deanId = createStaff(ROLES.DEAN);
    const { studentId } = createStudent();
    const id = fileComplaint(studentId, 1);
    assert.throws(() => confirmEscalatedComplaint(id, deanId, { confirmation: 'x', status: 'resolved' }), /not been escalated/);
  });
});

describe('seen status (FR9, FR10)', () => {
  test('opening marks a pending complaint seen, but not one that has been escalated', () => {
    const { studentId } = createStudent();
    const fresh = fileComplaint(studentId, 1);
    const old = fileComplaint(studentId, 50);
    runComplaintCheck({ now: NOW });

    openComplaint(fresh);
    openComplaint(old);

    assert.equal(complaints.findById(fresh).status, 'seen');
    assert.ok(complaints.findById(fresh).seen_at);
    assert.equal(complaints.findById(old).status, 'escalated');
    assert.equal(complaints.findById(old).seen_at, null);
  });
});
