import { Router } from 'express';
import { COMPLAINT_CATEGORIES, COMPLAINT_STATUSES, GENDERS, LEVELS, ROLES } from '../lib/constants.js';
import { notFound } from '../lib/errors.js';
import { Form, parseId } from '../lib/validation.js';
import { requireRole } from '../middleware/auth.js';
import * as allocations from '../repositories/allocations.js';
import * as complaints from '../repositories/complaints.js';
import * as rooms from '../repositories/rooms.js';
import * as settings from '../repositories/settings.js';
import * as students from '../repositories/students.js';
import { dashboard, occupancySnapshot } from '../services/dashboardService.js';
import { escalationDeadline, reminderTime } from '../services/escalationService.js';
import { createRoom, deleteRoom, openComplaint, sendComplaintFeedback, updateRoom } from '../services/hostelService.js';

/** The Hostel Administrator section of the admin dashboard. */
const router = Router();
router.use(requireRole(ROLES.HOSTEL_ADMIN));

/** Keeps only the query filters a list page understands. */
function filters(query, keys) {
  return Object.fromEntries(keys.map((key) => [key, typeof query[key] === 'string' ? query[key].trim() : '']));
}

// ---------------------------------------------------------------- dashboard (FR14)

router.get('/', (req, res) => {
  res.render('admin/dashboard', { title: 'Hostel Administrator', ...dashboard(), settings: settings.getAll() });
});

/** Polled by the dashboard so occupancy figures stay current without reloading. */
router.get('/occupancy.json', (req, res) => {
  res.set('Cache-Control', 'no-store').json(occupancySnapshot());
});

// ---------------------------------------------------------------- room details (FR19)

function roomForm(body) {
  return new Form(body)
    .oneOf('level', LEVELS, { label: 'Level' })
    .integer('capacity', { label: 'Capacity', min: 1, max: 12 });
}

function renderRooms(req, res, { values = {}, errors = {}, status = 200 } = {}) {
  const filter = filters(req.query, ['hostel', 'gender', 'level']);
  res.status(status).render('admin/rooms', {
    title: 'Room details',
    rooms: rooms.list(filter),
    hostels: rooms.hostelNames(),
    genders: GENDERS,
    levels: LEVELS,
    filter,
    values,
    errors,
  });
}

router.get('/rooms', (req, res) => renderRooms(req, res));

router.post('/rooms', (req, res) => {
  const form = roomForm(req.body)
    .text('hostelName', { label: 'Hostel name', min: 2, max: 60 })
    .text('roomNumber', { label: 'Room number', max: 20 })
    .oneOf('gender', GENDERS, { label: 'Gender' });
  if (!form.valid) return renderRooms(req, res, { values: form.values, errors: form.errors, status: 422 });

  createRoom({ ...form.values, level: Number(form.values.level) });
  req.flash('success', `Room ${form.values.roomNumber} was added to ${form.values.hostelName}.`);
  res.redirect('/admin/rooms');
});

router.get('/rooms/:id', (req, res) => {
  const room = rooms.findById(parseId(req.params.id));
  if (!room) throw notFound('That room could not be found.');
  res.render('admin/room-detail', {
    title: `${room.hostel_name} — Room ${room.room_number}`,
    room,
    levels: LEVELS,
    occupants: allocations.listOccupants(room.id),
  });
});

router.post('/rooms/:id', (req, res) => {
  const id = parseId(req.params.id);
  const form = roomForm(req.body);
  if (!form.valid) {
    req.flash('error', Object.values(form.errors)[0]);
  } else {
    updateRoom(id, { capacity: form.values.capacity, level: Number(form.values.level) });
    req.flash('success', 'Room details updated.');
  }
  res.redirect(`/admin/rooms/${id}`);
});

router.post('/rooms/:id/delete', (req, res) => {
  deleteRoom(parseId(req.params.id));
  req.flash('success', 'Room deleted.');
  res.redirect('/admin/rooms');
});

// ---------------------------------------------------------------- allocation record (read-only)

router.get('/allocations', (req, res) => {
  const filter = filters(req.query, ['hostel', 'search']);
  res.render('admin/allocations', {
    title: 'Allocation record',
    allocations: allocations.listActive(filter),
    hostels: rooms.hostelNames(),
    waiting: students.listWithStatus({ allocation: 'waiting' }),
    settings: settings.getAll(),
    filter,
  });
});

router.get('/students', (req, res) => {
  const filter = filters(req.query, ['search', 'gender', 'level', 'allocation']);
  res.render('admin/students', {
    title: 'Students',
    students: students.listWithStatus(filter),
    genders: GENDERS,
    levels: LEVELS,
    filter,
  });
});

// ---------------------------------------------------------------- complaints (FR10)

router.get('/complaints', (req, res) => {
  const filter = filters(req.query, ['status', 'category']);
  const hours = settings.get('escalationHours');
  res.render('admin/complaints', {
    title: 'Complaints',
    complaints: complaints.list(filter).map((c) => ({ ...c, deadline: escalationDeadline(c.submitted_at, hours) })),
    statuses: COMPLAINT_STATUSES,
    categories: COMPLAINT_CATEGORIES,
    escalationHours: hours,
    filter,
  });
});

function renderComplaint(res, complaint, { values, errors = {}, status = 200 }) {
  const hours = settings.get('escalationHours');
  res.status(status).render('admin/complaint-detail', {
    title: `Complaint #${complaint.id}`,
    complaint,
    escalationHours: hours,
    deadline: escalationDeadline(complaint.submitted_at, hours),
    reminderAt: reminderTime(complaint.submitted_at, hours),
    values,
    errors,
  });
}

/** Opening a complaint marks it as seen; it still escalates unless feedback is sent. */
router.get('/complaints/:id', (req, res) => {
  const complaint = openComplaint(parseId(req.params.id));
  if (!complaint) throw notFound('That complaint could not be found.');
  renderComplaint(res, complaint, { values: { feedback: complaint.feedback ?? '', resolve: complaint.status === 'resolved' } });
});

router.post('/complaints/:id', (req, res) => {
  const complaint = complaints.findById(parseId(req.params.id));
  if (!complaint) throw notFound('That complaint could not be found.');
  const form = new Form(req.body).text('feedback', { label: 'Feedback', min: 3, max: 1000 });
  const resolve = req.body.resolve === '1';
  if (!form.valid) return renderComplaint(res, complaint, { values: { ...form.values, resolve }, errors: form.errors, status: 422 });

  sendComplaintFeedback(complaint.id, { feedback: form.values.feedback, resolve });
  req.flash('success', resolve ? `Complaint #${complaint.id} marked as resolved.` : `Feedback sent for complaint #${complaint.id}.`);
  res.redirect(`/admin/complaints/${complaint.id}`);
});

export default router;
