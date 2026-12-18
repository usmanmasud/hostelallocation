import * as allocations from '../repositories/allocations.js';
import * as complaints from '../repositories/complaints.js';
import * as payments from '../repositories/payments.js';
import * as rooms from '../repositories/rooms.js';
import * as students from '../repositories/students.js';
import { openPlaces } from './hostelService.js';

function percent(part, whole) {
  return whole === 0 ? 0 : Math.round((part / whole) * 100);
}

/** The live figures shown on the Hostel Administrator's occupancy dashboard (FR14). */
export async function occupancySnapshot() {
  const [totals, complaintCounts, averageScore, awaitingAllocation, hostels] = await Promise.all([
    rooms.occupancyTotals(),
    complaints.countsByStatus(),
    allocations.averageScore(),
    students.countAwaitingAllocation(),
    rooms.occupancyByHostel(),
  ]);
  return {
    rooms: totals.rooms,
    fullRooms: totals.full_rooms,
    roomsWithSpace: totals.rooms - totals.full_rooms,
    emptyRooms: totals.empty_rooms,
    beds: totals.beds,
    occupiedBeds: totals.occupied_beds,
    freeBeds: totals.beds - totals.occupied_beds,
    occupancyRate: percent(totals.occupied_beds, totals.beds),
    awaitingAllocation,
    openComplaints: complaintCounts.pending + complaintCounts.seen,
    escalatedComplaints: complaintCounts.escalated,
    averageCompatibility: averageScore == null ? null : Math.round(averageScore),
    hostels: hostels.map((hostel) => ({
      ...hostel,
      freeBeds: hostel.beds - hostel.occupied_beds,
      occupancyRate: percent(hostel.occupied_beds, hostel.beds),
    })),
    generatedAt: new Date().toISOString(),
  };
}

/** Beds, occupancy and whether applications are open, for each level and gender. */
async function levelAvailability() {
  const rows = await rooms.occupancyByLevel();
  return Promise.all(
    rows.map(async (row) => ({
      ...row,
      freeBeds: row.beds - row.occupied_beds,
      openPlaces: await openPlaces(row.gender, row.level),
    })),
  );
}

export async function dashboard() {
  const [snapshot, levels, paymentSummary, recentAllocations] = await Promise.all([
    occupancySnapshot(),
    levelAvailability(),
    payments.allocatedSummary(),
    allocations.listRecent(),
  ]);
  return { snapshot, levels, payments: paymentSummary, recentAllocations };
}
