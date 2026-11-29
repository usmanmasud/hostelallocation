import { resetDatabase } from './setup.js';
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import { ROLES } from '../src/lib/constants.js';
import { DomainError } from '../src/lib/errors.js';
import { HOUR_MS } from '../src/lib/time.js';
import * as allocations from '../src/repositories/allocations.js';
import * as notifications from '../src/repositories/notifications.js';
import * as rooms from '../src/repositories/rooms.js';
import * as settings from '../src/repositories/settings.js';
import * as students from '../src/repositories/students.js';
import * as users from '../src/repositories/users.js';
import { removeAccount } from '../src/services/accountService.js';
import { runAllocation, runDueAllocations, selectCandidateRooms } from '../src/services/allocationService.js';
import { applicationState, applyForAccommodation, openPlaces } from '../src/services/hostelService.js';
import { LIVELY, QUIET, createRoom, createStaff, createStudent } from './fixtures.js';

beforeEach(resetDatabase);

const roomOf = (studentId) => allocations.findActiveByStudent(studentId)?.room_id;
const hoursAgo = (now, hours) => new Date(now.getTime() - hours * HOUR_MS).toISOString();

describe('matching engine allocation', () => {
  test('pairs compatible applicants together and records their scores', () => {
    createRoom();
    createRoom();
    const quiet1 = createStudent({ answers: QUIET });
    const lively1 = createStudent({ answers: LIVELY });
    const quiet2 = createStudent({ answers: QUIET });
    const lively2 = createStudent({ answers: LIVELY });

    const result = runAllocation();

    assert.equal(result.placedCount, 4);
    assert.equal(roomOf(quiet1.studentId), roomOf(quiet2.studentId));
    assert.equal(roomOf(lively1.studentId), roomOf(lively2.studentId));
    assert.notEqual(roomOf(quiet1.studentId), roomOf(lively1.studentId));
    assert.equal(allocations.findActiveByStudent(quiet1.studentId).compatibility_score, 100);
  });

  test('groups applicants by level: students are only placed in rooms for their level', () => {
    const level100 = createRoom({ level: 100, capacity: 4 });
    const level200 = createRoom({ level: 200, capacity: 4 });
    const fresher = createStudent({ level: 100 });
    const senior = createStudent({ level: 200, answers: QUIET });

    runAllocation();

    assert.equal(roomOf(fresher.studentId), level100);
    assert.equal(roomOf(senior.studentId), level200);
  });

  test('never places students in a hostel of the other gender', () => {
    const maleRoom = createRoom({ hostelName: 'North Hall', gender: 'male', capacity: 4 });
    const femaleRoom = createRoom({ hostelName: 'South Hall', gender: 'female', capacity: 4 });
    const male = createStudent({ gender: 'male' });
    const female = createStudent({ gender: 'female' });

    runAllocation();

    assert.equal(roomOf(male.studentId), maleRoom);
    assert.equal(roomOf(female.studentId), femaleRoom);
  });

  test('skips students who have not applied or whose accounts are deactivated', () => {
    createRoom({ capacity: 4 });
    const notApplied = createStudent({ answers: null });
    const deactivated = createStudent();
    users.setActive(deactivated.userId, false);
    const ready = createStudent();

    assert.equal(runAllocation().placedCount, 1);
    assert.ok(roomOf(ready.studentId));
    assert.equal(roomOf(notApplied.studentId), undefined);
    assert.equal(roomOf(deactivated.studentId), undefined);
  });

  test('fills partly occupied rooms before opening empty ones', () => {
    const first = createRoom({ roomNumber: 'A1' });
    createRoom({ roomNumber: 'A2' });
    createStudent();
    runAllocation();

    const second = createStudent();
    runAllocation();

    assert.equal(roomOf(second.studentId), first);
    assert.equal(rooms.findById(first).current_occupancy, 2);
  });

  test('notifies allocated students and the Hostel Administrator (FR15)', () => {
    const adminId = createStaff(ROLES.HOSTEL_ADMIN);
    createRoom();
    const student = createStudent();

    runAllocation();

    assert.match(notifications.listForUser(student.userId)[0].subject, /allocated/);
    assert.match(notifications.listForUser(adminId)[0].subject, /New room allocation/);
  });

  test('candidate rooms include every partial room plus just enough empty rooms', () => {
    const list = [
      { id: 1, capacity: 4, current_occupancy: 3 },
      { id: 2, capacity: 2, current_occupancy: 1 },
      { id: 3, capacity: 2, current_occupancy: 0 },
      { id: 4, capacity: 4, current_occupancy: 0 },
      { id: 5, capacity: 2, current_occupancy: 0 },
    ];
    assert.deepEqual(selectCandidateRooms(list, 1).map((r) => r.id), [1, 2]);
    assert.deepEqual(selectCandidateRooms(list, 4).map((r) => r.id), [1, 2, 3]);
    assert.deepEqual(selectCandidateRooms(list, 7).map((r) => r.id), [1, 2, 3, 4]);
  });
});

describe('automatic allocation within 24 hours (FR3)', () => {
  const NOW = new Date('2026-11-10T12:00:00Z');

  test('waits for the allocation delay, then matches the whole level together', () => {
    settings.update({ allocationDelayHours: 6 });
    createRoom({ capacity: 4 });
    const early = createStudent({ appliedAt: hoursAgo(NOW, 5) });
    const later = createStudent({ appliedAt: hoursAgo(NOW, 1) });

    assert.equal(runDueAllocations({ now: NOW }).placedCount, 0, 'nobody has waited 6 hours yet');

    const result = runDueAllocations({ now: new Date(NOW.getTime() + 1.5 * HOUR_MS) });
    assert.equal(result.placedCount, 2, 'the later applicant is matched with the earlier one');
    assert.equal(roomOf(early.studentId), roomOf(later.studentId));
  });

  test('only matches the levels that are due', () => {
    settings.update({ allocationDelayHours: 6 });
    createRoom({ level: 100 });
    createRoom({ level: 300 });
    const due = createStudent({ level: 100, appliedAt: hoursAgo(NOW, 7) });
    const notDue = createStudent({ level: 300, appliedAt: hoursAgo(NOW, 2) });

    runDueAllocations({ now: NOW });

    assert.ok(roomOf(due.studentId));
    assert.equal(roomOf(notDue.studentId), undefined);
  });

  test('with no delay, every waiting application is matched at the next check', () => {
    settings.update({ allocationDelayHours: 0 });
    createRoom();
    const student = createStudent({ appliedAt: NOW.toISOString() });
    assert.equal(runDueAllocations({ now: NOW }).placedCount, 1);
    assert.ok(roomOf(student.studentId));
  });
});

describe('applications (FR2, FR4)', () => {
  test('are accepted only while a bed is open for the student\'s level', () => {
    createRoom({ level: 100, capacity: 2 });
    const first = students.findById(createStudent({ answers: null }).studentId);
    const second = students.findById(createStudent({ answers: null }).studentId);
    const third = students.findById(createStudent({ answers: null }).studentId);
    const otherLevel = students.findById(createStudent({ level: 200, answers: null }).studentId);

    applyForAccommodation(first, QUIET);
    applyForAccommodation(second, QUIET);

    assert.equal(openPlaces('male', 100), 0);
    assert.equal(applicationState(third).status, 'closed');
    assert.throws(() => applyForAccommodation(third, QUIET), /closed because all rooms for your level are occupied/);
    assert.equal(applicationState(otherLevel).status, 'closed', 'no rooms exist for 200 Level');
  });

  test('every accepted applicant is placed, however low their scores', () => {
    createRoom({ capacity: 2 });
    createRoom({ capacity: 2 });
    const ids = [QUIET, LIVELY, QUIET, { ...LIVELY, sleepSchedule: 'moderate' }].map((answers) => {
      const student = students.findById(createStudent({ answers: null }).studentId);
      applyForAccommodation(student, answers);
      return student.id;
    });

    runAllocation();

    assert.ok(ids.every((id) => roomOf(id)));
  });

  test('can be edited until a room is allocated, then are locked', () => {
    createRoom();
    const student = students.findById(createStudent({ answers: null }).studentId);
    applyForAccommodation(student, QUIET);
    applyForAccommodation(student, LIVELY);
    assert.equal(applicationState(student).status, 'waiting');

    runAllocation();

    assert.equal(applicationState(student).status, 'allocated');
    assert.throws(() => applyForAccommodation(student, QUIET), DomainError);
  });
});

describe('removing an account (FR16)', () => {
  test('frees the student\'s bed and updates the remaining roommate', () => {
    const adminId = createStaff(ROLES.SYSTEM_ADMIN);
    const roomId = createRoom();
    const leaving = createStudent();
    const staying = createStudent();
    runAllocation();

    removeAccount(adminId, leaving.userId);

    assert.equal(users.findById(leaving.userId), undefined);
    assert.equal(rooms.findById(roomId).current_occupancy, 1);
    assert.equal(allocations.findActiveByStudent(staying.studentId).compatibility_score, null);
  });

  test('refuses to remove the last System Administrator or your own account', () => {
    const only = createStaff(ROLES.SYSTEM_ADMIN);
    const other = createStaff(ROLES.HOSTEL_ADMIN);
    assert.throws(() => removeAccount(only, only), /your own account/);
    assert.throws(() => removeAccount(other, only), /At least one active System Administrator/);
  });
});
