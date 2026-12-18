import { runDueAllocations } from './allocationService.js';
import { runComplaintCheck } from './escalationService.js';

/** Runs every background job once: automatic allocation, then complaint reminders and escalation. */
export async function runBackgroundJobs({ now = new Date() } = {}) {
  const allocation = await runDueAllocations({ now });
  const complaints = await runComplaintCheck({ now });
  return { allocation, complaints };
}

/** Runs the background jobs now and then every `intervalMinutes`; returns a function that stops them. */
export function startScheduler(intervalMinutes) {
  let running = false;
  const run = async () => {
    if (running) return; // a slow run is still going; skip this tick
    running = true;
    try {
      const { allocation, complaints } = await runBackgroundJobs();
      if (allocation.placedCount) console.log(`[jobs] Allocated ${allocation.placedCount} applicant(s).`);
      if (complaints.reminderIds.length) console.log(`[jobs] Reminders sent for complaint(s): ${complaints.reminderIds.join(', ')}`);
      if (complaints.escalatedIds.length) console.log(`[jobs] Escalated complaint(s): ${complaints.escalatedIds.join(', ')}`);
    } catch (error) {
      console.error('[jobs] Background job failed:', error);
    } finally {
      running = false;
    }
  };
  run();
  const timer = setInterval(run, intervalMinutes * 60 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
