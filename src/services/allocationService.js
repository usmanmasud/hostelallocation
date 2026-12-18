import { randomUUID } from 'node:crypto';
import { transaction } from '../db/connection.js';
import { ROLES } from '../lib/constants.js';
import { HOUR_MS, nowIso } from '../lib/time.js';
import * as allocations from '../repositories/allocations.js';
import * as rooms from '../repositories/rooms.js';
import * as settings from '../repositories/settings.js';
import * as students from '../repositories/students.js';
import { compareProfiles, compatibilityScore, personalScore, profileFromRow } from './matching/compatibility.js';
import { optimizeAssignment } from './matching/optimizer.js';
import { notifyRole, notifyUser } from './notificationService.js';

/**
 * Chooses the rooms a matching run may fill: every partly filled room (so existing
 * occupants get roommates before new rooms are opened), then empty rooms in order until
 * there is a bed for every applicant. `roomsWithSpace` must list partial rooms first.
 */
export function selectCandidateRooms(roomsWithSpace, studentCount) {
  const selected = roomsWithSpace.filter((room) => room.current_occupancy > 0);
  let beds = selected.reduce((sum, room) => sum + room.capacity - room.current_occupancy, 0);
  for (const room of roomsWithSpace) {
    if (beds >= studentCount) break;
    if (room.current_occupancy === 0) {
      selected.push(room);
      beds += room.capacity;
    }
  }
  return selected;
}

/** Recomputes every occupant's personal compatibility score after a room's membership changes. */
async function refreshRoomScores(roomId) {
  const occupants = await allocations.listOccupants(roomId);
  const profiles = occupants.map(profileFromRow);
  for (const [index, occupant] of occupants.entries()) {
    const roommates = profiles.filter((_, other) => other !== index);
    await allocations.setScore(occupant.allocation_id, personalScore(profiles[index], roommates));
  }
}

/** Matches every waiting applicant of one gender and level into the rooms for that level. */
async function allocateGroup({ gender, level }, batchId) {
  const waiting = await students.listAwaitingAllocation(gender, level);
  if (waiting.length === 0) return null;

  const candidateRooms = selectCandidateRooms(await rooms.listWithSpace(gender, level), waiting.length);
  const beds = candidateRooms.reduce((sum, room) => sum + room.capacity - room.current_occupancy, 0);
  // Applications close when beds run out, so this only bites if rooms were reduced after
  // students applied; the earliest applicants are then placed first.
  const toPlace = waiting.slice(0, beds);
  const unplaced = waiting.slice(beds);

  const people = toPlace.map(profileFromRow);
  const roomInputs = [];
  for (const room of candidateRooms) {
    const occupants = (await allocations.listOccupants(room.id)).map((row) => people.push(profileFromRow(row)) - 1);
    roomInputs.push({ freeSlots: room.capacity - room.current_occupancy, occupants });
  }

  const result = optimizeAssignment({
    studentCount: toPlace.length,
    rooms: roomInputs,
    score: (i, j) => compatibilityScore(people[i], people[j]),
  });

  const touchedRooms = new Set();
  const placed = [];
  for (const [index, student] of toPlace.entries()) {
    const room = candidateRooms[result.assignment[index]];
    await allocations.create({ studentId: student.id, roomId: room.id, batchId });
    await rooms.adjustOccupancy(room.id, 1);
    touchedRooms.add(room.id);
    placed.push({ studentId: student.id, name: student.name, room });
  }
  for (const roomId of touchedRooms) await refreshRoomScores(roomId);

  return { gender, level, method: result.method, placed, unplaced, roomsUsed: touchedRooms.size };
}

/**
 * Runs the matching engine for the given gender/level groups (by default every group with
 * waiting applicants), saves the allocations and sends notifications.
 */
export async function runAllocation({ groups } = {}) {
  const batchId = randomUUID();
  const results = await transaction(async () => {
    const targets = groups ?? (await students.waitingGroups());
    const done = [];
    for (const group of targets) {
      const result = await allocateGroup(group, batchId);
      if (result) done.push(result);
    }
    await notifyAboutRun(done);
    return done;
  });
  return {
    batchId,
    groups: results,
    placedCount: results.reduce((sum, group) => sum + group.placed.length, 0),
    unplacedCount: results.reduce((sum, group) => sum + group.unplaced.length, 0),
  };
}

/**
 * The automatic allocation job (FR3). A level is matched once its earliest waiting
 * application is `allocationDelayHours` old, so applicants who apply close together are
 * compared together, and every application is allocated within 24 hours.
 */
export async function runDueAllocations({ now = new Date() } = {}) {
  const delayHours = await settings.get('allocationDelayHours');
  const cutoff = nowIso(new Date(now.getTime() - delayHours * HOUR_MS));
  const groups = (await students.waitingGroups(cutoff)).map(({ gender, level }) => ({ gender, level }));
  if (groups.length === 0) return { batchId: null, groups: [], placedCount: 0, unplacedCount: 0 };
  return runAllocation({ groups });
}

async function notifyAboutRun(groups) {
  for (const group of groups) {
    for (const { studentId, room } of group.placed) {
      const student = await students.findById(studentId);
      await notifyUser(student.user_id, {
        subject: 'Your hostel room has been allocated',
        body: `You have been allocated ${room.hostel_name}, Room ${room.room_number}. View your roommate and compatibility score, then pay your hostel fee.`,
        link: '/student/allocation',
      });
    }
  }
  const placedCount = groups.reduce((sum, group) => sum + group.placed.length, 0);
  const unplacedCount = groups.reduce((sum, group) => sum + group.unplaced.length, 0);
  if (placedCount > 0 || unplacedCount > 0) {
    const levels = [...new Set(groups.map((group) => `${group.level} Level`))].join(', ');
    const shortage = unplacedCount > 0 ? ` ${unplacedCount} applicant(s) could not be placed because no beds are free.` : '';
    await notifyRole(ROLES.HOSTEL_ADMIN, {
      subject: placedCount === 1 ? 'New room allocation made' : `${placedCount} new room allocations made`,
      body: `The matching engine allocated ${placedCount} student(s) (${levels}).${shortage}`,
      link: '/admin/allocations',
    });
  }
}

/** Frees a student's bed, for example before their account is removed. */
export async function releaseAllocation(studentId) {
  const allocation = await allocations.findActiveByStudent(studentId);
  if (!allocation) return;
  await allocations.markVacated(allocation.id);
  await rooms.adjustOccupancy(allocation.room_id, -1);
  await refreshRoomScores(allocation.room_id);
}

/** The student's allocation with each roommate and a per-criterion comparison against them. */
export async function allocationDetails(studentId) {
  const allocation = await allocations.findActiveByStudent(studentId);
  if (!allocation) return null;
  const occupants = await allocations.listOccupants(allocation.room_id);
  const selfProfile = profileFromRow(occupants.find((occupant) => occupant.id === studentId));
  const roommates = occupants
    .filter((occupant) => occupant.id !== studentId)
    .map((occupant) => ({ ...occupant, comparison: compareProfiles(selfProfile, profileFromRow(occupant)) }));
  return { allocation, roommates };
}
