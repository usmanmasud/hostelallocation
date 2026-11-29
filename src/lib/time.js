export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

export function nowIso(now = new Date()) {
  return now.toISOString();
}

export function addHours(iso, hours) {
  return new Date(new Date(iso).getTime() + hours * HOUR_MS).toISOString();
}
