import { transaction } from '../db/connection.js';
import { REMINDER_HOURS_BEFORE_ESCALATION, ROLES } from '../lib/constants.js';
import { HOUR_MS, addHours, nowIso } from '../lib/time.js';
import * as complaints from '../repositories/complaints.js';
import * as settings from '../repositories/settings.js';
import { notifyRole, notifyUser } from './notificationService.js';

/** When an unattended complaint submitted at `submittedAt` will be escalated. */
export function escalationDeadline(submittedAt, escalationHours) {
  return addHours(submittedAt, escalationHours);
}

/** When the Hostel Administrator is reminded: 24 hours before the deadline, or at once for short limits. */
export function reminderTime(submittedAt, escalationHours) {
  return addHours(submittedAt, Math.max(0, escalationHours - REMINDER_HOURS_BEFORE_ESCALATION));
}

/**
 * The time-threshold rule (FR11, FR12). A complaint is attended to once the Hostel
 * Administrator has sent feedback or resolved it; opening it is not enough.
 *
 * - 24 hours before the deadline, an unattended complaint triggers a reminder to the
 *   Hostel Administrators (once).
 * - At the deadline (48 hours by default), it moves to the Dean's section and the Dean
 *   and the student are notified.
 */
export function runComplaintCheck({ now = new Date() } = {}) {
  const hours = settings.get('escalationHours');
  const escalationCutoff = nowIso(new Date(now.getTime() - hours * HOUR_MS));
  const reminderCutoff = nowIso(new Date(now.getTime() - Math.max(0, hours - REMINDER_HOURS_BEFORE_ESCALATION) * HOUR_MS));

  return transaction(() => {
    const escalatedIds = complaints
      .listDueForEscalation(escalationCutoff)
      .filter((complaint) => {
        if (!complaints.markEscalated(complaint.id, nowIso(now))) return false;
        notifyRole(ROLES.DEAN, {
          subject: `Complaint #${complaint.id} escalated to you`,
          body: `"${complaint.title}" from ${complaint.student_name} was not attended to within ${hours} hours. Please confirm it and update its status.`,
          link: `/dean/complaints/${complaint.id}`,
        });
        notifyUser(complaint.student_user_id, {
          subject: 'Your complaint has been escalated to the Dean',
          body: `Your complaint "${complaint.title}" was not attended to within ${hours} hours, so it has been sent to the Dean of Student Affairs.`,
          link: `/student/complaints/${complaint.id}`,
        });
        return true;
      })
      .map((complaint) => complaint.id);

    const reminderIds = complaints
      .listDueForReminder(reminderCutoff)
      .filter((complaint) => {
        if (!complaints.markReminderSent(complaint.id)) return false;
        const deadline = new Date(escalationDeadline(complaint.submitted_at, hours));
        const hoursLeft = Math.max(1, Math.round((deadline.getTime() - now.getTime()) / HOUR_MS));
        notifyRole(ROLES.HOSTEL_ADMIN, {
          subject: `Reminder: complaint #${complaint.id} escalates soon`,
          body: `"${complaint.title}" has had no feedback. Unless you reply or resolve it, it will be escalated to the Dean in about ${hoursLeft} hour(s).`,
          link: `/admin/complaints/${complaint.id}`,
        });
        return true;
      })
      .map((complaint) => complaint.id);

    return { checkedAt: nowIso(now), reminderIds, escalatedIds };
  });
}
