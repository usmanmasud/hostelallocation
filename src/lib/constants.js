export const ROLES = Object.freeze({
  STUDENT: 'student',
  HOSTEL_ADMIN: 'hostel_admin',
  DEAN: 'dean',
  SYSTEM_ADMIN: 'system_admin',
});

export const ROLE_LABELS = Object.freeze({
  student: 'Student',
  hostel_admin: 'Hostel Administrator',
  dean: 'Dean of Student Affairs',
  system_admin: 'System Administrator/Coordinator',
});

/** The three roles that make up the Admin actor; each has its own dashboard section. */
export const ADMIN_ROLES = Object.freeze([ROLES.HOSTEL_ADMIN, ROLES.DEAN, ROLES.SYSTEM_ADMIN]);

export const GENDERS = Object.freeze([
  { value: 'male', label: 'Male' },
  { value: 'female', label: 'Female' },
]);

export const LEVELS = Object.freeze([100, 200, 300, 400, 500]);

/**
 * Lifestyle questions on the application form (section 3.5.1). Each question is a
 * compatibility criterion; course of study is the remaining criterion and comes
 * from the student profile.
 */
export const PREFERENCE_QUESTIONS = Object.freeze([
  {
    key: 'sleepSchedule',
    column: 'sleep_schedule',
    label: 'Sleep schedule',
    question: 'When do you usually go to sleep?',
    options: [
      { value: 'early', label: 'Early sleeper (before 10 pm)' },
      { value: 'moderate', label: 'Moderate (10 pm – midnight)' },
      { value: 'late', label: 'Late sleeper (after midnight)' },
    ],
  },
  {
    key: 'socialHabits',
    column: 'social_habits',
    label: 'Social habits',
    question: 'How do you like to spend time in your room?',
    options: [
      { value: 'privacy', label: 'Prefers privacy' },
      { value: 'balanced', label: 'A bit of both' },
      { value: 'company', label: 'Enjoys company' },
    ],
  },
  {
    key: 'noiseTolerance',
    column: 'noise_tolerance',
    label: 'Noise tolerance',
    question: 'What kind of room environment do you prefer?',
    options: [
      { value: 'quiet', label: 'Quiet environment' },
      { value: 'moderate', label: 'Some noise is fine' },
      { value: 'lively', label: 'Lively environment' },
    ],
  },
  {
    key: 'studyHabits',
    column: 'study_habits',
    label: 'Study habits',
    question: 'Where do you do most of your studying?',
    options: [
      { value: 'in_room', label: 'Studies in room' },
      { value: 'outside', label: 'Library or elsewhere' },
      { value: 'mixed', label: 'A mix of both' },
    ],
  },
]);

export const COMPLAINT_CATEGORIES = Object.freeze([
  { value: 'plumbing', label: 'Plumbing' },
  { value: 'electrical', label: 'Electrical' },
  { value: 'furniture', label: 'Furniture' },
  { value: 'cleaning', label: 'Cleaning & sanitation' },
  { value: 'security', label: 'Security' },
  { value: 'other', label: 'Other' },
]);

export const COMPLAINT_STATUSES = Object.freeze([
  { value: 'pending', label: 'Pending' },
  { value: 'seen', label: 'Seen' },
  { value: 'escalated', label: 'Escalated' },
  { value: 'resolved', label: 'Resolved' },
]);

export const PAYMENT_STATUSES = Object.freeze([
  { value: 'successful', label: 'Successful' },
  { value: 'pending', label: 'Pending' },
  { value: 'failed', label: 'Failed' },
]);

/** Hours before the escalation deadline at which the Hostel Administrator is reminded. */
export const REMINDER_HOURS_BEFORE_ESCALATION = 24;

/** Applications must be allocated within this many hours (FR3). */
export const ALLOCATION_DEADLINE_HOURS = 24;

export function labelFor(list, value) {
  return list.find((item) => item.value === value)?.label ?? value;
}
