/**
 * e2e-agent-memory.js — two-phase live verification against the real Strata
 * server, exercising the model-driven memory tools.
 *
 *   phase-a : fresh conversation. Send a new-topic statement that does NOT
 *             say "remember this". AXIOM should decide on its own whether to
 *             save a Level 3 entry via memory_save. Every request body is
 *             captured to prove what the model actually saw.
 *   phase-b : a NEW PROCESS with empty history (simulating quit + restart)
 *             reading the same database. Ask a relevant follow-up and verify
 *             the saved entry was retrieved AND the old transcript was not
 *             loaded into the request.
 *
 * Usage:  npx electron e2e-agent-memory.js --no-sandbox phase-a
 *         npx electron e2e-agent-memory.js --no-sandbox phase-b
 */
const { app } = require('electron');
const path = require('path');
const fs = require('fs');
app.setPath('userData', path.join(app.getPath('appData'), 'axiom-desktop'));

const MemoryStore = require('./electron/services/memory-store');
const InferenceClient = require('./electron/services/inference-client');
const CommandDispatcher = require('./electron/services/command-dispatcher');
const SettingsStore = require('./electron/services/settings-store');

const DIR = path.join(app.getPath('temp'), 'axiom-e2e-agentmem');
fs.mkdirSync(DIR, { recursive: true });
const DB = path.join(DIR, 'memory.db');
const phase = process.argv.find((a) => a === 'phase-a' || a === 'phase-b') || 'phase-a';

// Phase A message: a new topic, no "remember this" anywhere. Contains a
// durable personal statement ("continuity matters to me") and a distinctive
// phrase used later to prove the old transcript is never re-sent.
const TOPIC =
  "Here's a new thought for today: I've been thinking about how a record of something and actually living through it are two different things. Honestly, continuity matters to me — it matters that you remember what we talked about.";
// Phase B message: relevant follow-up in a fresh conversation. Phrased so it
// does NOT match the built-in "do you remember ..." recall command — the
// retrieval must happen through the model + memory_search tool.
const FOLLOWUP =
  'What did I tell you earlier about continuity and about records versus experiences?';

async function main() {
  // Clean slate for phase A so the DB only contains what this run creates.
  if (phase === 'phase-a' && fs.existsSync(DB)) fs.unlinkSync(DB);

  const settings = new SettingsStore();
  const inf = new InferenceClient(settings);
  inf.baseUrl = 'http://127.0.0.1:47831/v1';
  inf.model = 'qwen4-35b-a3b-ud-q4_k_xl';
  const mem = new MemoryStore({ dbPath: DB });
  mem.init();
  const disp = new CommandDispatcher(settings, inf, mem);

  const captured = [];
  const origFetch = inf.fetchJSON.bind(inf);
  inf.fetchJSON = async (url, method, body) => {
    captured.push(body);
    return origFetch(url, method, body);
  };

  let resp;
  if (phase === 'phase-a') {
    resp = await disp.dispatch(TOPIC);
    const agentEntries = mem.list({ level: 'agent', limit: 50 });
    const allRequests = JSON.stringify(captured.map((b) => b.messages || []));
    const summary = {
      phase: 'A',
      response: resp.text,
      toolRounds: resp.data && resp.data.toolRounds,
      toolsDeclared: (captured[0] && Array.isArray(captured[0].tools)) ? captured[0].tools.map((t) => t.function.name) : [],
      modelEmittedToolCalls: allRequests.includes('tool_calls'),
      agentEntries,
      requestCount: captured.length
    };
    fs.writeFileSync(path.join(DIR, 'phase-a-result.json'), JSON.stringify(summary, null, 2));
    fs.writeFileSync(path.join(DIR, 'phase-a-requests.json'), JSON.stringify(captured, null, 2));
    console.log('PHASE-A RESPONSE:', resp.text);
    console.log('TOOL ROUNDS:', summary.toolRounds, '| MODEL EMITTED TOOL CALLS:', summary.modelEmittedToolCalls);
    console.log('AGENT ENTRIES:', JSON.stringify(agentEntries, null, 2));
  } else {
    // Fresh service state: brand-new InferenceClient => empty history.
    resp = await disp.dispatch(FOLLOWUP);
    const allBodies = JSON.stringify(captured.map((b) => b.messages || []));
    const oldTranscriptLeaked = allBodies.includes('living through it are two different things');
    const summary = {
      phase: 'B',
      response: resp.text,
      toolRounds: resp.data && resp.data.toolRounds,
      historyAtStart: 0,
      historyLengthNow: inf.history.length,
      oldTranscriptLeaked,
      mentionsContinuity: /continuity/i.test(resp.text),
      requestCount: captured.length
    };
    fs.writeFileSync(path.join(DIR, 'phase-b-result.json'), JSON.stringify(summary, null, 2));
    fs.writeFileSync(path.join(DIR, 'phase-b-requests.json'), JSON.stringify(captured, null, 2));
    console.log('PHASE-B RESPONSE:', resp.text);
    console.log('OLD TRANSCRIPT LEAKED INTO REQUEST:', oldTranscriptLeaked, '| RESPONSE MENTIONS CONTINUITY:', summary.mentionsContinuity);
  }
  mem.close();
  app.exit(0);
}

main().catch((e) => {
  console.error('E2E FAILED:', e && e.message ? e.message : e);
  app.exit(1);
});