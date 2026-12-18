import { Router } from 'express';
import { COMPLAINT_STATUSES, ROLES } from '../lib/constants.js';
import { notFound } from '../lib/errors.js';
import { Form, parseId } from '../lib/validation.js';
import { requireRole } from '../middleware/auth.js';
import * as complaints from '../repositories/complaints.js';
import * as settings from '../repositories/settings.js';
import { confirmEscalatedComplaint } from '../services/hostelService.js';

/** The Dean of Student Affairs section of the admin dashboard (FR13). */
const router = Router();
router.use(requireRole(ROLES.DEAN));

const STATES = [
  { value: 'awaiting', label: 'Awaiting confirmation' },
  { value: 'confirmed', label: 'Confirmed, still open' },
  { value: 'resolved', label: 'Resolved' },
];
const DEAN_STATUSES = COMPLAINT_STATUSES.filter((s) => ['escalated', 'resolved'].includes(s.value));

router.get('/', async (req, res) => {
  const state = STATES.some((s) => s.value === req.query.state) ? req.query.state : '';
  res.render('dean/complaints', {
    title: 'Escalated complaints',
    complaints: await complaints.listEscalated({ state }),
    awaiting: await complaints.countAwaitingDean(),
    states: STATES,
    state,
    escalationHours: await settings.get('escalationHours'),
  });
});

async function findEscalatedOr404(id) {
  const complaint = await complaints.findById(parseId(id));
  if (!complaint || complaint.escalation_level === 0) throw notFound('That escalated complaint could not be found.');
  return complaint;
}

async function renderComplaint(res, complaint, { values, errors = {}, status = 200 }) {
  res.status(status).render('dean/complaint-detail', {
    title: `Complaint #${complaint.id}`,
    complaint,
    statuses: DEAN_STATUSES,
    escalationHours: await settings.get('escalationHours'),
    values,
    errors,
  });
}

router.get('/complaints/:id', async (req, res) => {
  const complaint = await findEscalatedOr404(req.params.id);
  await renderComplaint(res, complaint, {
    values: { confirmation: complaint.confirmation ?? '', status: complaint.status === 'resolved' ? 'resolved' : 'escalated' },
  });
});

router.post('/complaints/:id', async (req, res) => {
  const complaint = await findEscalatedOr404(req.params.id);
  const form = new Form(req.body)
    .text('confirmation', { label: 'Confirmation', min: 3, max: 1000 })
    .oneOf('status', DEAN_STATUSES, { label: 'Status' });
  if (!form.valid) return renderComplaint(res, complaint, { values: form.values, errors: form.errors, status: 422 });

  await confirmEscalatedComplaint(complaint.id, req.user.id, form.values);
  req.flash('success', `Complaint #${complaint.id} confirmed.`);
  res.redirect(`/dean/complaints/${complaint.id}`);
});

export default router;
