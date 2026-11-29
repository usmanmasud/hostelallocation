import { runDueAllocations } from './allocationService.js';
import { runComplaintCheck } from './escalationService.js';

/** Runs every background job once: automatic allocation, then complaint reminders and escalation. */
export function runBackgroundJobs({ now = new Date() } = {}) {
  return { allocation: runDueAllocations({ now }), complaints: runComplaintCheck({ now }) };
}

/** Runs the background jobs now and then every `intervalMinutes`; returns a function that stops them. */
export function startScheduler(intervalMinutes) {
  const run = () => {
    try {
      const { allocation, complaints } = runBackgroundJobs();
      if (allocation.placedCount) console.log(`[jobs] Allocated ${allocation.placedCount} applicant(s).`);
      if (complaints.reminderIds.length) console.log(`[jobs] Reminders sent for complaint(s): ${complaints.reminderIds.join(', ')}`);
      if (complaints.escalatedIds.length) console.log(`[jobs] Escalated complaint(s): ${complaints.escalatedIds.join(', ')}`);
    } catch (error) {
      console.error('[jobs] Background job failed:', error);
    }
  };
  run();
  const timer = setInterval(run, intervalMinutes * 60 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
