import React, { useState, useEffect, useCallback, useRef } from 'react';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function fmtWhen(ms) {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  } catch (_) {
    return String(ms);
  }
}

/**
 * Jobs panel — persistent scheduled jobs (create / pause / resume / run now /
 * history) plus the dissertation literature-watch setup flow:
 *
 *  1. Editable query preview (two proposed arXiv queries, editable).
 *  2. Ambiguous speech-transcribed terms are flagged for review before saving.
 *  3. "Check against arXiv" dry-runs a query (rate-limited, read-only).
 *  4. Time selector (weekday/hour/minute in the system timezone) — the job
 *     runs weekly and catches up once, flagged late, if the app was closed.
 *  5. New papers land in the Dissertation review queue; "Open in Scholar"
 *     hands the reviewed query to Google Scholar for manual alert setup.
 */
function JobsPanel({ isOpen, onClose }) {
  const panelRef = useRef(null);
  const [jobs, setJobs] = useState([]);
  const [status, setStatus] = useState(null); // {kind, text}
  const [busyJobId, setBusyJobId] = useState(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState(null);
  const [expandedHistory, setExpandedHistory] = useState(null);

  // --- watch setup form -------------------------------------------------
  const [preview, setPreview] = useState(null); // {queries:[{name,searchQuery,flags}], defaultSchedule}
  const [queries, setQueries] = useState([]);   // editable copy
  const [schedule, setSchedule] = useState(null); // {timeZone, weekday, hour, minute}
  const [enabled, setEnabled] = useState(true);
  const [creating, setCreating] = useState(false);
  const [needsReview, setNeedsReview] = useState(null); // flags array when gated
  const [testResults, setTestResults] = useState({}); // index -> {loading, data|error}
  const [resolvedTerms, setResolvedTerms] = useState({}); // "qi:term" -> decision

  // --- queue viewer + scholar -------------------------------------------
  const [queue, setQueue] = useState(null); // {exists, content} | null
  const [scholarInfo, setScholarInfo] = useState(null); // {url, instructions}

  const reloadJobs = useCallback(async () => {
    if (!window.electronAPI?.jobs) return;
    const res = await window.electronAPI.jobs.list();
    if (res.success) setJobs(res.jobs || []);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    reloadJobs();
    const unsub = window.electronAPI?.onJobsUpdated?.((list) => setJobs(list || []));
    return () => { if (typeof unsub === 'function') unsub(); };
  }, [isOpen, reloadJobs]);

  // Load the proposed queries + default schedule the first time the panel opens.
  useEffect(() => {
    if (!isOpen || preview) return;
    window.electronAPI?.watchPreview?.().then((res) => {
      if (res.success) {
        setPreview(res);
        setQueries(res.queries.map((q) => ({ name: q.name, searchQuery: q.searchQuery })));
        setSchedule(res.defaultSchedule);
      }
    }).catch(() => {});
  }, [isOpen, preview]);

  useEffect(() => {
    if (isOpen) panelRef.current?.focus({ preventScroll: true });
  }, [isOpen]);

  if (!isOpen) return null;

  const flash = (kind, text) => {
    setStatus({ kind, text });
    setTimeout(() => setStatus((s) => (s && s.text === text ? null : s)), 6000);
  };

  // --- job actions -------------------------------------------------------
  const runNow = async (job) => {
    setBusyJobId(job.id);
    try {
      const res = await window.electronAPI.jobs.runNow(job.id);
      if (!res.success) flash('error', res.error);
      else if (res.outcome && res.outcome.skipped) flash('info', `“${job.name}” is already running — no duplicate work started.`);
      else { reloadJobs(); flash('ok', `“${job.name}” finished.`); }
    } finally {
      setBusyJobId(null);
    }
  };

  const togglePause = async (job) => {
    const res = job.enabled
      ? await window.electronAPI.jobs.pause(job.id)
      : await window.electronAPI.jobs.resume(job.id);
    if (!res.success) flash('error', res.error);
  };

  const removeJob = async (job) => {
    const res = await window.electronAPI.jobs.remove(job.id);
    setConfirmRemoveId(null);
    if (!res.success) flash('error', res.error);
  };

  // --- watch form --------------------------------------------------------
  const setQueryField = (i, field, value) => {
    setQueries((qs) => qs.map((q, idx) => (idx === i ? { ...q, [field]: value } : q)));
  };

  const addQuery = () => setQueries((qs) => [...qs, { name: `Query ${qs.length + 1}`, searchQuery: '' }]);
  const removeQuery = (i) => setQueries((qs) => qs.filter((_, idx) => idx !== i));

  const currentFlags = (preview && preview.queries)
    ? preview.queries.flatMap((q, i) => (q.flags || []).map((f) => ({ ...f, qi: i })))
    : [];

  const applySuggestion = (qi, term, suggestion) => {
    setQueries((qs) => qs.map((q, idx) => {
      if (idx !== qi) return q;
      const re = new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi');
      return { ...q, searchQuery: q.searchQuery.replace(re, suggestion) };
    }));
    setResolvedTerms((r) => ({ ...r, [`${qi}:${term}`]: 'suggestion' }));
  };

  const keepTerm = (qi, term) => setResolvedTerms((r) => ({ ...r, [`${qi}:${term}`]: 'kept' }));

  const testQuery = async (i) => {
    const q = queries[i];
    if (!q || !q.searchQuery.trim()) return;
    setTestResults((t) => ({ ...t, [i]: { loading: true } }));
    const res = await window.electronAPI.watchTestQuery({ searchQuery: q.searchQuery });
    setTestResults((t) => ({ ...t, [i]: res.success ? { loading: false, data: res } : { loading: false, error: res.error } }));
  };

  const createJob = async (termsConfirmed) => {
    setCreating(true);
    try {
      const res = await window.electronAPI.jobs.create({
        name: 'Dissertation literature watch',
        type: 'arxiv-watch',
        enabled,
        schedule,
        queries: queries.filter((q) => q.searchQuery.trim()),
        termsConfirmed: !!termsConfirmed
      });
      if (res.success) {
        setNeedsReview(null);
        setPreview(null); // reset form for next time
        setTestResults({});
        setResolvedTerms({});
        flash('ok', 'Job saved. It will run on its schedule and catch up once if the app was closed.');
      } else if (res.needsReview) {
        setNeedsReview(res.flags);
      } else {
        flash('error', res.error || 'Could not save the job.');
      }
    } finally {
      setCreating(false);
    }
  };

  const openScholar = async (query) => {
    const res = await window.electronAPI.openInScholar({ query });
    if (res.success) setScholarInfo(res);
    else flash('error', res.error);
  };

  const viewQueue = async () => {
    const res = await window.electronAPI.readWatchQueue();
    if (res.success) setQueue(res);
    else flash('error', res.error);
  };

  const unresolvedFlags = currentFlags.filter((f) => !resolvedTerms[`${f.qi}:${f.term}`]);

  return (
    <aside className="jobs-drawer open" ref={panelRef} tabIndex={-1} aria-label="Jobs panel">
      <div className="drawer-header">
        <h2>🗓 Jobs</h2>
        <button className="close-btn" onClick={onClose} aria-label="Close jobs panel">✕</button>
      </div>

      <div className="jobs-body">
        {status && (
          <div className={`jobs-status jobs-status--${status.kind}`} role="status">
            {status.text}
          </div>
        )}

        {/* ============ Existing jobs ============ */}
        <section className="jobs-section" aria-label="Scheduled jobs">
          <h3>Scheduled jobs</h3>
          {jobs.length === 0 && <p className="jobs-empty">No jobs yet — set up the literature watch below.</p>}
          {jobs.map((job) => (
            <div key={job.id} className={`job-card ${job.enabled ? '' : 'job-card--paused'}`}>
              <div className="job-card-head">
                <strong>{job.name}</strong>
                <span className={`job-badge ${job.enabled ? 'job-badge--on' : ''}`}>
                  {job.enabled ? 'active' : 'paused'}
                </span>
              </div>
              <div className="job-meta">{job.scheduleText}</div>
              <div className="job-meta">
                {job.enabled ? `Next run: ${fmtWhen(job.nextRunAt)}` : 'Paused — no scheduled runs'}
                {job.stateSummary ? ` · ${job.stateSummary.seenCount} papers seen` : ''}
                {job.stateSummary && job.stateSummary.lastCheckpointAt
                  ? ` · last checkpoint ${fmtWhen(job.stateSummary.lastCheckpointAt)}` : ''}
              </div>
              {job.lastOutcome && (
                <div className={`job-outcome job-outcome--${job.lastOutcome.status}`}>
                  {job.lastOutcome.status === 'ok' ? '✓' : '✗'} {fmtWhen(job.lastOutcome.at)}
                  {job.lastOutcome.late ? ' (ran late — catch-up)' : ''}
                  {job.lastOutcome.trigger === 'manual' ? ' (Run now)' : ''}
                  {job.lastOutcome.detail ? ` — ${job.lastOutcome.detail}` : ''}
                </div>
              )}
              <div className="job-actions">
                <button className="ctrl-btn" disabled={busyJobId === job.id} onClick={() => runNow(job)}>
                  {busyJobId === job.id ? 'Running…' : 'Run now'}
                </button>
                <button className="ctrl-btn" onClick={() => togglePause(job)}>
                  {job.enabled ? 'Pause' : 'Resume'}
                </button>
                {confirmRemoveId === job.id ? (
                  <>
                    <button className="ctrl-btn ctrl-btn--danger" onClick={() => removeJob(job)}>Confirm remove</button>
                    <button className="ctrl-btn" onClick={() => setConfirmRemoveId(null)}>Cancel</button>
                  </>
                ) : (
                  <button className="ctrl-btn" onClick={() => setConfirmRemoveId(job.id)}>Remove</button>
                )}
                {job.queries && job.queries.length > 0 && (
                  <button className="ctrl-btn" onClick={() => openScholar(job.queries[0].searchQuery)}
                    title="Open the reviewed query in Google Scholar (manual alerts only)">
                    🎓 Open in Scholar
                  </button>
                )}
                <button className="ctrl-btn" onClick={viewQueue} title="Read the Dissertation review queue">
                  📄 Review queue
                </button>
                <button className="ctrl-btn" onClick={() => setExpandedHistory(expandedHistory === job.id ? null : job.id)}>
                  {expandedHistory === job.id ? 'Hide history' : 'History'}
                </button>
              </div>
              {expandedHistory === job.id && (
                <ul className="job-history">
                  {(job.history || []).length === 0 && <li className="jobs-empty">No runs yet.</li>}
                  {(job.history || []).map((h, i) => (
                    <li key={i} className={`job-outcome job-outcome--${h.status}`}>
                      {fmtWhen(h.at)}{h.late ? ' (late)' : ''}{h.trigger === 'manual' ? ' (manual)' : ''} — {h.detail || h.status}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </section>

        {/* ============ Watch setup ============ */}
        {preview && schedule && (
          <section className="jobs-section" aria-label="Literature watch setup">
            <h3>Dissertation literature watch — setup</h3>
            <p className="jobs-hint">
              Review the proposed arXiv queries, fix anything the speech transcription may have garbled,
              pick a time, then enable the schedule. New papers are appended to the Dissertation review
              queue (title, authors, date, link, relevance sentence). arXiv is queried at most once per
              few seconds and duplicate papers are skipped by canonical arXiv ID.
            </p>

            {queries.map((q, i) => {
              const flags = (preview.queries[i] && preview.queries[i].flags) || [];
              const tr = testResults[i];
              return (
                <div key={i} className="watch-query-card">
                  <div className="watch-query-head">
                    <input className="watch-query-name" value={q.name} aria-label={`Query ${i + 1} name`}
                      onChange={(e) => setQueryField(i, 'name', e.target.value)} />
                    {queries.length > 1 && (
                      <button className="ctrl-btn" onClick={() => removeQuery(i)} aria-label="Remove query">✕</button>
                    )}
                  </div>
                  <textarea
                    className="watch-query-text" rows={3} value={q.searchQuery}
                    aria-label={`Query ${i + 1} arXiv search expression`}
                    onChange={(e) => setQueryField(i, 'searchQuery', e.target.value)}
                  />
                  {flags.length > 0 && (
                    <div className="watch-flags" role="alert">
                      <div className="watch-flags-title">⚠️ Possible transcription issues — review before saving:</div>
                      {flags.map((f, fi) => {
                        const decision = resolvedTerms[`${i}:${f.term}`];
                        return (
                          <div key={fi} className="watch-flag">
                            <span>“{f.term}”</span>
                            {decision === 'suggestion' && <span className="watch-flag-done">→ replaced with “{f.suggestion}”</span>}
                            {decision === 'kept' && <span className="watch-flag-done">→ kept as typed</span>}
                            {!decision && (
                              <>
                                <span className="watch-flag-suggest">closest match: “{f.suggestion}”</span>
                                <button className="ctrl-btn" onClick={() => applySuggestion(i, f.term, f.suggestion)}>Use “{f.suggestion}”</button>
                                <button className="ctrl-btn" onClick={() => keepTerm(i, f.term)}>Keep “{f.term}”</button>
                              </>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <div className="job-actions">
                    <button className="ctrl-btn" disabled={tr && tr.loading} onClick={() => testQuery(i)}>
                      {tr && tr.loading ? 'Checking arXiv…' : 'Check against arXiv'}
                    </button>
                  </div>
                  {tr && tr.error && <div className="jobs-status jobs-status--error">arXiv check failed: {tr.error}</div>}
                  {tr && tr.data && (
                    <div className="watch-test-results">
                      <div>{tr.data.totalResults} total matches — first results:</div>
                      <ul>
                        {tr.data.entries.map((e, ei) => (
                          <li key={ei}>
                            <a href={e.link} onClick={(ev) => { ev.preventDefault(); window.electronAPI?.browser?.open(e.link); }}>{e.title}</a>
                            <span className="job-meta"> ({(e.published || '').slice(0, 10)})</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              );
            })}

            <div className="job-actions">
              <button className="ctrl-btn" onClick={addQuery}>+ Add query</button>
            </div>

            <div className="watch-schedule-row">
              <label>
                Day:{' '}
                <select value={schedule.weekday} onChange={(e) => setSchedule({ ...schedule, weekday: Number(e.target.value) })}>
                  {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
                </select>
              </label>
              <label>
                Time:{' '}
                <select value={schedule.hour} onChange={(e) => setSchedule({ ...schedule, hour: Number(e.target.value) })}>
                  {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, '0')}</option>)}
                </select>
                :
                <select value={schedule.minute} onChange={(e) => setSchedule({ ...schedule, minute: Number(e.target.value) })}>
                  {[0, 5, 10, 15, 20, 30, 45].map((m) => <option key={m} value={m}>{String(m).padStart(2, '0')}</option>)}
                </select>
              </label>
              <label>
                Timezone:{' '}
                <select value={schedule.timeZone} onChange={(e) => setSchedule({ ...schedule, timeZone: e.target.value })}>
                  {[schedule.timeZone, ...(Intl.supportedValuesOf ? Intl.supportedValuesOf('timeZone') : [])]
                    .filter((v, i, a) => a.indexOf(v) === i)
                    .map((tz) => <option key={tz} value={tz}>{tz}</option>)}
                </select>
              </label>
              <label>
                <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enable schedule
              </label>
            </div>

            {needsReview && (
              <div className="watch-review-gate" role="alert">
                <div className="watch-flags-title">
                  These terms still look like possible transcription errors — confirm they are intentional:
                </div>
                <ul>
                  {needsReview.map((f, i) => <li key={i}>“{f.term}” (closest: “{f.suggestion}”)</li>)}
                </ul>
                <div className="job-actions">
                  <button className="ctrl-btn" disabled={creating} onClick={() => createJob(true)}>
                    I reviewed them — save the job
                  </button>
                  <button className="ctrl-btn" onClick={() => setNeedsReview(null)}>Go back and fix</button>
                </div>
              </div>
            )}

            <div className="job-actions">
              <button className="ctrl-btn ctrl-btn--primary" disabled={creating || queries.every((q) => !q.searchQuery.trim())}
                onClick={() => createJob(false)}>
                {creating ? 'Saving…' : 'Save literature watch job'}
              </button>
              {unresolvedFlags.length > 0 && (
                <span className="jobs-hint">{unresolvedFlags.length} flagged term(s) still unresolved — saving will ask you to confirm them.</span>
              )}
            </div>
          </section>
        )}

        {/* ============ Queue viewer ============ */}
        {queue && (
          <section className="jobs-section" aria-label="Review queue">
            <h3>Dissertation review queue</h3>
            {queue.exists ? (
              <>
                <pre className="queue-view">{queue.content}</pre>
                <div className="job-actions">
                  <button className="ctrl-btn" onClick={() => window.electronAPI.workspace.openFile('Dissertation/Literature Watch/review-queue.md')}>
                    Open file
                  </button>
                  <button className="ctrl-btn" onClick={() => setQueue(null)}>Close</button>
                </div>
              </>
            ) : (
              <p className="jobs-empty">
                The queue file does not exist yet — it is created on the first successful watch run.
              </p>
            )}
          </section>
        )}

        {/* ============ Scholar instructions ============ */}
        {scholarInfo && (
          <section className="jobs-section" aria-label="Google Scholar">
            <h3>Google Scholar</h3>
            <p className="job-meta">Opened: <a href={scholarInfo.url} onClick={(e) => e.preventDefault()}>{scholarInfo.url}</a></p>
            <pre className="queue-view">{scholarInfo.instructions}</pre>
            <div className="job-actions">
              <button className="ctrl-btn" onClick={() => setScholarInfo(null)}>Close</button>
            </div>
          </section>
        )}
      </div>
    </aside>
  );
}

export default JobsPanel;