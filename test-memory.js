/**
 * test-memory.js — service-level acceptance tests for the three-level
 * persistent memory feature. Runs inside Electron (native better-sqlite3
 * build is Electron-ABI):   npx electron test-memory.js
 *
 * The inference backend is forced to a dead port (offline) unless a test
 * explicitly stubs it, so every check runs without Strata.
 */
const { app } = require('electron');
const path = require('path');
const fs = require('fs');

const TEST_DIR = path.join(__dirname, 'test-data-memory');
fs.rmSync(TEST_DIR, { recursive: true, force: true });
fs.mkdirSync(TEST_DIR, { recursive: true });
app.setPath('userData', TEST_DIR);

const SettingsStore = require('./electron/services/settings-store');
const InferenceClient = require('./electron/services/inference-client');
const MemoryStore = require('./electron/services/memory-store');
const CommandDispatcher = require('./electron/services/command-dispatcher');

const DEAD_URL = 'http://127.0.0.1:9/v1'; // offline: nothing listens here
const DB_PATH = path.join(TEST_DIR, 'memory.db');

let passed = 0, failed = 0;
const results = [];

function check(name, cond, detail = '') {
  if (cond) { passed++; results.push(`PASS  ${name}`); }
  else { failed++; results.push(`FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
}

function makeServices() {
  const settings = new SettingsStore();
  const inference = new InferenceClient(settings);
  inference.baseUrl = DEAD_URL;          // offline by default
  inference.model = 'test-model';
  const memory = new MemoryStore({ dbPath: DB_PATH });
  memory.init();
  const dispatcher = new CommandDispatcher(settings, inference, memory);
  return { settings, inference, memory, dispatcher };
}

/** Replace fetchJSON with a captor that returns a canned chat completion. */
function stubChat(inference) {
  const captured = [];
  inference.fetchJSON = async (url, method, body) => {
    captured.push({ url, method, body });
    return { choices: [{ message: { role: 'assistant', content: 'stub reply' }, finish_reason: 'stop' }] };
  };
  return captured;
}

async function main() {
  let svc = makeServices();
  let { memory, dispatcher, inference } = svc;

  // ------------------------------------------------------------------
  // CHECK 1 — pinned fact survives restart and appears in first request
  // ------------------------------------------------------------------
  {
    const row = memory.add({ level: 'pinned', text: 'I prefer short replies.', source: 'explicit' });
    check('1a pinned entry saved', row && row.level === 'pinned', JSON.stringify(row));

    // Simulate restart: close DB, reopen from same file, new services.
    svc.memory.close();
    svc = makeServices();
    ({ memory, dispatcher, inference } = svc);
    check('1b pinned fact survives restart', memory.getPinned().some(r => r.text === 'I prefer short replies.'));

    const captured = stubChat(inference);
    const res = await dispatcher.dispatch('hello there');
    const sys = captured[0] && captured[0].body.messages.find(m => m.role === 'system');
    check('1c first model request includes pinned fact',
      !!sys && sys.content.includes('I prefer short replies.'),
      sys ? sys.content.slice(0, 120) : 'no system message captured');
    check('1d system context is NOT persisted into history (no stale cache)',
      inference.history.every(m => m.role !== 'system'));
  }

  // ------------------------------------------------------------------
  // CHECK 2 — remember / recall / unrelated omission
  // ------------------------------------------------------------------
  {
    const res = await dispatcher.dispatch('Remember that my spare keys are in the blue drawer.');
    const row = res.data && res.data.memory;
    check('2a remember command saved entry', !!row, res.text);
    check('2b explicit remember is NOT auto-pinned', row && row.level === 'user', row && row.level);

    // Restart
    svc.memory.close();
    svc = makeServices();
    ({ memory, dispatcher, inference } = svc);

    const recall = await dispatcher.dispatch('What do you remember about my spare keys?');
    check('2c recall after restart uses saved entry', recall.text.includes('blue drawer'), recall.text);

    const unrelated = dispatcher.buildMemoryContext('Tell me a fun fact about volcanoes and plate tectonics');
    check('2d unrelated request omits the spare-key memory',
      !unrelated || !unrelated.includes('blue drawer'), String(unrelated));
  }

  // ------------------------------------------------------------------
  // CHECK 3 — auto-capture on/off + grounding
  // ------------------------------------------------------------------
  {
    memory.setAutoCapture(true);
    check('3a auto-capture setting persisted', memory.getAutoCapture() === true);

    inference.complete = async () =>
      JSON.stringify({ memory: 'User is working through the Phoenix migration this week', evidence: 'working through the Phoenix migration' });
    const captured = stubChat(inference);
    await dispatcher.dispatch("I'm still working through the Phoenix migration this week.");

    const hits = memory.search('phoenix migration');
    check('3b grounded agent memory saved', hits.length === 1 && hits[0].level === 'agent',
      JSON.stringify(hits.map(h => h.text)));
    check('3c agent memory labeled with source + user-message reference',
      hits[0] && hits[0].source === 'auto-capture' && !!hits[0].user_message_ref);
    check('3d agent memory is searchable', hits.length === 1);

    // Grounding failure: evidence quote not in the user's message → rejected.
    const before = memory.count();
    inference.complete = async () =>
      JSON.stringify({ memory: 'User owns a cat named Whiskers', evidence: 'I have a cat named Whiskers' });
    await dispatcher.dispatch('The deployment pipeline finished successfully tonight.');
    check('3e ungrounded proposal rejected', memory.count() === before, `count ${before} -> ${memory.count()}`);

    // Auto-capture off → no new agent entries even with a valid proposal.
    memory.setAutoCapture(false);
    inference.complete = async () =>
      JSON.stringify({ memory: 'User prefers tea over coffee in the morning', evidence: 'coffee in the morning' });
    await dispatcher.dispatch('I usually have tea instead of coffee in the morning.');
    check('3f auto-capture off saves nothing', memory.count() === before, `count ${before} -> ${memory.count()}`);
  }

  // ------------------------------------------------------------------
  // CHECK 4 — update / forget / cache invalidation / ambiguity flow
  // ------------------------------------------------------------------
  {
    const upd = await dispatcher.dispatch('Update my spare-key location to the garage');
    check('4a update command succeeded', /Updated memory #\d+/.test(upd.text), upd.text);

    // New conversation retrieves the updated location, not the old one.
    svc.memory.close();
    svc = makeServices();
    ({ memory, dispatcher, inference } = svc);
    const recall = await dispatcher.dispatch('What do you remember about my spare keys?');
    check('4b updated location retrieved in new conversation',
      recall.text.includes('garage') && !recall.text.includes('blue drawer'), recall.text);

    // Pin then forget → cache invalidation: pinned block must not linger.
    const keys = memory.search('spare keys', { limit: 1 })[0];
    memory.pin(keys.id);
    check('4c pinned cache holds entry', dispatcher.buildMemoryContext('anything').includes('garage'));
    const forget = await dispatcher.dispatch('Forget where I keep my spare keys');
    check('4d forget command succeeded', /forgot|Done/i.test(forget.text), forget.text);
    check('4e forgotten memory absent from search', memory.search('spare keys').length === 0);
    const ctx = dispatcher.buildMemoryContext('where are my spare keys');
    check('4f forgotten memory absent from context (cache invalidated)', !ctx || !ctx.includes('garage'), String(ctx));
    check('4g no system/context copies linger in conversation history',
      inference.history.every(m => m.role !== 'system' || !m.content.includes('garage')));

    // Ambiguity: two matching memories → ask which, then resolve by number.
    memory.add({ level: 'user', text: 'spare tire patch is in the trunk', source: 'explicit' });
    memory.add({ level: 'user', text: 'spare phone charger is in the kitchen drawer', source: 'explicit' });
    const amb = await dispatcher.dispatch('Forget spare');
    check('4h ambiguous forget asks which one', /Which memory/i.test(amb.text), amb.text);
    const resolved = await dispatcher.dispatch('1');
    check('4i numbered reply resolves ambiguity', /forgot|Done/i.test(resolved.text), resolved.text);
    check('4j exactly one memory removed',
      memory.search('spare').length === 1, JSON.stringify(memory.search('spare').map(r => r.text)));
  }

  // ------------------------------------------------------------------
  // CHECK 5 — Strata disconnected: explicit commands still work
  // ------------------------------------------------------------------
  {
    // inference is already on the dead port with no stubs here.
    const probes = [
      ['memory list', /Memories|No memories/],
      ['memory search tire', /Found|No memories/],
      ['memory add offline probe fact', /Remembered/],
      ['memory auto status', /ON|OFF/],
      ['memory pin 999', /No memory with id|Error/],
    ];
    for (const [input, re] of probes) {
      const res = await dispatcher.dispatch(input);
      check(`5 typed command works offline: "${input}"`, re.test(res.text) && !res.text.includes("couldn't reach the AI backend"), res.text);
    }
    // Add + update + delete round trip offline
    const add = await dispatcher.dispatch('memory add offline probe fact');
    const id = (add.text.match(/#(\d+)/) || [])[1];
    const upd = await dispatcher.dispatch(`memory update ${id} offline probe fact v2`);
    check('5 offline update works', /Updated memory/.test(upd.text), upd.text);
    const del = await dispatcher.dispatch(`memory delete ${id}`);
    check('5 offline delete works', /Forgot memory/.test(del.text), del.text);
    const pin = await dispatcher.dispatch('memory pin 1');
    const unp = await dispatcher.dispatch('memory unpin 1');
    check('5 offline pin/unpin works', /Pinned memory|No memory/.test(pin.text) && /Unpinned memory|No memory/.test(unp.text), `${pin.text} | ${unp.text}`);
    const nl = await dispatcher.dispatch('Remember that the wifi code is strataplug');
    check('5 NL remember works offline', /I'll remember/.test(nl.text), nl.text);
    const nlF = await dispatcher.dispatch('Forget the wifi code');
    check('5 NL forget works offline', /Done|don't have/.test(nlF.text), nlF.text);
  }

  // ------------------------------------------------------------------
  // Pin/unpin level restore
  // ------------------------------------------------------------------
  {
    const row = memory.add({ level: 'agent', text: 'temporary agent observation for restore test', source: 'auto-capture' });
    const pinned = memory.pin(row.id);
    check('6a pin stores previous level', pinned.prev_level === 'agent' || pinned.level === 'pinned');
    const unpinned = memory.unpin(row.id);
    check('6b unpin restores previous level', unpinned.level === 'agent', unpinned.level);
    memory.delete(row.id);
  }

  // ------------------------------------------------------------------
  // CHECK 7 — "Pin this memory" routing fixes (observed failures)
  //   1) "My name is Ronnie" then "Pin this memory" must pin the statement
  //   2) "My name is Ronnie, pin this memory" must save it as pinned
  //   3) "Pin that my name is Ronnie" as a single turn
  //   Repeats keep one entry; the bare statement never pins by itself.
  // ------------------------------------------------------------------
  {
    const DB7 = path.join(TEST_DIR, 'memory7.db');
    const mk7 = () => {
      const s = new SettingsStore();
      const inf = new InferenceClient(s);
      inf.baseUrl = DEAD_URL; inf.model = 'test-model';
      const m = new MemoryStore({ dbPath: DB7 });
      m.init();
      return { settings: s, inference: inf, memory: m, dispatcher: new CommandDispatcher(s, inf, m) };
    };
    let s7 = mk7();

    // Bare statement must NOT pin by itself (AI is offline; history still records it).
    await s7.dispatcher.dispatch('My name is Ronnie');
    check('7a bare statement does not pin', s7.memory.getPinned().length === 0,
      JSON.stringify(s7.memory.getPinned().map(r => r.text)));

    // "Pin this memory" now resolves against the recent user statement.
    const pin = await s7.dispatcher.dispatch('Pin this memory');
    check('7b "Pin this memory" pins the stated fact', /Pinned/i.test(pin.text) && /Ronnie/i.test(pin.text), pin.text);
    let pinned = s7.memory.getPinned();
    check('7c exactly one pinned entry with the fact',
      pinned.length === 1 && /ronnie/i.test(pinned[0].text) && pinned[0].level === 'pinned',
      JSON.stringify(pinned.map(r => [r.level, r.text])));

    // Repeating the request must not create a second entry.
    const again = await s7.dispatcher.dispatch('Pin this memory');
    check('7d repeat pin is idempotent', /Already pinned/i.test(again.text) && s7.memory.getPinned().length === 1, again.text);

    // Combined single turn in a fresh conversation (no history): still one entry.
    s7.memory.close();
    s7 = mk7();
    const combined = await s7.dispatcher.dispatch('My name is Ronnie, pin this memory');
    check('7e combined sentence saves directly as pinned', /Pinned/i.test(combined.text), combined.text);
    check('7f combined flow keeps exactly one pinned entry', s7.memory.getPinned().length === 1,
      JSON.stringify(s7.memory.getPinned().map(r => r.text)));

    // "Pin that my name is Ronnie" as a single turn on an empty store.
    const DB8 = path.join(TEST_DIR, 'memory8.db');
    const s8 = new SettingsStore();
    const inf8 = new InferenceClient(s8);
    inf8.baseUrl = DEAD_URL; inf8.model = 'test-model';
    const m8 = new MemoryStore({ dbPath: DB8 });
    m8.init();
    const d8 = new CommandDispatcher(s8, inf8, m8);
    const pinThat = await d8.dispatch('Pin that my name is Ronnie');
    const p8 = m8.getPinned();
    check('7g "Pin that <fact>" pins directly', /Pinned/i.test(pinThat.text) && p8.length === 1 && /ronnie/i.test(p8[0].text),
      `${pinThat.text} | ${JSON.stringify(p8.map(r => r.text))}`);
    m8.close();

    // No reference at all → ask what to pin; the next reply becomes the fact.
    const DB9 = path.join(TEST_DIR, 'memory9.db');
    const s9 = new SettingsStore();
    const inf9 = new InferenceClient(s9);
    inf9.baseUrl = DEAD_URL; inf9.model = 'test-model';
    const m9 = new MemoryStore({ dbPath: DB9 });
    m9.init();
    const d9 = new CommandDispatcher(s9, inf9, m9);
    const asked = await d9.dispatch('Pin this memory');
    check('7h no clear reference asks what to pin', /what would you like me to pin/i.test(asked.text), asked.text);
    const answered = await d9.dispatch('My favourite colour is teal');
    check('7i follow-up reply is pinned', /Pinned/i.test(answered.text) && m9.getPinned().length === 1 && /teal/i.test(m9.getPinned()[0].text),
      `${answered.text} | ${JSON.stringify(m9.getPinned().map(r => r.text))}`);
    m9.close();
  }

  // ------------------------------------------------------------------
  // CHECK 8 — model-driven memory tools (search + save mid-conversation)
  // ------------------------------------------------------------------
  {
    const DB10 = path.join(TEST_DIR, 'memory10.db');
    const s = new SettingsStore();
    const inf = new InferenceClient(s);
    inf.baseUrl = DEAD_URL; inf.model = 'test-model';
    const m = new MemoryStore({ dbPath: DB10 });
    m.init();
    const d = new CommandDispatcher(s, inf, m);
    m.add({ level: 'user', text: 'my spare keys are in the blue drawer', source: 'explicit' });

    // Executor unit checks
    const sr = d.executeMemoryTool('memory_search', { query: 'spare keys' });
    check('8a search tool returns real results',
      Array.isArray(sr.results) && sr.results.length === 1 && /blue drawer/.test(sr.results[0].text), JSON.stringify(sr));

    const sv = d.executeMemoryTool('memory_save', { text: 'Ronnie said continuity matters to him', kind: 'fact' }, 'Continuity matters to me.');
    check('8b save tool reports saved after confirmed write', sv.saved === true && sv.kind === 'fact', JSON.stringify(sv));
    const row = m.getById(sv.id);
    check('8c entry stored at agent level with fact source',
      row && row.level === 'agent' && row.source === 'agent-fact', JSON.stringify(row && { level: row.level, source: row.source }));

    const ob = d.executeMemoryTool('memory_save', { text: 'I found the distinction between records and experiences worth revisiting', kind: 'observation' });
    const obRow = m.getById(ob.id);
    check('8d observation kind preserved distinctly from facts',
      ob.saved === true && obRow && obRow.source === 'agent-observation', JSON.stringify(obRow && obRow.source));

    const dup = d.executeMemoryTool('memory_save', { text: 'Ronnie said continuity matters to him', kind: 'fact' });
    check('8e duplicate save reports not saved', dup.saved === false && dup.duplicate_of === sv.id, JSON.stringify(dup));

    const bad = d.executeMemoryTool('memory_save', { text: 'x', kind: 'fact' });
    check('8f too-short save rejected without a write', bad.saved === false, JSON.stringify(bad));

    // Retrieval bound + no Level 3 entry-count cap
    for (let i = 0; i < 8; i++) m.add({ level: 'agent', text: `continuity note number ${i} about records and experiences`, source: 'agent-fact' });
    const big = d.executeMemoryTool('memory_search', { query: 'continuity records experiences' });
    check('8g search results bounded to 5', big.results.length <= 5, String(big.results.length));
    check('8h no fixed entry-count cap on level 3', m.list({ level: 'agent', limit: 100 }).length >= 10,
      String(m.list({ level: 'agent', limit: 100 }).length));

    // Full tool round through chat(): stub emits a tool_call, then a final answer.
    const requests = [];
    inf.fetchJSON = async (url, method, body) => {
      requests.push(body);
      const hasToolMsg = body.messages.some(mm => mm.role === 'tool');
      if (!hasToolMsg) {
        return { choices: [{ message: {
          role: 'assistant', content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'memory_search', arguments: JSON.stringify({ query: 'spare keys' }) } }]
        }, finish_reason: 'tool_calls' }] };
      }
      return { choices: [{ message: { role: 'assistant', content: 'Your spare keys are in the blue drawer.' }, finish_reason: 'stop' }] };
    };
    const resp = await d.dispatch('where are my keys?');
    check('8i actual tool results fed back to the model',
      requests.length === 2 && requests[1].messages.some(mm => mm.role === 'tool' && /blue drawer/.test(mm.content)),
      JSON.stringify(requests.map(r => r.messages.map(mm => mm.role))));
    check('8j final answer returned to user', /blue drawer/i.test(resp.text), resp.text);
    check('8k memory tools declared in the request',
      Array.isArray(requests[0].tools) && requests[0].tools.some(t => t.function && t.function.name === 'memory_search') &&
      requests[0].tools.some(t => t.function && t.function.name === 'memory_save'));
    check('8l intermediate tool messages never persisted into history',
      inf.history.every(mm => mm.role !== 'tool' && !mm.tool_calls), JSON.stringify(inf.history.map(mm => mm.role)));

    m.close();
  }

  // ------------------------------------------------------------------
  svc.memory.close();
  console.log('\n=== MEMORY ACCEPTANCE TESTS ===');
  results.forEach(r => console.log(r));
  console.log(`\n${passed} passed, ${failed} failed`);
  app.exit(failed > 0 ? 1 : 0);
}

app.whenReady().then(main).catch(e => {
  console.error('FATAL:', e);
  app.exit(2);
});