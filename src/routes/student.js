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

router.get('/', async (req, res) => {
  const studentComplaints = await complaints.listByStudent(req.student.id);
  const attempts = await payments.listByStudent(req.student.id);
  res.render('student/dashboard', {
    title: 'Student dashboard',
    student: req.student,
    application: await applicationState(req.student),
    allocation: await allocations.findActiveByStudent(req.student.id),
    paid: Boolean(await payments.findSuccessful(req.student.id)),
    latestPayment: attempts[0] ?? null,
    openComplaints: studentComplaints.filter((c) => c.status !== 'resolved').length,
    recentComplaints: studentComplaints.slice(0, 3),
    settings: await settings.getAll(),
  });
});

// ---------------------------------------------------------------- application (FR2)

function applicationValues(row) {
  if (!row) return {};
  const values = { otherPreferences: row.other_preferences ?? '' };
  for (const { key, column } of PREFERENCE_QUESTIONS) values[key] = row[column];
  return values;
}

async function renderApplication(req, res, { values, errors = {}, status = 200 }) {
  res.status(status).render('student/apply', {
    title: 'Hostel application',
    student: req.student,
    questions: PREFERENCE_QUESTIONS,
    state: await applicationState(req.student),
    values,
    errors,
  });
}

router.get('/apply', async (req, res) => {
  await renderApplication(req, res, { values: applicationValues((await applicationState(req.student)).application) });
});

router.post('/apply', async (req, res) => {
  const form = new Form(req.body);
  for (const { key, label, options } of PREFERENCE_QUESTIONS) form.oneOf(key, options, { label });
  form.text('otherPreferences', { label: 'Other preferences', required: false, max: 500 });
  if (!form.valid) return renderApplication(req, res, { values: form.values, errors: form.errors, status: 422 });

  const isNew = (await applicationState(req.student)).status === 'open';
  await applyForAccommodation(req.student, form.values);
  req.flash(
    'success',
    isNew
      ? 'Your application has been received. You will be allocated a room and roommate automatically within 24 hours.'
      : 'Your preferences have been updated.',
  );
  res.redirect('/student');
});

// ---------------------------------------------------------------- allocation (FR5)

router.get('/allocation', async (req, res) => {
  res.render('student/allocation', {
    title: 'My allocation',
    details: await allocationDetails(req.student.id),
    application: await applicationState(req.student),
    paid: Boolean(await payments.findSuccessful(req.student.id)),
  });
});

// ---------------------------------------------------------------- payment (FR6, FR7)

function baseUrl(req) {
  return config.appUrl || `${req.protocol}://${req.get('host')}`;
}

router.get('/payment', async (req, res) => {
  res.render('student/payment', {
    title: 'Hostel fee payment',
    attempts: await payments.listByStudent(req.student.id),
    paid: (await payments.findSuccessful(req.student.id)) ?? null,
    eligibility: await paymentEligibility(req.student.id),
    settings: await settings.getAll(),
  });
});

router.post('/payment', async (req, res) => {
  const checkoutUrl = await startPayment(req.student.id, { callbackUrl: `${baseUrl(req)}/student/payment/callback` });
  res.redirect(303, checkoutUrl);
});

/** Paystack sends the student back here; the result is confirmed with Paystack, not taken from the URL. */
router.get('/payment/callback', async (req, res) => {
  const reference = typeof req.query.reference === 'string' ? req.query.reference : '';
  const payment = await payments.findByReference(reference);
  if (!payment || payment.student_id !== req.student.id) throw notFound('That payment could not be found.');
  await reportVerification(req, reference);
  res.redirect('/student/payment');
});

router.post('/payment/:reference/verify', async (req, res) => {
  const payment = await payments.findByReference(req.params.reference);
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

router.get('/complaints', async (req, res) => {
  res.render('student/complaints', {
    title: 'Complaint dashboard',
    complaints: await complaints.listByStudent(req.student.id),
    canSubmit: Boolean(await allocations.findActiveByStudent(req.student.id)),
  });
});

async function renderComplaintForm(res, { values = {}, errors = {}, status = 200 } = {}) {
  res.status(status).render('student/complaint-new', {
    title: 'Submit a complaint',
    categories: COMPLAINT_CATEGORIES,
    values,
    errors,
    escalationHours: await settings.get('escalationHours'),
  });
}

router.get('/complaints/new', async (req, res) => {
  if (!(await allocations.findActiveByStudent(req.student.id))) {
    req.flash('info', 'You can submit hostel complaints once you have been allocated a room.');
    return res.redirect('/student/complaints');
  }
  await renderComplaintForm(res);
});

router.post('/complaints', async (req, res) => {
  const form = new Form(req.body)
    .oneOf('category', COMPLAINT_CATEGORIES, { label: 'Category' })
    .text('title', { label: 'Title', min: 5, max: 120 })
    .text('description', { label: 'Description', min: 15, max: 2000 });
  if (!form.valid) return renderComplaintForm(res, { values: form.values, errors: form.errors, status: 422 });

  const id = await submitComplaint(req.student, form.values);
  req.flash('success', 'Your complaint has been sent to the Hostel Administrator.');
  res.redirect(`/student/complaints/${id}`);
});

/** The Feedback view: whether the complaint was seen, the feedback and any Dean confirmation. */
router.get('/complaints/:id', async (req, res) => {
  const complaint = await complaints.findById(parseId(req.params.id));
  if (!complaint || complaint.student_id !== req.student.id) throw notFound('That complaint could not be found.');
  const hours = await settings.get('escalationHours');
  res.render('student/complaint-detail', {
    title: `Complaint #${complaint.id}`,
    complaint,
    escalationHours: hours,
    deadline: escalationDeadline(complaint.submitted_at, hours),
  });
});

export default router;
