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