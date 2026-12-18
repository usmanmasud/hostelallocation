import { nullable, one, run } from '../db/connection.js';
import { nowIso } from '../lib/time.js';

export function findByStudentId(studentId) {
  return one('SELECT * FROM preferences WHERE student_id = $1', [studentId]);
}

/**
 * Saves a student's application. The first save records DateApplied; later edits (allowed
 * until a room is allocated) update the answers but keep the original application date.
 */
export async function upsert(studentId, answers, appliedAt = nowIso()) {
  await run(
    `INSERT INTO preferences (student_id, sleep_schedule, social_habits, noise_tolerance, study_habits,
                              other_preferences, date_applied, updated_at)
     VALUES (:studentId, :sleepSchedule, :socialHabits, :noiseTolerance, :studyHabits,
             :otherPreferences, :appliedAt, :appliedAt)
     ON CONFLICT (student_id) DO UPDATE SET
       sleep_schedule = excluded.sleep_schedule,
       social_habits = excluded.social_habits,
       noise_tolerance = excluded.noise_tolerance,
       study_habits = excluded.study_habits,
       other_preferences = excluded.other_preferences,
       updated_at = excluded.updated_at`,
    {
      studentId,
      sleepSchedule: answers.sleepSchedule,
      socialHabits: answers.socialHabits,
      noiseTolerance: answers.noiseTolerance,
      studyHabits: answers.studyHabits,
      otherPreferences: nullable(answers.otherPreferences),
      appliedAt,
    },
  );
}
