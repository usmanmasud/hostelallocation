/**
 * Populates the database with demonstration data: one account for each admin role, two
 * hostels with rooms for each level, students who have applied (most already allocated),
 * Paystack payment records and complaints at every stage of the escalation timeline.
 *
 *   npm run seed             # refuses to touch a database that already has users
 *   npm run seed -- --reset  # drops every table first (deletes all data)
 */
import { PREFERENCE_QUESTIONS, ROLES } from '../lib/constants.js';
import { hashPassword } from '../lib/password.js';
import { HOUR_MS } from '../lib/time.js';
import * as allocations from '../repositories/allocations.js';
import * as complaints from '../repositories/complaints.js';
import * as payments from '../repositories/payments.js';
import * as preferences from '../repositories/preferences.js';
import * as rooms from '../repositories/rooms.js';
import * as settings from '../repositories/settings.js';
import * as students from '../repositories/students.js';
import * as users from '../repositories/users.js';
import { runAllocation } from '../services/allocationService.js';
import { closeDb, initDb, resetSchema, transaction } from './connection.js';

const STAFF_PASSWORD = 'Admin@1234';
const STUDENT_PASSWORD = 'Student@1234';

const MALE_NAMES = [
  'Abdullahi Musa', 'Chinedu Okafor', 'Tunde Adeyemi', 'Ibrahim Sani', 'Emeka Nwosu', 'Yusuf Bello',
  'Segun Ogunleye', 'Kelechi Eze', 'Usman Garba', 'Femi Adebayo', 'Aliyu Danjuma', 'Obinna Chukwu',
  'Bashir Lawal', 'David Okon', 'Sadiq Umar', 'Michael Etim', 'Haruna Idris', 'Samuel Ojo',
];
const FEMALE_NAMES = [
  'Aisha Mohammed', 'Ngozi Okeke', 'Funmilayo Ade', 'Zainab Yusuf', 'Chiamaka Obi', 'Hauwa Ibrahim',
  'Bukola Alade', 'Amaka Nnaji', 'Fatima Abubakar', 'Grace Edet', 'Maryam Suleiman', 'Kemi Oladipo',
  'Halima Shehu', 'Blessing Udo',
];
const COURSES = ['Computer Science', 'Information Technology', 'Software Engineering', 'Accounting', 'Economics', 'Mass Communication'];
const LEVEL_PLAN = [100, 100, 100, 100, 100, 200, 200, 200, 200, 300, 300, 300, 400, 400];

/** Rooms per level in each hostel: [level, capacity]. */
const ROOM_PLAN = [[100, 2], [100, 2], [100, 4], [200, 2], [200, 2], [200, 4], [300, 2], [300, 4], [400, 2], [400, 2]];

function seededRandom(seed) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

function emailFor(name) {
  return `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@student.local`;
}

/** Preferences drawn from two lifestyle "profiles" half the time, so some students are clearly compatible. */
function randomPreferences(random) {
  const pick = (options) => options[Math.floor(random() * options.length)].value;
  const answers = {};
  for (const q of PREFERENCE_QUESTIONS) answers[q.key] = pick(q.options);
  if (random() < 0.5) {
    const quiet = random() < 0.5;
    answers.sleepSchedule = quiet ? 'early' : 'late';
    answers.noiseTolerance = quiet ? 'quiet' : 'lively';
    answers.socialHabits = quiet ? 'privacy' : 'company';
  }
  return answers;
}

async function seed() {
  if (process.argv.includes('--reset')) await resetSchema();
  await initDb();
  if ((await users.list()).length > 0) {
    console.error('The database already contains users. Run `npm run seed -- --reset` to start from scratch.');
    process.exitCode = 1;
    return;
  }

  const staffHash = await hashPassword(STAFF_PASSWORD);
  const studentHash = await hashPassword(STUDENT_PASSWORD);
  const random = seededRandom(2026);
  const now = Date.now();
  const hoursAgo = (hours) => new Date(now - hours * HOUR_MS).toISOString();

  await settings.update({ escalationHours: 48, allocationDelayHours: 6, hostelFee: 45000 });

  const { deanId, roster } = await transaction(async () => {
    await users.create({ name: 'System Administrator', email: 'admin@hostel.local', passwordHash: staffHash, role: ROLES.SYSTEM_ADMIN });
    await users.create({ name: 'Hostel Administrator', email: 'hostel.admin@hostel.local', passwordHash: staffHash, role: ROLES.HOSTEL_ADMIN });
    const dean = await users.create({ name: 'Dean of Student Affairs', email: 'dean@hostel.local', passwordHash: staffHash, role: ROLES.DEAN });

    for (const hostel of [{ name: 'Unity Hall', gender: 'male', prefix: 'U' }, { name: 'Excellence Hall', gender: 'female', prefix: 'E' }]) {
      for (const [index, [level, capacity]] of ROOM_PLAN.entries()) {
        await rooms.create({ hostelName: hostel.name, roomNumber: `${hostel.prefix}${level / 100}${String(index + 1).padStart(2, '0')}`, gender: hostel.gender, level, capacity });
      }
    }

    const people = [
      ...MALE_NAMES.map((name, i) => ({ name, gender: 'male', level: LEVEL_PLAN[i % LEVEL_PLAN.length] })),
      ...FEMALE_NAMES.map((name, i) => ({ name, gender: 'female', level: LEVEL_PLAN[i % LEVEL_PLAN.length] })),
    ];
    const created = [];
    for (const [index, { name, gender, level }] of people.entries()) {
      const userId = await users.create({ name, email: emailFor(name), passwordHash: studentHash, role: ROLES.STUDENT });
      const studentId = await students.create({
        userId,
        matricNumber: `UG/${2026 - level / 100 + 1}/${String(index + 1).padStart(3, '0')}`,
        gender,
        course: COURSES[Math.floor(random() * COURSES.length)],
        level,
        phone: `080${String(30000000 + index * 7919).slice(0, 8)}`,
      });
      created.push({ studentId, index });
    }
    return { deanId: dean, roster: created };
  });

  // Most students applied two days ago and were allocated; a few applied an hour ago and are
  // still inside the allocation delay; two have not applied.
  const recent = new Set([16, 17, 30]);
  const notApplied = new Set([15, 31]);
  for (const s of roster) {
    if (recent.has(s.index) || notApplied.has(s.index)) continue;
    await preferences.upsert(s.studentId, randomPreferences(random), hoursAgo(48 + s.index / 10));
  }
  const run = await runAllocation();
  for (const s of roster) if (recent.has(s.index)) await preferences.upsert(s.studentId, randomPreferences(random), hoursAgo(1));

  await transaction(async () => {
    // Paystack payment records (demo references). Paid students have one successful attempt;
    // some show a failed or pending attempt; the rest have not paid yet.
    const allocated = [];
    for (const s of roster) {
      const allocation = await allocations.findActiveByStudent(s.studentId);
      if (!allocation) continue;
      allocated.push({ ...s, roomId: allocation.room_id });
      const kind = ['successful', 'successful', 'failed', 'pending', 'none'][s.index % 5];
      if (kind === 'none') continue;
      const reference = `DEMO-${s.studentId}-${1000 + s.index}`;
      await payments.createAttempt({ studentId: s.studentId, amount: 45000, reference });
      await payments.recordResult(reference, {
        status: kind,
        gatewayResponse: { successful: 'Approved', failed: 'Declined', pending: null }[kind],
      });
    }

    const file = (student, hours, category, title, description) =>
      complaints.create({
        studentId: student.studentId,
        roomId: student.roomId,
        category,
        title,
        description,
        submittedAt: hoursAgo(hours),
      });

    // 50 hours old, never attended to: escalated to the Dean on the first background check.
    await file(allocated[0], 50, 'plumbing', 'Bathroom tap is leaking', 'The tap in our bathroom has been dripping constantly for two days and the floor stays wet.');
    // 30 hours old, opened but no feedback: triggers the 24-hour reminder.
    const seen = await file(allocated[1], 30, 'electrical', 'Ceiling fan not working', 'The ceiling fan stopped working completely. The switch works but the fan does not turn.');
    await complaints.markSeen(seen, hoursAgo(26));
    // New, still pending.
    await file(allocated[2], 3, 'furniture', 'Broken wardrobe door', 'One wardrobe door came off its hinges and cannot be closed.');
    // Answered by the Hostel Administrator, so it will not escalate.
    const answered = await file(allocated[3], 20, 'cleaning', 'Corridor bins not emptied', 'The waste bins on our corridor have not been emptied for several days and smell badly.');
    await complaints.sendFeedback(answered, { feedback: 'The cleaning team has been told and will empty the bins today.', resolve: false }, hoursAgo(18));
    // Resolved.
    const resolved = await file(allocated[4], 72, 'electrical', 'Faulty socket near the window', 'The wall socket near the window sparks when anything is plugged in. It is unsafe.');
    await complaints.sendFeedback(resolved, { feedback: 'The socket was replaced by the maintenance team.', resolve: true }, hoursAgo(60));
    // Escalated earlier and already confirmed by the Dean.
    const confirmed = await file(allocated[5], 100, 'security', 'Hostel gate lock is broken', 'The lock on the side gate has been broken for days, so anyone can walk in at night.');
    await complaints.markSeen(confirmed, hoursAgo(90));
    await complaints.markEscalated(confirmed, hoursAgo(52));
    await complaints.confirmByDean(confirmed, { deanId, confirmation: 'Confirmed. Works has been instructed to replace the lock this week, and security will patrol the gate until then.', status: 'escalated' }, hoursAgo(40));
  });

  console.log('Demo data created.\n');
  console.log(`  System Administrator     admin@hostel.local            ${STAFF_PASSWORD}`);
  console.log(`  Hostel Administrator     hostel.admin@hostel.local     ${STAFF_PASSWORD}`);
  console.log(`  Dean of Student Affairs  dean@hostel.local             ${STAFF_PASSWORD}`);
  console.log(`  Student (example)        ${emailFor(MALE_NAMES[0]).padEnd(29)} ${STUDENT_PASSWORD}`);
  console.log(`  All ${roster.length} students use the password ${STUDENT_PASSWORD}.\n`);
  console.log(`  ${run.placedCount} students were allocated; ${recent.size} applied an hour ago and are waiting.`);
  console.log('  On the first background check, one complaint escalates to the Dean and one triggers a reminder.');
}

try {
  await seed();
} finally {
  await closeDb();
}
