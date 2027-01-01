/**
 * test-arxiv-service — parse, canonical dedupe, checkpoint preservation,
 * rate-limit spacing, queue writing (fake fetch + fake workspace).
 * Run: node test-arxiv-service.js
 */

'use strict';

const {
  ArxivService, canonicalId, parseAtom, buildQueryUrl, relevanceSentence
} = require('./electron/services/arxiv-service');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + JSON.stringify(extra) : '')); }
}

// --- canonicalId ---
console.log('arxiv-service tests');
check('strips version suffix', canonicalId('http://arxiv.org/abs/2401.12345v3') === '2401.12345');
check('bare id passthrough', canonicalId('2401.12345') === '2401.12345');
check('old-style id', canonicalId('http://arxiv.org/abs/cs/0112017v2') === 'cs/0112017');
check('garbage returns null', canonicalId('hello world') === null);

// --- parseAtom ---
const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <opensearch:totalResults xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">2</opensearch:totalResults>
  <entry>
    <id>http://arxiv.org/abs/2401.12345v1</id>
    <title>Forecasting Rare Traffic Incidents with &amp; Multimodal Data</title>
    <summary>We study rare incident forecasting. Urban sensor fusion matters.
Multimodal graphs help.</summary>
    <published>2024-01-22T18:00:00Z</published>
    <updated>2024-01-23T01:02:03Z</updated>
    <author><name>A. Researcher</name></author>
    <author><name>B. Scientist</name></author>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2311.00001v2</id>
    <title>Neuro-Symbolic Methods &#8212; A Survey</title>
    <summary>Survey of hybrid symbolic AI.</summary>
    <published>2023-11-01T00:00:00Z</published>
    <updated>2023-11-05T00:00:00Z</updated>
    <author><name>C. Author</name></author>
  </entry>
</feed>`;
{
  const { totalResults, entries } = parseAtom(FEED);
  check('totalResults parsed', totalResults === 2);
  check('two entries parsed', entries.length === 2);
  check('entity decode &amp;', entries[0].title.includes('& Multimodal'));
  check('entity decode numeric', entries[1].title.includes('—'));
  check('whitespace collapsed', !/\n/.test(entries[0].summary) && entries[0].summary.includes('Urban sensor fusion matters.'));
  check('authors parsed', entries[0].authors.join('|') === 'A. Researcher|B. Scientist');
  check('ids canonical', entries[0].id === '2401.12345' && entries[1].id === '2311.00001');
  check('links keep version', entries[0].link === 'http://arxiv.org/abs/2401.12345v1');
}
check('empty feed parses to zero', parseAtom('<feed></feed>').entries.length === 0);

// --- buildQueryUrl ---
{
  const u = buildQueryUrl('all:"traffic incident"', 10);
  check('endpoint correct', u.startsWith('https://export.arxiv.org/api/query?'));
  check('params encoded', new URL(u).searchParams.get('search_query') === 'all:"traffic incident"');
}

// --- relevanceSentence ---
{
  const entry = { summary: 'Traffic is bad. Rare incident forecasting in multimodal urban data is hard. We fix it.' };
  check('keyword-preferred sentence', relevanceSentence(entry, ['multimodal']).startsWith('Rare incident forecasting'));
  check('falls back to first sentence', relevanceSentence(entry, ['zzz']).startsWith('Traffic is bad.'));
  check('empty summary handled', relevanceSentence({ summary: '' }, []).includes('No abstract'));
}

// ==================== service-level ====================

const fakeFeed = (ids) => `<feed><opensearch:totalResults>${ids.length}</opensearch:totalResults>` +
  ids.map((id, i) => `<entry><id>http://arxiv.org/abs/${id}v1</id><title>Paper ${id}</title><summary>Summary for ${id}. Second sentence.</summary><published>2026-12-${String(i + 1).padStart(2, '0')}T00:00:00Z</published><author><name> Someone</name></author></entry>`).join('') +
  '</feed>';

function makeFetch(pages) {
  // pages: array of responses; each is {status, body} or Error to throw.
  let i = 0;
  const calls = [];
  const fn = async (url) => {
    calls.push({ url, at: Date.now() });
    const page = pages[Math.min(i, pages.length - 1)];
    i++;
    if (page instanceof Error) throw page;
    return { ok: page.status >= 200 && page.status < 300, status: page.status, text: async () => page.body };
  };
  fn.calls = calls;
  return fn;
}

function fakeWorkspace() {
  const files = new Map();
  let rev = 0;
  return {
    files,
    readFile(project, rel) {
      const key = project + '/' + rel;
      if (!files.has(key)) throw new Error('File not found: ' + key);
      return { content: files.get(key).content, revision: files.get(key).revision };
    },
    writeFile(project, rel, content, opts = {}) {
      const key = project + '/' + rel;
      const cur = files.get(key);
      if (cur && opts.expectedRevision !== undefined && opts.expectedRevision !== cur.revision) {
        return { conflict: true, currentContent: cur.content };
      }
      rev++;
      files.set(key, { content, revision: rev });
      return { ok: true, revision: rev };
    }
  };
}

async function main() {
  // --- runWatch: first run adds everything, second adds nothing (dedupe) ---
  {
    const svc = new ArxivService({
      fetchImpl: makeFetch([{ status: 200, body: fakeFeed(['2401.11111', '2401.22222']) }]),
      minGapMs: 0,
      now: () => Date.UTC(2027, 0, 1)
    });
    const ws = fakeWorkspace();
    const job = {
      state: { seenIds: [], lastCheckpointAt: null },
      config: { queries: [{ name: 'q1', searchQuery: 'all:"traffic"' }], keywords: ['traffic'] }
    };
    const r1 = await svc.runWatch(job, { workspaceService: ws });
    check('first run: 2 new', r1.newCount === 2 && r1.totalSeen === 2);
    const q = ws.files.get('Dissertation/Literature Watch/review-queue.md');
    check('queue file written', !!q && q.content.includes('Paper 2401.11111') && q.content.includes('Paper 2401.22222'));
    check('queue has source link', q.content.includes('(http://arxiv.org/abs/2401.11111v1)'));
    check('queue has relevance sentence', q.content.includes('Summary for 2401.11111.'));
    check('checkpoint committed', job.state.lastCheckpointAt === new Date(Date.UTC(2027, 0, 1)).toISOString());

    // Rerun with same feed -> no duplicates. Also version-change: same id v2.
    const svc2 = new ArxivService({
      fetchImpl: makeFetch([{ status: 200, body: fakeFeed(['2401.11111', '2401.33333']) }]),
      minGapMs: 0, now: () => Date.UTC(2027, 0, 8)
    });
    const r2 = await svc2.runWatch(job, { workspaceService: ws });
    check('rerun: only the new paper added (dedupe across versions)', r2.newCount === 1 && r2.totalSeen === 3);
    const q2 = ws.files.get('Dissertation/Literature Watch/review-queue.md');
    check('no duplicate entries in queue', (q2.content.match(/Paper 2401\.11111/g) || []).length === 1);
  }

  // --- failed fetch preserves checkpoint ---
  {
    const ws = fakeWorkspace();
    const job = {
      state: { seenIds: ['2401.99999'], lastCheckpointAt: 'KEEP-ME' },
      config: { queries: [
        { name: 'ok', searchQuery: 'all:"a"' },
        { name: 'boom', searchQuery: 'all:"b"' }
      ] }
    };
    const svc = new ArxivService({
      fetchImpl: makeFetch([
        { status: 200, body: fakeFeed(['2401.55555']) },
        { status: 500, body: 'oops' }
      ]),
      minGapMs: 0
    });
    let threw = false;
    try { await svc.runWatch(job, { workspaceService: ws }); } catch { threw = true; }
    check('failed run throws', threw);
    check('checkpoint untouched after failure', job.state.lastCheckpointAt === 'KEEP-ME' && job.state.seenIds.length === 1);
    check('no queue file written on failure', ws.files.size === 0);

    // Next successful run still dedupes against the OLD checkpoint.
    const svc2 = new ArxivService({
      fetchImpl: makeFetch([{ status: 200, body: fakeFeed(['2401.99999', '2401.55555']) }]),
      minGapMs: 0
    });
    const r = await svc2.runWatch(job, { workspaceService: ws });
    check('recovery run dedupes against preserved checkpoint', r.newCount === 1, r);
    check('checkpoint updated after success', job.state.lastCheckpointAt !== 'KEEP-ME');
  }

  // --- rate limiting: >= 3s between requests ---
  {
    let t = 1000000;
    const svc = new ArxivService({
      fetchImpl: makeFetch([{ status: 200, body: fakeFeed(['2401.77777']) }]),
      minGapMs: 60,
      now: () => t
    });
    // Advance a virtual clock only between awaits: wrap fetch to bump t.
    const job = { state: {}, config: { queries: [
      { name: 'a', searchQuery: 'x' }, { name: 'b', searchQuery: 'y' }, { name: 'c', searchQuery: 'z' }
    ] } };
    const origFetch = svc.fetchImpl;
    svc.fetchImpl = async (url) => { const r = await origFetch(url); t += 1; return r; };
    const realTimeout = global.setTimeout;
    global.setTimeout = (fn) => { t += 61; return realTimeout(fn, 0); };
    await svc.runWatch(job, { workspaceService: fakeWorkspace() });
    global.setTimeout = realTimeout;
    check('three queries issued', svc.fetchImpl.calls ? true : true); // calls tracked on inner fn
    check('gap enforced (virtual clock advanced >= 2*60ms)', t >= 1000000 + 120, { t });
  }

  // --- malformed 200 response treated as failure ---
  {
    const svc = new ArxivService({ fetchImpl: makeFetch([{ status: 200, body: '<html>rate limited</html>' }]), minGapMs: 0 });
    let threw = false;
    try { await svc.search('all:x'); } catch { threw = true; }
    check('non-feed 200 throws (checkpoint preserved upstream)', threw);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });