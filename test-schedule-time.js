/**
 * test-schedule-time — DST-aware next-occurrence math.
 * Run: node test-schedule-time.js
 */

'use strict';

const {
  nextOccurrence, wallTimeToEpoch, zoneOffsetMs, validateSchedule, describeSchedule
} = require('./electron/services/schedule-time');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + JSON.stringify(extra) : '')); }
}

const TZ = 'America/Los_Angeles';
const ms = (s) => new Date(s).getTime(); // UTC instant from ISO string

console.log('schedule-time tests');

// Validation
check('bad tz rejected', (() => { try { validateSchedule({ timeZone: 'Mars/Olympus', weekday: 0, hour: 9, minute: 0 }); return false; } catch { return true; } })());
check('bad weekday rejected', (() => { try { validateSchedule({ timeZone: TZ, weekday: 7, hour: 9, minute: 0 }); return false; } catch { return true; } })());
check('bad hour rejected', (() => { try { validateSchedule({ timeZone: TZ, weekday: 0, hour: 24, minute: 0 }); return false; } catch { return true; } })());

// Basic weekly scheduling: Sunday 09:00 PT.
// 2027-01-01 is a Friday. Next Sunday is 2027-01-03; 09:00 PST = 17:00 UTC.
{
  const after = ms('2027-01-01T18:55:00Z'); // Fri Jan 1 10:55 PST
  const next = nextOccurrence({ timeZone: TZ, weekday: 0, hour: 9, minute: 0 }, after);
  check('next Sunday 09:00 PST found', next === ms('2027-01-03T17:00:00Z'), { next: new Date(next).toISOString() });
}

// Same-day occurrence when the time has not passed yet.
{
  const after = ms('2027-01-03T10:00:00Z'); // Sun 02:00 PST
  const next = nextOccurrence({ timeZone: TZ, weekday: 0, hour: 9, minute: 0 }, after);
  check('same-day future time found', next === ms('2027-01-03T17:00:00Z'), { next: new Date(next).toISOString() });
}

// Excludes `after` itself (strictly after).
{
  const at = ms('2027-01-03T17:00:00Z');
  const next = nextOccurrence({ timeZone: TZ, weekday: 0, hour: 9, minute: 0 }, at);
  check('strictly-after semantics', next === ms('2027-01-10T17:00:00Z'), { next: new Date(next).toISOString() });
}

// DST spring-forward: 2027-03-14 is the second Sunday of March (US DST
// starts 2027-03-14 02:00 -> 03:00 local). A 02:30 job on that day does
// not exist; a 09:00 job that day DOES (17:00 -> but PDT offset -7 => 16:00 UTC).
{
  const sched = { timeZone: TZ, weekday: 0, hour: 2, minute: 30 };
  const after = ms('2027-03-07T18:00:00Z'); // Sun Mar 7 11:00 PST
  const next = nextOccurrence(sched, after);
  // Mar 14 02:30 doesn't exist (gap day) -> next valid is Mar 21 02:30 PDT.
  check('DST-gap day skipped (02:30)', next === ms('2027-03-21T09:30:00Z'), { next: new Date(next).toISOString() });
}
{
  const sched = { timeZone: TZ, weekday: 0, hour: 9, minute: 0 };
  const after = ms('2027-03-07T18:00:00Z');
  const next = nextOccurrence(sched, after);
  // Mar 14 09:00 PDT = 16:00 UTC (offset -7 after spring forward).
  check('post-spring-forward offset correct', next === ms('2027-03-14T16:00:00Z'), { next: new Date(next).toISOString() });
  check('offset actually -7 that day', zoneOffsetMs(TZ, next) === -7 * 3600000);
}

// DST fall-back: 2027-11-07 02:00 PDT -> 01:00 PST. A 01:30 job occurs twice;
// first pass (PDT, -7) must win => 08:30 UTC.
{
  const sched = { timeZone: TZ, weekday: 0, hour: 1, minute: 30 };
  const after = ms('2027-10-31T18:00:00Z'); // Sun Oct 31
  const next = nextOccurrence(sched, after);
  check('fall-back ambiguous time fires first pass', next === ms('2027-11-07T08:30:00Z'), { next: new Date(next).toISOString() });
}

// wallTimeToEpoch direct checks
check('wallTimeToEpoch PST', wallTimeToEpoch(TZ, 2027, 1, 3, 9, 0) === ms('2027-01-03T17:00:00Z'));
check('wallTimeToEpoch PDT', wallTimeToEpoch(TZ, 2027, 7, 4, 9, 0) === ms('2027-07-04T16:00:00Z'));
check('wallTimeToEpoch gap returns null', wallTimeToEpoch(TZ, 2027, 3, 14, 2, 30) === null);

// A non-US zone: Sydney DST is Oct->Apr (southern hemisphere).
{
  const sched = { timeZone: 'Australia/Sydney', weekday: 1, hour: 8, minute: 0 };
  // 2027-01-04 is a Monday; AEDT (+11) => Jan 3 21:00 UTC.
  const after = ms('2027-01-01T00:00:00Z');
  const next = nextOccurrence(sched, after);
  check('southern-hemisphere zone works', next === ms('2027-01-03T21:00:00Z'), { next: new Date(next).toISOString() });
}

// describeSchedule
check('describeSchedule readable', describeSchedule({ timeZone: TZ, weekday: 0, hour: 9, minute: 5 }) === 'Sundays 09:05 America/Los_Angeles');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);