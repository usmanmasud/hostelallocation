import { Router } from 'express';
import { config } from '../config.js';
import { COMPLAINT_CATEGORIES, PREFERENCE_QUESTIONS, ROLES } from '../lib/constants.js';
import { forbidden, notFound } from '../lib/errors.js';
import { Form, parseId } from '../lib/validation.js';
import { requireRole } from '../middleware/auth.js';
import * as allocations from '../repositories/allocations.js';
import * as complaints from '../repositories/complaints.js';
import * as payments from '../repositories/payments.js';
import * as settings from '../repositories/settings.js';
import { allocationDetails } from '../services/allocationService.js';
import { escalationDeadline } from '../services/escalationService.js';
import { applicationState, applyForAccommodation, submitComplaint } from '../services/hostelService.js';
import { paymentEligibility, startPayment, verifyPayment } from '../services/paymentService.js';

const router = Router();
router.use(requireRole(ROLES.STUDENT), (req, res, next) =>
  next(req.student ? undefined : forbidden('This account has no student profile. Please contact the hostel office.')),
);

router.get('/', (req, res) => {
  const studentComplaints = complaints.listByStudent(req.student.id);
  const attempts = payments.listByStudent(req.student.id);
  res.render('student/dashboard', {
    title: 'Student dashboard',
    student: req.student,
    application: applicationState(req.student),
    allocation: allocations.findActiveByStudent(req.student.id),
    paid: Boolean(payments.findSuccessful(req.student.id)),
    latestPayment: attempts[0] ?? null,
    openComplaints: studentComplaints.filter((c) => c.status !== 'resolved').length,
    recentComplaints: studentComplaints.slice(0, 3),
    settings: settings.getAll(),
  });
});

// ---------------------------------------------------------------- application (FR2)

function applicationValues(row) {
  if (!row) return {};
  const values = { otherPreferences: row.other_preferences ?? '' };
  for (const { key, column } of PREFERENCE_QUESTIONS) values[key] = row[column];
  return values;
}

function renderApplication(req, res, { values, errors = {}, status = 200 }) {
  res.status(status).render('student/apply', {
    title: 'Hostel application',
    student: req.student,
    questions: PREFERENCE_QUESTIONS,
    state: applicationState(req.student),
    values,
    errors,
  });
}

router.get('/apply', (req, res) => {
  renderApplication(req, res, { values: applicationValues(applicationState(req.student).application) });
});

router.post('/apply', (req, res) => {
  const form = new Form(req.body);
  for (const { key, label, options } of PREFERENCE_QUESTIONS) form.oneOf(key, options, { label });
  form.text('otherPreferences', { label: 'Other preferences', required: false, max: 500 });
  if (!form.valid) return renderApplication(req, res, { values: form.values, errors: form.errors, status: 422 });

  const isNew = applicationState(req.student).status === 'open';
  applyForAccommodation(req.student, form.values);
  req.flash(
    'success',
    isNew
      ? 'Your application has been received. You will be allocated a room and roommate automatically within 24 hours.'
      : 'Your preferences have been updated.',
  );
  res.redirect('/student');
});

// ---------------------------------------------------------------- allocation (FR5)

router.get('/allocation', (req, res) => {
  res.render('student/allocation', {
    title: 'My allocation',
    details: allocationDetails(req.student.id),
    application: applicationState(req.student),
    paid: Boolean(payments.findSuccessful(req.student.id)),
  });
});

// ---------------------------------------------------------------- payment (FR6, FR7)

function baseUrl(req) {
  return config.appUrl || `${req.protocol}://${req.get('host')}`;
}

router.get('/payment', (req, res) => {
  res.render('student/payment', {
    title: 'Hostel fee payment',
    attempts: payments.listByStudent(req.student.id),
    paid: payments.findSuccessful(req.student.id) ?? null,
    eligibility: paymentEligibility(req.student.id),
    settings: settings.getAll(),
  });
});

router.post('/payment', async (req, res) => {
  const checkoutUrl = await startPayment(req.student.id, { callbackUrl: `${baseUrl(req)}/student/payment/callback` });
  res.redirect(303, checkoutUrl);
});

/** Paystack sends the student back here; the result is confirmed with Paystack, not taken from the URL. */
router.get('/payment/callback', async (req, res) => {
  const reference = typeof req.query.reference === 'string' ? req.query.reference : '';
  const payment = payments.findByReference(reference);
  if (!payment || payment.student_id !== req.student.id) throw notFound('That payment could not be found.');
  await reportVerification(req, reference);
  res.redirect('/student/payment');
});

router.post('/payment/:reference/verify', async (req, res) => {
  const payment = payments.findByReference(req.params.reference);
  if (!payment || payment.student_id !== req.student.id) throw notFound('That payment could not be found.');
  await reportVerification(req, payment.paystack_reference);
  res.redirect('/student/payment');
});

async function reportVerification(req, reference) {
  try {
    const result = await verifyPayment(reference);
    const messages = {
      successful: ['success', 'Payment successful. Your hostel fee has been paid.'],
      failed: ['error', 'The payment failed. You can try again.'],
      pending: ['info', 'The payment is still pending. Check again in a moment.'],
    };
    req.flash(...messages[result.status]);
  } catch (error) {
    console.error('[payment] Verification failed:', error.message);
    req.flash('info', 'We could not confirm the payment with Paystack just now. It is shown as pending; check again shortly.');
  }
}

// ---------------------------------------------------------------- complaints (FR8, FR9)

router.get('/complaints', (req, res) => {
  res.render('student/complaints', {
    title: 'Complaint dashboard',
    complaints: complaints.listByStudent(req.student.id),
    canSubmit: Boolean(allocations.findActiveByStudent(req.student.id)),
  });
});

function renderComplaintForm(res, { values = {}, errors = {}, status = 200 } = {}) {
  res.status(status).render('student/complaint-new', {
    title: 'Submit a complaint',
    categories: COMPLAINT_CATEGORIES,
    values,
    errors,
    escalationHours: settings.get('escalationHours'),
  });
}

router.get('/complaints/new', (req, res) => {
  if (!allocations.findActiveByStudent(req.student.id)) {
    req.flash('info', 'You can submit hostel complaints once you have been allocated a room.');
    return res.redirect('/student/complaints');
  }
  renderComplaintForm(res);
});

router.post('/complaints', (req, res) => {
  const form = new Form(req.body)
    .oneOf('category', COMPLAINT_CATEGORIES, { label: 'Category' })
    .text('title', { label: 'Title', min: 5, max: 120 })
    .text('description', { label: 'Description', min: 15, max: 2000 });
  if (!form.valid) return renderComplaintForm(res, { values: form.values, errors: form.errors, status: 422 });

  const id = submitComplaint(req.student, form.values);
  req.flash('success', 'Your complaint has been sent to the Hostel Administrator.');
  res.redirect(`/student/complaints/${id}`);
});

/** The Feedback view: whether the complaint was seen, the feedback and any Dean confirmation. */
router.get('/complaints/:id', (req, res) => {
  const complaint = complaints.findById(parseId(req.params.id));
  if (!complaint || complaint.student_id !== req.student.id) throw notFound('That complaint could not be found.');
  const hours = settings.get('escalationHours');
  res.render('student/complaint-detail', {
    title: `Complaint #${complaint.id}`,
    complaint,
    escalationHours: hours,
    deadline: escalationDeadline(complaint.submitted_at, hours),
  });
});

export default router;
