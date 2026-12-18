import { transaction } from '../db/connection.js';
import { COMPLAINT_STATUSES, labelFor } from '../lib/constants.js';
import { DomainError } from '../lib/errors.js';
import * as allocations from '../repositories/allocations.js';
import * as complaints from '../repositories/complaints.js';
import * as preferences from '../repositories/preferences.js';
import * as rooms from '../repositories/rooms.js';
import * as students from '../repositories/students.js';
import { notifyUser } from './notificationService.js';

// ---------------------------------------------------------------- applications

/**
 * Beds still open to new applicants of a gender and level: free beds minus the applicants
 * already waiting for them. Applications close when this reaches zero (FR4), which is what
 * guarantees that every accepted applicant can be placed.
 */
export async function openPlaces(gender, level) {
  const [beds, waiting] = await Promise.all([rooms.freeBeds(gender, level), students.countAwaitingAllocation({ gender, level })]);
  return Math.max(0, beds - waiting);
}

/** What the student can do with the application form right now. */
export async function applicationState(student) {
  const application = await preferences.findByStudentId(student.id);
  if (await allocations.findActiveByStudent(student.id)) return { status: 'allocated', application };
  if (application) return { status: 'waiting', application };
  const places = await openPlaces(student.gender, student.level);
  return { status: places > 0 ? 'open' : 'closed', application: null, places };
}

/**
 * Saves a student's hostel application and preferences (FR2). New applications are only
 * accepted while a place is open for the student's level; an applicant may edit their
 * answers until a room is allocated.
 */
export async function applyForAccommodation(student, answers) {
  await transaction(async () => {
    const state = await applicationState(student);
    if (state.status === 'allocated') {
      throw new DomainError('Your application is closed because you have already been allocated a room.');
    }
    if (state.status === 'closed') {
      throw new DomainError(`Applications for ${student.level} Level are closed because all rooms for your level are occupied.`);
    }
    await preferences.upsert(student.id, answers);
  });
}

// ---------------------------------------------------------------- complaints

export async function submitComplaint(student, { category, title, description }) {
  const allocation = await allocations.findActiveByStudent(student.id);
  if (!allocation) throw new DomainError('You can submit hostel complaints once you have been allocated a room.');
  return complaints.create({ studentId: student.id, roomId: allocation.room_id, category, title, description });
}

/** The Hostel Administrator opening a complaint marks it as seen (FR10). */
export async function openComplaint(complaintId) {
  await complaints.markSeen(complaintId);
  return complaints.findById(complaintId);
}

/** The Hostel Administrator's feedback, which attends to the complaint and stops escalation (FR10). */
export async function sendComplaintFeedback(complaintId, { feedback, resolve }) {
  await transaction(async () => {
    const complaint = await complaints.findById(complaintId);
    if (!complaint) throw new DomainError('That complaint no longer exists.');
    if (!(await complaints.sendFeedback(complaintId, { feedback, resolve }))) {
      throw new DomainError('This complaint has been escalated to the Dean of Student Affairs and can no longer be updated here.');
    }
    await notifyUser(complaint.student_user_id, {
      subject: resolve ? 'Your complaint has been resolved' : 'Feedback on your complaint',
      body: `The Hostel Administrator replied to "${complaint.title}": ${feedback}`,
      link: `/student/complaints/${complaintId}`,
    });
  });
}

/** The Dean's confirmation of an escalated complaint and its new status (FR13). */
export async function confirmEscalatedComplaint(complaintId, deanId, { confirmation, status }) {
  await transaction(async () => {
    const complaint = await complaints.findById(complaintId);
    if (!complaint || complaint.escalation_level === 0) throw new DomainError('That complaint has not been escalated.');
    await complaints.confirmByDean(complaintId, { deanId, confirmation, status });
    await notifyUser(complaint.student_user_id, {
      subject: `The Dean has confirmed your complaint (${labelFor(COMPLAINT_STATUSES, status)})`,
      body: `The Dean of Student Affairs responded to "${complaint.title}": ${confirmation}`,
      link: `/student/complaints/${complaintId}`,
    });
  });
}

// ---------------------------------------------------------------- rooms

export async function createRoom({ hostelName, roomNumber, gender, level, capacity }) {
  const existingGender = await rooms.hostelGender(hostelName);
  if (existingGender && existingGender !== gender) {
    throw new DomainError(`${hostelName} is a ${existingGender} hostel; new rooms must match.`);
  }
  if (await rooms.findByNumber(hostelName, roomNumber)) {
    throw new DomainError(`Room ${roomNumber} already exists in ${hostelName}.`);
  }
  return rooms.create({ hostelName, roomNumber, gender, level, capacity });
}

/** Updates a room's capacity and level (FR19). Rooms are allocated by the system, not here. */
export async function updateRoom(roomId, { capacity, level }) {
  const room = await rooms.findById(roomId);
  if (!room) throw new DomainError('That room no longer exists.');
  if (capacity < room.current_occupancy) {
    throw new DomainError(`Capacity cannot be lower than the ${room.current_occupancy} student(s) currently in the room.`);
  }
  if (level !== room.level && room.current_occupancy > 0) {
    throw new DomainError('The level of a room can only be changed while it is empty.');
  }
  await rooms.update(roomId, { capacity, level });
}

export async function deleteRoom(roomId) {
  const room = await rooms.findById(roomId);
  if (!room) throw new DomainError('That room no longer exists.');
  if (await rooms.hasAllocationHistory(roomId)) {
    throw new DomainError('This room has allocation records and cannot be deleted.');
  }
  await rooms.remove(roomId);
}
