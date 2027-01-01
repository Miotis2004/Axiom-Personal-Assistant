/**
 * SchedulerService — persistent scheduled jobs for AXIOM Desktop.
 *
 * Pure Node module (no Electron imports): the app injects a dataDir and a
 * runner per job type; tests inject a temp dir and stub runners.
 *
 * Persistence: <dataDir>/jobs.json holds the full job list — schedule
 * (named timezone + weekday + wall-clock time), enabled state, nextRunAt,
 * lastRunAt, lastOutcome, a bounded history, and an opaque per-job `state`
 * object (used e.g. by the arXiv watch for dedupe checkpoints).
 *
 * Semantics required by the milestone:
 *   - Jobs run while AXIOM is open (or in the tray — the main process lives
 *     in both cases). There is no OS-level scheduling.
 *   - On start() the service catches up: any enabled job whose nextRunAt is
 *     in the past (app was fully closed) runs ONCE, flagged late.
 *   - Scheduled runs and "Run Now" can never duplicate work: a per-job
 *     in-flight set makes the second caller a no-op ("already-running").
 *   - Daylight saving is handled by schedule-time.js (wall-clock targets
 *     resolved against the zone's real offsets; skipped times simply don't
 *     fire that day).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { nextOccurrence, validateSchedule, describeSchedule } = require('./schedule-time');

const HISTORY_LIMIT = 20;
const SEEN_IDS_CAP = 4000; // safety cap for per-job state growth (arXiv dedupe)

class SchedulerService {
  /**
   * @param {object} opts
   * @param {string} opts.dataDir        directory holding jobs.json
   * @param {function} [opts.now]        () => epoch ms (injectable for tests)
   * @param {number} [opts.tickMs]       scheduler tick interval
   * @param {number} [opts.graceMs]      how far past a missed run still counts as "late catch-up"
   * @param {function} [opts.onChange]   called after every persist (UI refresh hook)
   */
  constructor({ dataDir, now = () => Date.now(), tickMs = 30000, graceMs = 120000, onChange = null }) {
    this.dataDir = dataDir;
    this.now = now;
    this.tickMs = tickMs;
    this.graceMs = graceMs;
    this.onChange = onChange;
    this.jobsFile = path.join(dataDir, 'jobs.json');
    this.runners = new Map();   // job type => async (job) => result
    this._running = new Set();  // job ids currently executing (dedupe guard)
    this._timer = null;
    this.jobs = this._load();
  }

  // ==================== persistence ====================

  _load() {
    try {
      if (fs.existsSync(this.jobsFile)) {
        const data = JSON.parse(fs.readFileSync(this.jobsFile, 'utf8'));
        if (Array.isArray(data.jobs)) return data.jobs;
      }
    } catch (e) {
      console.error('Scheduler: could not load jobs.json, starting fresh:', e.message);
    }
    return [];
  }

  _save() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.jobsFile, JSON.stringify({ version: 1, jobs: this.jobs }, null, 2), 'utf8');
      return true;
    } catch (e) {
      console.error('Scheduler: could not save jobs.json:', e.message);
      return false;
    }
  }

  // ==================== job management ====================

  list() {
    return this.jobs.map((j) => this._view(j));
  }

  _view(job) {
    return {
      id: job.id,
      name: job.name,
      type: job.type,
      enabled: job.enabled,
      schedule: { ...job.schedule },
      scheduleText: describeSchedule(job.schedule),
      nextRunAt: job.enabled ? job.nextRunAt : null,
      lastRunAt: job.lastRunAt,
      lastOutcome: job.lastOutcome,
      history: (job.history || []).slice(0, HISTORY_LIMIT),
      createdAt: job.createdAt,
      // Runners and UI may read job.state (e.g. arXiv seenIds count); the
      // view exposes only a shallow summary so callers cannot mutate it.
      stateSummary: job.type === 'arxiv-watch'
        ? { seenCount: Array.isArray(job.state?.seenIds) ? job.state.seenIds.length : 0,
            lastCheckpointAt: job.state?.lastCheckpointAt || null }
        : null,
      // Shallow, read-only view of watch queries so the Jobs panel can offer
      // "Open in Scholar" / queue actions without touching job internals.
      queries: job.type === 'arxiv-watch' && Array.isArray(job.config?.queries)
        ? job.config.queries.map((q) => ({ name: String(q.name || ''), searchQuery: String(q.searchQuery || '') }))
        : null
    };
  }

  get(id) {
    return this.jobs.find((j) => j.id === id) || null;
  }

  /**
   * Create a job. `schedule` is validated immediately; when the job starts
   * enabled, nextRunAt is computed from now.
   */
  create(spec) {
    const name = String(spec.name || '').trim();
    if (!name) throw new Error('Job name is required.');
    if (name.length > 120) throw new Error('Job name is too long (max 120 characters).');
    if (!this.runners.has(spec.type)) {
      throw new Error(`Unknown job type: ${spec.type}`);
    }
    validateSchedule(spec.schedule);
    const job = {
      id: crypto.randomBytes(8).toString('hex'),
      name,
      type: spec.type,
      enabled: !!spec.enabled,
      schedule: {
        timeZone: String(spec.schedule.timeZone).trim(),
        weekday: spec.schedule.weekday,
        hour: spec.schedule.hour,
        minute: spec.schedule.minute
      },
      config: spec.config && typeof spec.config === 'object' ? spec.config : {},
      nextRunAt: this.now() + 60000, // placeholder; recomputed below
      lastRunAt: null,
      lastOutcome: null,
      history: [],
      state: spec.state && typeof spec.state === 'object' ? spec.state : {},
      createdAt: new Date(this.now()).toISOString()
    };
    if (job.enabled) {
      job.nextRunAt = nextOccurrence(job.schedule, this.now()) ?? this.now();
    } else {
      job.nextRunAt = null;
    }
    this.jobs.push(job);
    this._save();
    if (this.onChange) this.onChange();
    return this._view(job);
  }

  update(id, patch) {
    const job = this.get(id);
    if (!job) throw new Error('Job not found.');
    if (patch.name !== undefined) {
      const name = String(patch.name).trim();
      if (!name) throw new Error('Job name cannot be empty.');
      job.name = name;
    }
    if (patch.config !== undefined && patch.config && typeof patch.config === 'object') {
      job.config = { ...job.config, ...patch.config };
    }
    if (patch.schedule !== undefined) {
      const merged = { ...job.schedule, ...patch.schedule };
      validateSchedule(merged);
      job.schedule = merged;
      if (job.enabled) job.nextRunAt = nextOccurrence(job.schedule, this.now()) ?? this.now();
    }
    this._save();
    if (this.onChange) this.onChange();
    return this._view(job);
  }

  pause(id) {
    const job = this.get(id);
    if (!job) throw new Error('Job not found.');
    job.enabled = false;
    job.nextRunAt = null;
    this._save();
    if (this.onChange) this.onChange();
    return this._view(job);
  }

  resume(id) {
    const job = this.get(id);
    if (!job) throw new Error('Job not found.');
    job.enabled = true;
    job.nextRunAt = nextOccurrence(job.schedule, this.now()) ?? this.now();
    this._save();
    if (this.onChange) this.onChange();
    return this._view(job);
  }

  remove(id) {
    const idx = this.jobs.findIndex((j) => j.id === id);
    if (idx === -1) throw new Error('Job not found.');
    this.jobs.splice(idx, 1);
    this._save();
    if (this.onChange) this.onChange();
    return true;
  }

  setRunner(type, fn) {
    if (typeof fn !== 'function') throw new Error('Runner must be a function.');
    this.runners.set(type, fn);
  }

  // ==================== execution ====================

  /**
   * Manual trigger from the Jobs panel. Returns the outcome, or a
   * skip marker when the job is already running (scheduled run in flight).
   */
  async runNow(id) {
    const job = this.get(id);
    if (!job) throw new Error('Job not found.');
    if (this._running.has(job.id)) {
      return { skipped: 'already-running', message: `"${job.name}" is already running — try again when it finishes.` };
    }
    return this._run(job, { late: false, trigger: 'manual' });
  }

  /** Start the scheduler: catch up missed runs once, then tick. */
  start() {
    this.catchUp(); // synchronous bookkeeping; runs are async
    if (this._timer) clearInterval(this._timer);
    this._timer = setInterval(() => this.tick(), this.tickMs);
    if (this._timer.unref) this._timer.unref();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  /**
   * Catch-up on launch: every enabled job whose nextRunAt is in the past
   * runs exactly once, flagged late. Called from start(); exposed for tests.
   */
  catchUp() {
    const now = this.now();
    for (const job of this.jobs) {
      if (!job.enabled || job.nextRunAt == null) continue;
      if (job.nextRunAt <= now) {
        // One catch-up run per missed occurrence (the run advances
        // nextRunAt, so a single start() can never fire the same slot
        // twice even if catchUp/tick overlap).
        void this._run(job, { late: true, trigger: 'catch-up' });
      }
    }
  }

  /** Periodic tick: run anything whose time has come. */
  tick() {
    const now = this.now();
    for (const job of this.jobs) {
      if (!job.enabled || job.nextRunAt == null) continue;
      if (job.nextRunAt <= now && !this._running.has(job.id)) {
        const late = now - job.nextRunAt > this.graceMs;
        void this._run(job, { late, trigger: 'scheduled' });
      }
    }
  }

  async _run(job, { late, trigger }) {
    if (this._running.has(job.id)) {
      return { skipped: 'already-running' };
    }
    this._running.add(job.id);
    const startedAt = this.now();
    const runner = this.runners.get(job.type);
    let outcome;
    try {
      if (!runner) throw new Error(`No runner registered for job type "${job.type}".`);
      const result = (await runner(job)) || {};
      outcome = { status: 'ok', detail: result.detail || result.message || null, result };
    } catch (e) {
      outcome = { status: 'error', detail: e.message || String(e) };
    } finally {
      this._running.delete(job.id);
    }

    job.lastRunAt = startedAt;
    job.lastOutcome = {
      ...outcome,
      late: !!late,
      trigger,
      at: new Date(startedAt).toISOString()
    };
    job.history = [
      { at: job.lastOutcome.at, status: outcome.status, late: !!late, trigger, detail: outcome.detail || null },
      ...(job.history || [])
    ].slice(0, HISTORY_LIMIT);
    // Advance to the next occurrence strictly after this run started, so a
    // long run cannot cause the same slot to fire again.
    if (job.enabled) {
      job.nextRunAt = nextOccurrence(job.schedule, Math.max(this.now(), startedAt)) ?? this.now();
    }
    this._save();
    if (this.onChange) this.onChange();
    return job.lastOutcome;
  }

  /** Cap on per-job state growth (arXiv seenIds). Called by runners. */
  static capSeenIds(ids, cap = SEEN_IDS_CAP) {
    if (!Array.isArray(ids)) return [];
    return ids.length > cap ? ids.slice(ids.length - cap) : ids;
  }
}

module.exports = SchedulerService;
module.exports.HISTORY_LIMIT = HISTORY_LIMIT;
module.exports.SEEN_IDS_CAP = SEEN_IDS_CAP;