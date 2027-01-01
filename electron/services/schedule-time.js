/**
 * schedule-time — timezone-aware "next occurrence" math for the Jobs panel.
 *
 * Pure module (no Electron imports) so it can be unit-tested. All schedule
 * fields are LOCAL wall-clock values in a named IANA timezone:
 *   { timeZone: 'America/Los_Angeles', weekday: 0..6 (0=Sun), hour: 0..23, minute: 0..59 }
 *
 * Daylight saving is handled by resolving the wall-clock target against the
 * zone's actual offset at the candidate instant (two-pass offset
 * convergence), so a job scheduled 02:30 in a zone that skips 02:00→03:00
 * simply does not fire on the skipped day — the next valid occurrence wins.
 * Ambiguous fall-back times fire at the FIRST pass (earlier instant), which
 * is what `nextOccurrence` naturally returns.
 */

'use strict';

const DAY_MS = 24 * 60 * 60 * 1000;

function assertTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone.trim()) {
    throw new Error('Timezone must be a non-empty IANA name.');
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timeZone.trim() });
  } catch (_) {
    throw new Error(`Unknown timezone: "${timeZone}"`);
  }
}

function validateSchedule(schedule) {
  const { timeZone, weekday, hour, minute } = schedule || {};
  assertTimeZone(timeZone);
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
    throw new Error('Weekday must be 0 (Sun) through 6 (Sat).');
  }
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error('Hour must be 0 through 23.');
  }
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new Error('Minute must be 0 through 59.');
  }
}

/** Wall-clock parts of an instant in a zone (local Y/M/D h:m:s). */
function zoneParts(timeZone, epochMs) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
  const parts = {};
  for (const p of dtf.formatToParts(new Date(epochMs))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  // Intl renders midnight as hour 24 in some locales/configs; normalize.
  if (parts.hour === 24) parts.hour = 0;
  return parts;
}

/** Offset (ms east of UTC) of a zone at an instant. */
function zoneOffsetMs(timeZone, epochMs) {
  const p = zoneParts(timeZone, epochMs);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

/**
 * Resolve a local wall-clock target (Y-M-D h:m in `timeZone`) to a UTC
 * instant. Returns null when the wall-clock time does not exist on that
 * date (spring-forward gap). DST transitions are handled by converging on
 * the offset at the candidate instant.
 */
function wallTimeToEpoch(timeZone, year, month1, day, hour, minute) {
  const guess = Date.UTC(year, month1 - 1, day, hour, minute, 0);
  const off1 = zoneOffsetMs(timeZone, guess);
  let t = guess - off1;
  const off2 = zoneOffsetMs(timeZone, t);
  if (off2 !== off1) t = guess - off2; // one more pass across the transition
  // Verify the candidate actually shows the requested wall-clock time;
  // if not, the time falls in a DST gap and does not exist.
  const p = zoneParts(timeZone, t);
  if (p.year !== year || p.month !== month1 || p.day !== day ||
      p.hour !== hour || p.minute !== minute) {
    return null;
  }
  return t;
}

/**
 * The first instant AFTER `afterMs` at which the schedule's local wall-clock
 * time occurs in its timezone.
 *
 * @param {{timeZone:string, weekday:number, hour:number, minute:number}} schedule
 * @param {number} afterMs epoch ms (exclusive lower bound)
 * @param {object} [opts] { maxDays — search horizon, default 10 }
 * @returns {number|null} epoch ms, or null if not found within the horizon
 */
function nextOccurrence(schedule, afterMs, opts = {}) {
  validateSchedule(schedule);
  const timeZone = schedule.timeZone.trim();
  const { weekday, hour, minute } = schedule;
  const maxDays = opts.maxDays || 10;

  // Walk candidate LOCAL dates from the zone-date of `afterMs` forward.
  const start = zoneParts(timeZone, afterMs);
  const anchor = Date.UTC(start.year, start.month - 1, start.day);
  for (let offset = 0; offset <= maxDays + 7; offset++) {
    const dayMs = anchor + offset * DAY_MS;
    const d = new Date(dayMs);
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    // Weekday of the local date, computed from its UTC-anchored parts.
    const wd = new Date(Date.UTC(y, m - 1, day)).getUTCDay();
    if (wd !== weekday) continue;
    const candidate = wallTimeToEpoch(timeZone, y, m, day, hour, minute);
    if (candidate === null) continue; // DST gap day — skip
    if (candidate > afterMs) return candidate;
  }
  return null;
}

/** Human label for a schedule, e.g. "Sundays 09:00 America/Los_Angeles". */
function describeSchedule(schedule) {
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const hh = String(schedule.hour).padStart(2, '0');
  const mm = String(schedule.minute).padStart(2, '0');
  return `${names[schedule.weekday] || '?'}s ${hh}:${mm} ${schedule.timeZone}`;
}

module.exports = {
  nextOccurrence,
  wallTimeToEpoch,
  zoneOffsetMs,
  zoneParts,
  validateSchedule,
  describeSchedule,
  assertTimeZone
};