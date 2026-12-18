import { all, run, transaction } from '../db/connection.js';
import { nowIso } from '../lib/time.js';

const DEFAULT_COURSES = [
  'Computer Science',
  'Information Technology',
  'Software Engineering',
  'Electrical Engineering',
  'Mechanical Engineering',
  'Civil Engineering',
  'Accounting',
  'Business Administration',
  'Economics',
  'Mass Communication',
  'Medicine and Surgery',
  'Nursing Science',
  'Law',
  'Biochemistry',
  'Microbiology',
];

/** Every configurable setting, its default and how its stored text is turned into a value. */
const DEFINITIONS = {
  /** Hours a complaint may go unattended before it is escalated to the Dean (FR12, FR17). */
  escalationHours: { key: 'escalation_hours', default: '48', parse: Number },
  /**
   * Hours applications are collected before a level is matched, so several applicants can
   * be compared together. Kept below 24 so every application is allocated within 24 hours (FR3).
   */
  allocationDelayHours: { key: 'allocation_delay_hours', default: '6', parse: Number },
  hostelFee: { key: 'hostel_fee', default: '45000', parse: Number },
  academicSession: { key: 'academic_session', default: '2026/2027', parse: String },
  courses: {
    key: 'courses',
    default: DEFAULT_COURSES.join('\n'),
    parse: (text) => text.split('\n').map((line) => line.trim()).filter(Boolean),
  },
};

/** Returns all settings as typed values, falling back to defaults for unset keys. */
export async function getAll() {
  const stored = new Map((await all('SELECT key, value FROM settings')).map((row) => [row.key, row.value]));
  const settings = {};
  for (const [name, definition] of Object.entries(DEFINITIONS)) {
    settings[name] = definition.parse(stored.get(definition.key) ?? definition.default);
  }
  return settings;
}

export async function get(name) {
  return (await getAll())[name];
}

/** Persists the given settings. Values are stored as text; arrays as one item per line. */
export async function update(values) {
  const now = nowIso();
  await transaction(async () => {
    for (const [name, value] of Object.entries(values)) {
      const definition = DEFINITIONS[name];
      if (!definition) throw new Error(`Unknown setting: ${name}`);
      const text = Array.isArray(value) ? value.join('\n') : String(value);
      await run(
        `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [definition.key, text, now],
      );
    }
  });
}
