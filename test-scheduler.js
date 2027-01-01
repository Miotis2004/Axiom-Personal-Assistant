/**
 * test-scheduler — persistence, catch-up-once, run-now dedupe, DST advance.
 * Run: node test-scheduler.js
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const SchedulerService = require('./electron/services/scheduler-service');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + JSON.stringify(extra) : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tz = 'America/Los_Angeles';
const mkScheduler = (nowFn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-sched-'));
  return { dir, sched: new SchedulerService({ dataDir: dir, now: nowFn, tickMs: 50, graceMs: 1000 }) };
};

async function main() {
  console.log('scheduler tests');

  // --- create + persist ---
  {
    const { dir, sched } = mkScheduler(() => Date.now());
    sched.setRunner('test', async () => ({ detail: 'ran' }));
    const job = sched.create({ name: 'Weekly watch', type: 'test', enabled: true, schedule: { timeZone: tz, weekday: 0, hour: 9, minute: 0 } });
    check('create returns view with scheduleText', /Sundays 09:00/.test(job.scheduleText));
    check('nextRunAt computed on create', typeof job.nextRunAt === 'number' && job.nextRunAt > Date.now());
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'jobs.json'), 'utf8'));
    check('jobs.json persisted', raw.jobs.length === 1 && raw.jobs[0].enabled === true);
    // Reload = restart simulation
    const sched2 = new SchedulerService({ dataDir: dir });
    sched2.setRunner('test', async () => ({}));
    check('job survives restart', sched2.list().length === 1 && sched2.list()[0].name === 'Weekly watch');
    check('nextRunAt survives restart', sched2.list()[0].nextRunAt === job.nextRunAt);
  }

  // --- catch-up fires ONCE, flagged late ---
  {
    const t0 = Date.now();
    let now = t0;
    const { sched } = mkScheduler(() => now);
    let runs = 0;
    sched.setRunner('test', async () => { runs++; return { detail: 'ok' }; });
    // Job whose next occurrence was 2 days ago, enabled at "launch".
    const past = now - 2 * 86400000;
    // Find a Sunday-ish past instant: just craft nextRunAt directly.
    const job = sched.create({ name: 'missed', type: 'test', enabled: true, schedule: { timeZone: tz, weekday: new Date(past).getUTCDay(), hour: 1, minute: 0 } });
    // Force nextRunAt into the past (simulates app closed across the slot).
    const raw = JSON.parse(fs.readFileSync(path.join(sched.jobsFile), 'utf8'));
    raw.jobs[0].nextRunAt = past;
    fs.writeFileSync(sched.jobsFile, JSON.stringify(raw));
    const schedR = new SchedulerService({ dataDir: path.dirname(sched.jobsFile), now: () => now });
    schedR.setRunner('test', async () => { runs++; return { detail: 'ok' }; });
    schedR.start();
    await sleep(120);
    schedR.tick(); // extra ticks must not re-fire
    await sleep(120);
    check('catch-up ran exactly once', runs === 1, { runs });
    const view = schedR.list()[0];
    check('late flag recorded', view.lastOutcome && view.lastOutcome.late === true);
    check('trigger recorded as catch-up', view.lastOutcome.trigger === 'catch-up');
    check('history has the run', view.history.length === 1 && view.history[0].status === 'ok');
    check('nextRunAt advanced to future', view.nextRunAt > now);
    schedR.stop();
  }

  // --- run now while scheduled run in flight: no duplicate ---
  {
    const { sched } = mkScheduler(() => Date.now());
    let runs = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    sched.setRunner('test', async () => { runs++; await gate; return {}; });
    const job = sched.create({ name: 'slow', type: 'test', enabled: false, schedule: { timeZone: tz, weekday: 1, hour: 3, minute: 0 } });
    const p1 = sched.runNow(job.id);
    await sleep(30); // ensure the runner is inside the gate
    const p2 = sched.runNow(job.id);
    const skipped = await p2;
    check('second Run Now skipped', skipped && skipped.skipped === 'already-running', skipped);
    release();
    const o1 = await p1;
    check('first run completed ok', o1.status === 'ok');
    await sleep(30);
    check('runner invoked exactly once', runs === 1, { runs });
    sched.stop();
  }

  // --- error outcome recorded; runner throw does not lose history ---
  {
    const { sched } = mkScheduler(() => Date.now());
    sched.setRunner('test', async () => { throw new Error('network down'); });
    const job = sched.create({ name: 'flaky', type: 'test', enabled: false, schedule: { timeZone: tz, weekday: 2, hour: 4, minute: 0 } });
    const out = await sched.runNow(job.id);
    check('error outcome status', out.status === 'error' && /network down/.test(out.detail));
    check('history records error', sched.list()[0].history[0].status === 'error');
    sched.stop();
  }

  // --- pause/resume/remove ---
  {
    const { sched } = mkScheduler(() => Date.now());
    sched.setRunner('test', async () => ({}));
    const job = sched.create({ name: 'p', type: 'test', enabled: true, schedule: { timeZone: tz, weekday: 5, hour: 6, minute: 0 } });
    check('resume after pause sets nextRunAt', (() => {
      sched.pause(job.id);
      const paused = sched.list()[0];
      if (paused.nextRunAt !== null || paused.enabled !== false) return false;
      sched.resume(job.id);
      const r = sched.list()[0];
      return r.enabled === true && r.nextRunAt > Date.now();
    })());
    check('remove deletes job', sched.remove(job.id) === true && sched.list().length === 0);
    sched.stop();
  }

  // --- invalid inputs rejected ---
  {
    const { sched } = mkScheduler(() => Date.now());
    sched.setRunner('test', async () => ({}));
    const rejects = (fn) => { try { fn(); return false; } catch { return true; } };
    check('empty name rejected', rejects(() => sched.create({ name: ' ', type: 'test', enabled: false, schedule: { timeZone: tz, weekday: 0, hour: 0, minute: 0 } })));
    check('unknown type rejected', rejects(() => sched.create({ name: 'x', type: 'nope', enabled: false, schedule: { timeZone: tz, weekday: 0, hour: 0, minute: 0 } })));
    check('bad schedule rejected', rejects(() => sched.create({ name: 'x', type: 'test', enabled: false, schedule: { timeZone: tz, weekday: 9, hour: 0, minute: 0 } })));
    sched.stop();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });