import { all, nullable, one, run } from '../db/connection.js';
import { nowIso } from '../lib/time.js';

export function list({ hostel, gender, level } = {}) {
  return all(
    `SELECT * FROM rooms
      WHERE (:hostel::text IS NULL OR hostel_name = :hostel)
        AND (:gender::text IS NULL OR gender = :gender)
        AND (:level::integer IS NULL OR level = :level)
      ORDER BY hostel_name, room_number`,
    { hostel: nullable(hostel), gender: nullable(gender), level: level ? Number(level) : null },
  );
}

export function findById(id) {
  return one('SELECT * FROM rooms WHERE id = $1', [id]);
}

export function findByNumber(hostelName, roomNumber) {
  return one('SELECT * FROM rooms WHERE hostel_name = $1 AND room_number = $2', [hostelName, roomNumber]);
}

export async function hostelNames() {
  const rows = await all('SELECT DISTINCT hostel_name FROM rooms ORDER BY hostel_name');
  return rows.map((row) => row.hostel_name);
}

/** Returns the gender a hostel is reserved for, or undefined for a new hostel name. */
export async function hostelGender(hostelName) {
  return (await one('SELECT gender FROM rooms WHERE hostel_name = $1 LIMIT 1', [hostelName]))?.gender;
}

/** Rooms with at least one free bed for a gender and level; partially filled rooms first. */
export function listWithSpace(gender, level) {
  return all(
    `SELECT * FROM rooms
      WHERE gender = $1 AND level = $2 AND current_occupancy < capacity
      ORDER BY current_occupancy = 0, hostel_name, room_number`,
    [gender, level],
  );
}

export async function freeBeds(gender, level) {
  const row = await one(
    `SELECT COALESCE(SUM(capacity - current_occupancy), 0) AS beds FROM rooms WHERE gender = $1 AND level = $2`,
    [gender, level],
  );
  return row.beds;
}

export async function create({ hostelName, roomNumber, gender, level, capacity }) {
  const row = await one(
    `INSERT INTO rooms (hostel_name, room_number, gender, level, capacity, created_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [hostelName, roomNumber, gender, level, capacity, nowIso()],
  );
  return row.id;
}

export async function update(id, { capacity, level }) {
  await run('UPDATE rooms SET capacity = $1, level = $2 WHERE id = $3', [capacity, level, id]);
}

export async function remove(id) {
  await run('DELETE FROM rooms WHERE id = $1', [id]);
}

export async function hasAllocationHistory(id) {
  return Boolean(await one('SELECT 1 FROM allocations WHERE room_id = $1 LIMIT 1', [id]));
}

export async function adjustOccupancy(id, delta) {
  await run('UPDATE rooms SET current_occupancy = current_occupancy + $1 WHERE id = $2', [delta, id]);
}

export function occupancyTotals() {
  return one(
    `SELECT COUNT(*) AS rooms,
            COALESCE(SUM(capacity), 0) AS beds,
            COALESCE(SUM(current_occupancy), 0) AS occupied_beds,
            COUNT(*) FILTER (WHERE current_occupancy >= capacity) AS full_rooms,
            COUNT(*) FILTER (WHERE current_occupancy = 0) AS empty_rooms
       FROM rooms`,
  );
}

export function occupancyByHostel() {
  return all(
    `SELECT hostel_name, gender,
            COUNT(*) AS rooms,
            SUM(capacity) AS beds,
            SUM(current_occupancy) AS occupied_beds,
            COUNT(*) FILTER (WHERE current_occupancy >= capacity) AS full_rooms
       FROM rooms
      GROUP BY hostel_name, gender
      ORDER BY hostel_name`,
  );
}

export function occupancyByLevel() {
  return all(
    `SELECT level, gender, SUM(capacity) AS beds, SUM(current_occupancy) AS occupied_beds
       FROM rooms
      GROUP BY level, gender
      ORDER BY level, gender`,
  );
}
