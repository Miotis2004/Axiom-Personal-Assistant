/**
 * ArxivService — official arXiv API queries + dedupe + review-queue writing
 * for the dissertation literature watch.
 *
 * Pure Node module (fetch is injectable) so it can be unit-tested without
 * network access. Design rules from the milestone:
 *   - Official API only: https://export.arxiv.org/api/query
 *   - Rate-limit respect: at least MIN_GAP_MS between consecutive requests.
 *   - Dedupe by CANONICAL arXiv id (version suffix stripped) across
 *     queries, runs, retries and restarts.
 *   - Checkpoint policy: a run queries ALL queries first; only if every
 *     query succeeds does it touch job.state. A failed run therefore
 *     preserves the last successful checkpoint exactly.
 *   - The queue entry needs no Strata/LLM: a relevance sentence is picked
 *     deterministically from the abstract (keyword-preferred sentence).
 */

'use strict';

const ARXIV_ENDPOINT = 'https://export.arxiv.org/api/query';
const MIN_GAP_MS = 3000; // arXiv asks for >= 3s between API calls
const MAX_RESULTS_PER_QUERY = 25;

// ==================== pure helpers ====================

/** "http://arxiv.org/abs/2401.12345v3" -> "2401.12345"; passes ids through. */
function canonicalId(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/((?:\d{4}\.\d{4,5})(?:v\d+)?|(?:[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?)/i);
  if (!m) return null;
  return m[1].replace(/v\d+$/i, '').toLowerCase();
}

/** Decode the handful of entities that appear in arXiv Atom feeds. */
function decodeEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

/** Collapse whitespace and drop the Atom title/summary line-wrap noise. */
function cleanText(s) {
  return decodeEntities(s).replace(/\s+/g, ' ').trim();
}

/**
 * Parse an arXiv Atom feed into plain objects. Regex-based on purpose:
 * no XML dependency, and the feed shape is stable and simple.
 * @returns {{totalResults: number, entries: Array}}
 */
function parseAtom(xml) {
  const text = String(xml || '');
  const totalMatch = text.match(/<opensearch:totalResults[^>]*>(\d+)<\/opensearch:totalResults>/);
  const entries = [];
  const entryRe = /<entry>([\s\S]*?)<\/entry>/g;
  let m;
  while ((m = entryRe.exec(text)) !== null) {
    const e = m[1];
    const pick = (re) => {
      const mm = e.match(re);
      return mm ? cleanText(mm[1]) : '';
    };
    const id = pick(/<id>([\s\S]*?)<\/id>/);
    const title = pick(/<title>([\s\S]*?)<\/title>/);
    const summary = pick(/<summary>([\s\S]*?)<\/summary>/);
    const published = pick(/<published>([\s\S]*?)<\/published>/);
    const updated = pick(/<updated>([\s\S]*?)<\/updated>/);
    const authors = [];
    const authorRe = /<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/g;
    let am;
    while ((am = authorRe.exec(e)) !== null) authors.push(cleanText(am[1]));
    if (!id || !title) continue;
    const cid = canonicalId(id);
    if (!cid) continue;
    entries.push({ id: cid, link: id, title, summary, published, updated, authors });
  }
  return { totalResults: totalMatch ? Number(totalMatch[1]) : entries.length, entries };
}

/** Build the official API URL for one query. */
function buildQueryUrl(searchQuery, maxResults = MAX_RESULTS_PER_QUERY) {
  const p = new URLSearchParams({
    search_query: searchQuery,
    start: '0',
    max_results: String(Math.min(Math.max(maxResults, 1), 100)),
    sortBy: 'submittedDate',
    sortOrder: 'descending'
  });
  return `${ARXIV_ENDPOINT}?${p.toString()}`;
}

/** Split abstract into sentences (keeps abbreviations like "et al." intact). */
function splitSentences(text) {
  return String(text || '')
    .split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Pick a relevance sentence from the abstract without any LLM:
 * prefer sentences containing watch keywords, else the first sentence.
 */
function relevanceSentence(entry, keywords = []) {
  const sentences = splitSentences(entry.summary);
  if (sentences.length === 0) return 'No abstract available.';
  const lower = keywords.map((k) => String(k).toLowerCase()).filter(Boolean);
  for (const kw of lower) {
    const hit = sentences.find((s) => s.toLowerCase().includes(kw));
    if (hit) return hit.length > 300 ? hit.slice(0, 297) + '…' : hit;
  }
  const first = sentences[0];
  return first.length > 300 ? first.slice(0, 297) + '…' : first;
}

/** Format one queue entry as Markdown for the review queue file. */
function formatQueueEntry(entry, { queryName, relevance, fetchedAt }) {
  const authors = entry.authors.length > 6
    ? entry.authors.slice(0, 6).join(', ') + ', et al.'
    : entry.authors.join(', ') || '(authors unknown)';
  const date = (entry.published || entry.updated || '').slice(0, 10) || 'unknown date';
  return [
    `## ${entry.title}`,
    '',
    `- **Authors:** ${authors}`,
    `- **Published:** ${date}`,
    `- **arXiv:** [${entry.id}](${entry.link})`,
    `- **Found by query:** ${queryName}`,
    `- **Why it may matter:** ${relevance}`,
    `- **Added:** ${fetchedAt}`,
    '',
    '_Reviewed: ☐ '
  ].join('\n');
}

// ==================== service ====================

class ArxivService {
  /**
   * @param {object} opts
   * @param {function} [opts.fetchImpl]  (url) => Promise<{ok, status, text()}>
   * @param {number} [opts.minGapMs]     enforced spacing between requests
   * @param {function} [opts.now]        () => epoch ms
   */
  constructor({ fetchImpl = null, minGapMs = MIN_GAP_MS, now = () => Date.now() } = {}) {
    this.fetchImpl = fetchImpl || ((url) => fetch(url).then(async (r) => ({
      ok: r.ok, status: r.status, text: () => r.text()
    })));
    this.minGapMs = minGapMs;
    this.now = now;
    this._lastRequestAt = 0;
  }

  /** Query arXiv for one search_query string. Throws on failure. */
  async search(searchQuery, maxResults = MAX_RESULTS_PER_QUERY) {
    const wait = this._lastRequestAt + this.minGapMs - this.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this._lastRequestAt = this.now();
    const url = buildQueryUrl(searchQuery, maxResults);
    const res = await this.fetchImpl(url);
    if (!res || !res.ok) {
      throw new Error(`arXiv API request failed (HTTP ${res ? res.status : 'no response'}).`);
    }
    const body = await res.text();
    // arXiv occasionally returns 200 with an error document; treat a feed
    // with no <entry> and no totalResults as a failure so the checkpoint
    // is preserved.
    if (!/<opensearch:totalResults/.test(body) && !/<entry>/.test(body)) {
      throw new Error('arXiv API returned an unexpected response.');
    }
    return parseAtom(body);
  }

  /**
   * Run one literature-watch job: query every configured query, then
   * (ONLY if all succeed) compute new papers, append them to the review
   * queue and commit the checkpoint. On any failure the caller's job.state
   * is untouched — the last successful checkpoint survives.
   *
   * @param {object} job    scheduler job ({ state: {seenIds, lastCheckpointAt}, config })
   * @param {object} deps
   * @param {object} deps.workspaceService  AXIOM WorkspaceService
   * @param {string} deps.project           project name (e.g. 'Dissertation')
   * @param {string} [deps.queuePath]       relative md path (default below)
   * @returns {{newCount, totalSeen, failed?}} summary stored as job outcome
   */
  async runWatch(job, deps) {
    const { workspaceService } = deps;
    if (!workspaceService) throw new Error('WorkspaceService is required for literature watch.');
    const project = deps.project || 'Dissertation';
    const queuePath = deps.queuePath || 'Literature Watch/review-queue.md';
    const queries = Array.isArray(job.config?.queries) ? job.config.queries : [];
    if (queries.length === 0) throw new Error('No search queries configured for this job.');

    const state = job.state || {};
    const seen = new Set(Array.isArray(state.seenIds) ? state.seenIds : []);
    const keywords = Array.isArray(job.config?.keywords) ? job.config.keywords : [];

    // Phase 1: fetch everything. Any throw here leaves state untouched.
    const fetched = []; // {query, entries}
    for (const q of queries) {
      const name = q.name || q.searchQuery;
      const { entries } = await this.search(q.searchQuery, q.maxResults || MAX_RESULTS_PER_QUERY);
      fetched.push({ name, entries });
    }

    // Phase 2: compute new papers (dedupe across queries + history).
    const batchSeen = new Set();
    const newPapers = [];
    const fetchedAt = new Date(this.now()).toISOString();
    for (const { name, entries } of fetched) {
      for (const entry of entries) {
        if (seen.has(entry.id) || batchSeen.has(entry.id)) continue;
        batchSeen.add(entry.id);
        newPapers.push({
          entry,
          queryName: name,
          relevance: relevanceSentence(entry, keywords)
        });
      }
    }

    // Phase 3: append to the review queue (read-modify-write with
    // expectedRevision so the project's own conflict guard still applies).
    if (newPapers.length > 0) {
      const existing = this._readQueue(workspaceService, project, queuePath);
      const header = existing ? existing.content : this._queueHeader();
      const body = newPapers
        .map((p) => formatQueueEntry(p.entry, { queryName: p.queryName, relevance: p.relevance, fetchedAt }))
        .join('\n\n');
      const next = `${header}\n\n${body}\n`;
      this._writeQueue(workspaceService, project, queuePath, next, existing ? existing.revision : null);
    }

    // Phase 4: commit checkpoint — everything above succeeded.
    const merged = Array.from(new Set([...(Array.isArray(state.seenIds) ? state.seenIds : []), ...batchSeen]));
    job.state = {
      seenIds: this.capSeen(merged),
      lastCheckpointAt: fetchedAt,
      lastRunSummary: { newCount: newPapers.length, totalSeen: merged.length, at: fetchedAt }
    };
    return { newCount: newPapers.length, totalSeen: merged.length, checkpoint: fetchedAt };
  }

  capSeen(ids) {
    return ids.length > 4000 ? ids.slice(ids.length - 4000) : ids;
  }

  _readQueue(ws, project, queuePath) {
    try {
      const r = ws.readFile(project, queuePath);
      return { content: r.content, revision: r.revision };
    } catch (e) {
      if (/not found|no such file|ENOENT/i.test(e.message || '')) return null;
      throw e;
    }
  }

  _writeQueue(ws, project, queuePath, content, expectedRevision) {
    const res = ws.writeFile(project, queuePath, content, {
      expectedRevision: expectedRevision === null ? undefined : expectedRevision
    });
    if (res && res.conflict) {
      throw new Error('Review queue changed since it was read — retry the run.');
    }
    if (!res || !res.ok) throw new Error('Could not write the review queue file.');
    return res;
  }

  _queueHeader() {
    return [
      '# Dissertation Literature Watch — Review Queue',
      '',
      'Papers found by the weekly arXiv watch. Newest entries are appended',
      'at the bottom. Tick "Reviewed" when you have looked at a paper.',
      ''
    ].join('\n');
  }
}

module.exports = {
  ArxivService,
  canonicalId,
  parseAtom,
  buildQueryUrl,
  relevanceSentence,
  formatQueueEntry,
  splitSentences,
  cleanText,
  decodeEntities,
  ARXIV_ENDPOINT,
  MIN_GAP_MS,
  MAX_RESULTS_PER_QUERY
};