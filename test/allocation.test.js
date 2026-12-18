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

const roomOf = async (studentId) => (await allocations.findActiveByStudent(studentId))?.room_id;
const hoursAgo = (now, hours) => new Date(now.getTime() - hours * HOUR_MS).toISOString();

describe('matching engine allocation', () => {
  test('pairs compatible applicants together and records their scores', async () => {
    await createRoom();
    await createRoom();
    const quiet1 = await createStudent({ answers: QUIET });
    const lively1 = await createStudent({ answers: LIVELY });
    const quiet2 = await createStudent({ answers: QUIET });
    const lively2 = await createStudent({ answers: LIVELY });

    const result = await runAllocation();

    assert.equal(result.placedCount, 4);
    assert.equal(await roomOf(quiet1.studentId), await roomOf(quiet2.studentId));
    assert.equal(await roomOf(lively1.studentId), await roomOf(lively2.studentId));
    assert.notEqual(await roomOf(quiet1.studentId), await roomOf(lively1.studentId));
    assert.equal((await allocations.findActiveByStudent(quiet1.studentId)).compatibility_score, 100);
  });

  test('groups applicants by level: students are only placed in rooms for their level', async () => {
    const level100 = await createRoom({ level: 100, capacity: 4 });
    const level200 = await createRoom({ level: 200, capacity: 4 });
    const fresher = await createStudent({ level: 100 });
    const senior = await createStudent({ level: 200, answers: QUIET });

    await runAllocation();

    assert.equal(await roomOf(fresher.studentId), level100);
    assert.equal(await roomOf(senior.studentId), level200);
  });

  test('never places students in a hostel of the other gender', async () => {
    const maleRoom = await createRoom({ hostelName: 'North Hall', gender: 'male', capacity: 4 });
    const femaleRoom = await createRoom({ hostelName: 'South Hall', gender: 'female', capacity: 4 });
    const male = await createStudent({ gender: 'male' });
    const female = await createStudent({ gender: 'female' });

    await runAllocation();

    assert.equal(await roomOf(male.studentId), maleRoom);
    assert.equal(await roomOf(female.studentId), femaleRoom);
  });

  test('skips students who have not applied or whose accounts are deactivated', async () => {
    await createRoom({ capacity: 4 });
    const notApplied = await createStudent({ answers: null });
    const deactivated = await createStudent();
    await users.setActive(deactivated.userId, false);
    const ready = await createStudent();

    assert.equal((await runAllocation()).placedCount, 1);
    assert.ok(await roomOf(ready.studentId));
    assert.equal(await roomOf(notApplied.studentId), undefined);
    assert.equal(await roomOf(deactivated.studentId), undefined);
  });

  test('fills partly occupied rooms before opening empty ones', async () => {
    const first = await createRoom({ roomNumber: 'A1' });
    await createRoom({ roomNumber: 'A2' });
    await createStudent();
    await runAllocation();

    const second = await createStudent();
    await runAllocation();

    assert.equal(await roomOf(second.studentId), first);
    assert.equal((await rooms.findById(first)).current_occupancy, 2);
  });

  test('notifies allocated students and the Hostel Administrator (FR15)', async () => {
    const adminId = await createStaff(ROLES.HOSTEL_ADMIN);
    await createRoom();
    const student = await createStudent();

    await runAllocation();

    assert.match((await notifications.listForUser(student.userId))[0].subject, /allocated/);
    assert.match((await notifications.listForUser(adminId))[0].subject, /New room allocation/);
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

  test('waits for the allocation delay, then matches the whole level together', async () => {
    await settings.update({ allocationDelayHours: 6 });
    await createRoom({ capacity: 4 });
    const early = await createStudent({ appliedAt: hoursAgo(NOW, 5) });
    const later = await createStudent({ appliedAt: hoursAgo(NOW, 1) });

    assert.equal((await runDueAllocations({ now: NOW })).placedCount, 0, 'nobody has waited 6 hours yet');

    const result = await runDueAllocations({ now: new Date(NOW.getTime() + 1.5 * HOUR_MS) });
    assert.equal(result.placedCount, 2, 'the later applicant is matched with the earlier one');
    assert.equal(await roomOf(early.studentId), await roomOf(later.studentId));
  });

  test('only matches the levels that are due', async () => {
    await settings.update({ allocationDelayHours: 6 });
    await createRoom({ level: 100 });
    await createRoom({ level: 300 });
    const due = await createStudent({ level: 100, appliedAt: hoursAgo(NOW, 7) });
    const notDue = await createStudent({ level: 300, appliedAt: hoursAgo(NOW, 2) });

    await runDueAllocations({ now: NOW });

    assert.ok(await roomOf(due.studentId));
    assert.equal(await roomOf(notDue.studentId), undefined);
  });

  test('with no delay, every waiting application is matched at the next check', async () => {
    await settings.update({ allocationDelayHours: 0 });
    await createRoom();
    const student = await createStudent({ appliedAt: NOW.toISOString() });
    assert.equal((await runDueAllocations({ now: NOW })).placedCount, 1);
    assert.ok(await roomOf(student.studentId));
  });
});

describe('applications (FR2, FR4)', () => {
  test('are accepted only while a bed is open for the student\'s level', async () => {
    await createRoom({ level: 100, capacity: 2 });
    const first = await students.findById((await createStudent({ answers: null })).studentId);
    const second = await students.findById((await createStudent({ answers: null })).studentId);
    const third = await students.findById((await createStudent({ answers: null })).studentId);
    const otherLevel = await students.findById((await createStudent({ level: 200, answers: null })).studentId);

    await applyForAccommodation(first, QUIET);
    await applyForAccommodation(second, QUIET);

    assert.equal(await openPlaces('male', 100), 0);
    assert.equal((await applicationState(third)).status, 'closed');
    await assert.rejects(() => applyForAccommodation(third, QUIET), /closed because all rooms for your level are occupied/);
    assert.equal((await applicationState(otherLevel)).status, 'closed', 'no rooms exist for 200 Level');
  });

  test('every accepted applicant is placed, however low their scores', async () => {
    await createRoom({ capacity: 2 });
    await createRoom({ capacity: 2 });
    const ids = [];
    for (const answers of [QUIET, LIVELY, QUIET, { ...LIVELY, sleepSchedule: 'moderate' }]) {
      const student = await students.findById((await createStudent({ answers: null })).studentId);
      await applyForAccommodation(student, answers);
      ids.push(student.id);
    }

    await runAllocation();

    for (const id of ids) assert.ok(await roomOf(id));
  });

  test('can be edited until a room is allocated, then are locked', async () => {
    await createRoom();
    const student = await students.findById((await createStudent({ answers: null })).studentId);
    await applyForAccommodation(student, QUIET);
    await applyForAccommodation(student, LIVELY);
    assert.equal((await applicationState(student)).status, 'waiting');

    await runAllocation();

    assert.equal((await applicationState(student)).status, 'allocated');
    await assert.rejects(() => applyForAccommodation(student, QUIET), DomainError);
  });
});

describe('removing an account (FR16)', () => {
  test('frees the student\'s bed and updates the remaining roommate', async () => {
    const adminId = await createStaff(ROLES.SYSTEM_ADMIN);
    const roomId = await createRoom();
    const leaving = await createStudent();
    const staying = await createStudent();
    await runAllocation();

    await removeAccount(adminId, leaving.userId);

    assert.equal(await users.findById(leaving.userId), undefined);
    assert.equal((await rooms.findById(roomId)).current_occupancy, 1);
    assert.equal((await allocations.findActiveByStudent(staying.studentId)).compatibility_score, null);
  });

  test('refuses to remove the last System Administrator or your own account', async () => {
    const only = await createStaff(ROLES.SYSTEM_ADMIN);
    const other = await createStaff(ROLES.HOSTEL_ADMIN);
    await assert.rejects(() => removeAccount(only, only), /your own account/);
    await assert.rejects(() => removeAccount(other, only), /At least one active System Administrator/);
  });
});
