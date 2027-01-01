/**
 * query-preview — the dissertation literature watch's proposed queries and
 * the "ambiguous speech-transcribed term" review gate.
 *
 * Pure module (no Electron imports). Two responsibilities:
 *
 *  1. DEFAULT_QUERIES: separate proposed queries for
 *     (a) rare traffic incident forecasting in multimodal urban data and
 *     (b) related neuro-symbolic / hybrid symbolic AI methods.
 *     The user can edit both before enabling the weekly schedule.
 *
 *  2. flagAmbiguousTerms(): vocabulary dictation and speech transcription
 *     regularly produce near-miss words ("trafic", "fourcasting"). Any
 *     query token that is NOT a known domain term but sits within a small
 *     edit distance of one is surfaced for review BEFORE the job is saved —
 *     the UI shows the suggestion and requires confirmation.
 */

'use strict';

// Domain vocabulary for the two watch topics. Tokens in this list are
// never flagged.
const DOMAIN_VOCABULARY = [
  // traffic / urban domain
  'traffic', 'incident', 'incidents', 'forecasting', 'forecast', 'prediction',
  'multimodal', 'urban', 'sensor', 'sensors', 'sensing', 'data', 'fusion', 'graph',
  'graphs', 'network', 'networks', 'spatiotemporal', 'temporal', 'anomaly',
  'detection', 'congestion', 'accident', 'accidents', 'crash', 'crashes',
  'rare', 'event', 'events', 'deep', 'learning', 'neural', 'model', 'models',
  'transformer', 'attention', 'city', 'cities', 'mobility', 'transportation',
  'road', 'roads', 'highway', 'freeway', 'vision', 'language', 'text',
  // neuro-symbolic domain
  'neuro', 'symbolic', 'symbol', 'hybrid', 'reasoning', 'knowledge',
  'grammar', 'logic', 'neural-symbolic', 'neuro-symbolic', 'symbolic-ai', 'integration',
  'grounding', 'interpretability', 'explainable', 'rules', 'rule',
  'inductive', 'deductive', 'abstract', 'representation', 'semantic',
  'neurosymbolic', 'world', 'models', 'planning', 'reinforcement',
  // arXiv query syntax + common words that are never "ambiguous"
  'all', 'ti', 'abs', 'au', 'cat', 'and', 'or', 'andnot'
];

const SYNTAX_WORDS = new Set([
  'and', 'or', 'andnot', 'to', 'of', 'the', 'a', 'an', 'in', 'on', 'for',
  'with', 'from', 'by', 'via', 'using'
]);

function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function maxDistanceFor(token) {
  // Longer tokens tolerate one extra edit; short ones must be exact-ish.
  return token.length >= 8 ? 2 : 1;
}

/**
 * Scan query text for tokens that look like speech-transcription errors.
 * @param {string} text  raw query text (phrases, field syntax included)
 * @param {string[]} [vocabulary]
 * @returns {Array<{term: string, suggestion: string, distance: number}>}
 */
function flagAmbiguousTerms(text, vocabulary = DOMAIN_VOCABULARY) {
  const vocab = new Set(vocabulary.map((w) => w.toLowerCase()));
  const flags = [];
  const seen = new Set();
  // Tokens: word-ish runs inside or outside quotes.
  const tokenRe = /[A-Za-z][A-Za-z-]{3,}/g;
  let m;
  const lower = String(text || '').toLowerCase();
  while ((m = tokenRe.exec(lower)) !== null) {
    const token = m[0];
    if (vocab.has(token)) continue;
    if (SYNTAX_WORDS.has(token)) continue;
    if (seen.has(token)) continue;
    let best = null;
    for (const word of vocab) {
      if (Math.abs(word.length - token.length) > maxDistanceFor(token)) continue;
      const d = levenshtein(token, word);
      if (d <= maxDistanceFor(token) && (!best || d < best.distance)) {
        best = { term: token, suggestion: word, distance: d };
      }
    }
    if (best) {
      seen.add(token);
      flags.push(best);
    }
  }
  return flags;
}

// ==================== proposed default queries ====================

const DEFAULT_QUERIES = [
  {
    name: 'Rare traffic incident forecasting (multimodal urban data)',
    searchQuery:
      '(all:"traffic incident" OR all:"incident forecasting" OR all:"incident prediction") ' +
      'AND (all:"multimodal" OR all:"urban sensing" OR all:"urban data")',
    keywords: ['traffic', 'incident', 'forecast', 'multimodal', 'urban']
  },
  {
    name: 'Neuro-symbolic / hybrid symbolic AI methods',
    searchQuery:
      '(all:"neuro-symbolic" OR all:"neurosymbolic" OR all:"neural-symbolic") ' +
      'AND (all:"reasoning" OR all:"symbolic AI" OR all:"knowledge")',
    keywords: ['neuro-symbolic', 'symbolic', 'reasoning', 'hybrid']
  }
];

/**
 * Build the watch-job config from user-edited queries. Each query must have
 * a non-empty searchQuery; names default to the topic label.
 */
function buildWatchConfig(queries) {
  if (!Array.isArray(queries) || queries.length === 0) {
    throw new Error('At least one search query is required.');
  }
  const out = [];
  for (const q of queries) {
    const searchQuery = String(q.searchQuery || '').trim();
    if (!searchQuery) throw new Error('A search query cannot be empty.');
    if (searchQuery.length > 900) throw new Error('Search query is too long (max 900 characters).');
    out.push({
      name: String(q.name || '').trim() || 'Custom query',
      searchQuery,
      keywords: Array.isArray(q.keywords) ? q.keywords.map(String) : []
    });
  }
  return { queries: out };
}

module.exports = {
  DOMAIN_VOCABULARY,
  flagAmbiguousTerms,
  buildWatchConfig,
  levenshtein,
  DEFAULT_QUERIES
};