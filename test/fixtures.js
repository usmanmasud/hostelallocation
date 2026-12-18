import { ROLES } from '../src/lib/constants.js';
import * as preferences from '../src/repositories/preferences.js';
import * as rooms from '../src/repositories/rooms.js';
import * as students from '../src/repositories/students.js';
import * as users from '../src/repositories/users.js';

let sequence = 0;

export const QUIET = { sleepSchedule: 'early', socialHabits: 'privacy', noiseTolerance: 'quiet', studyHabits: 'in_room' };
export const LIVELY = { sleepSchedule: 'late', socialHabits: 'company', noiseTolerance: 'lively', studyHabits: 'outside' };

/**
 * Creates a student. With `answers` (the default) they have applied, `appliedAt` the
 * application date; pass `answers: null` for a student who has not applied.
 */
export async function createStudent({ gender = 'male', level = 100, course = 'Computer Science', answers = QUIET, appliedAt, name } = {}) {
  sequence += 1;
  const userId = await users.create({
    name: name ?? `Student ${sequence}`,
    email: `student${sequence}@test.local`,
    passwordHash: 'unused',
    role: ROLES.STUDENT,
  });
  const studentId = await students.create({ userId, matricNumber: `T/${sequence}`, gender, course, level });
  if (answers) await preferences.upsert(studentId, answers, appliedAt);
  return { studentId, userId };
}

export async function createRoom({ hostelName = 'Test Hall', gender = 'male', level = 100, capacity = 2, roomNumber } = {}) {
  sequence += 1;
  return rooms.create({ hostelName, roomNumber: roomNumber ?? `R${sequence}`, gender, level, capacity });
}

export async function createStaff(role = ROLES.HOSTEL_ADMIN) {
  sequence += 1;
  return users.create({ name: `Staff ${sequence}`, email: `staff${sequence}@test.local`, passwordHash: 'unused', role });
}
