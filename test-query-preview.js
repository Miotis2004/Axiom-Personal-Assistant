'use strict';
// Unit tests for query-preview: ambiguous-term flagging + watch config.
const assert = require('assert');
const {
  flagAmbiguousTerms,
  buildWatchConfig,
  levenshtein,
  DEFAULT_QUERIES
} = require('./electron/services/query-preview');

let passed = 0, failed = 0;
function t(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.error(`FAIL  ${name}\n      ${e.message}`); }
}

console.log('query-preview tests');

t('levenshtein basics', () => {
  assert.strictEqual(levenshtein('kitten', 'sitting'), 3);
  assert.strictEqual(levenshtein('traffic', 'traffic'), 0);
  assert.strictEqual(levenshtein('', 'abc'), 3);
});

t('default proposed queries carry no flags (no false positives)', () => {
  for (const q of DEFAULT_QUERIES) {
    const flags = flagAmbiguousTerms(q.searchQuery);
    assert.deepStrictEqual(flags, [], `query "${q.name}" flagged: ${JSON.stringify(flags)}`);
  }
});

t('two distinct default queries are proposed (traffic + neuro-symbolic)', () => {
  assert.strictEqual(DEFAULT_QUERIES.length, 2);
  assert.match(DEFAULT_QUERIES[0].searchQuery, /traffic incident/i);
  assert.match(DEFAULT_QUERIES[0].searchQuery, /multimodal/i);
  assert.match(DEFAULT_QUERIES[1].searchQuery, /neuro-symbolic/i);
});

t('speech-transcription near-misses are flagged with suggestions', () => {
  const f1 = flagAmbiguousTerms('all:"trafic incident"');
  assert.ok(f1.some((f) => f.term === 'trafic' && f.suggestion === 'traffic'), JSON.stringify(f1));
  const f2 = flagAmbiguousTerms('all:"fourcasting models"');
  assert.ok(f2.some((f) => f.term === 'fourcasting' && f.suggestion === 'forecasting'), JSON.stringify(f2));
  const f3 = flagAmbiguousTerms('all:"urban incdent detection"');
  assert.ok(f3.some((f) => f.term === 'incdent' && f.suggestion === 'incident'), JSON.stringify(f3));
});

t('vocabulary and syntax words are never flagged', () => {
  assert.deepStrictEqual(flagAmbiguousTerms('traffic incident forecasting multimodal urban'), []);
  assert.deepStrictEqual(flagAmbiguousTerms('all:"x" AND cat:cs.LG OR abs'), []);
});

t('far-away unknown words are not flagged (no noisy suggestions)', () => {
  assert.deepStrictEqual(flagAmbiguousTerms('quantum entanglement cryptography'), []);
});

t('short tokens (<4 chars) are ignored', () => {
  assert.deepStrictEqual(flagAmbiguousTerms('ab cd ef gh'), []);
});

t('repeated bad token is flagged once', () => {
  const f = flagAmbiguousTerms('trafic and trafic');
  assert.strictEqual(f.filter((x) => x.term === 'trafic').length, 1);
});

t('buildWatchConfig validates and normalizes', () => {
  assert.throws(() => buildWatchConfig([]), /At least one/);
  assert.throws(() => buildWatchConfig([{ name: 'x', searchQuery: '   ' }]), /cannot be empty/);
  assert.throws(() => buildWatchConfig([{ searchQuery: 'q'.repeat(901) }]), /too long/);
  const cfg = buildWatchConfig([{ name: '  My q  ', searchQuery: ' all:"traffic" ' }]);
  assert.strictEqual(cfg.queries[0].name, 'My q');
  assert.strictEqual(cfg.queries[0].searchQuery, 'all:"traffic"');
  const cfg2 = buildWatchConfig([{ searchQuery: 'x' }]);
  assert.strictEqual(cfg2.queries[0].name, 'Custom query');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);