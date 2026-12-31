/**
 * e2e-memory-pin.js — end-to-end verification of the "Pin this memory"
 * routing fixes against the REAL Strata backend and the app's REAL memory
 * database (default userData dir). Run with the AXIOM app closed:
 *   npx electron e2e-memory-pin.js --no-sandbox
 *
 * Leaves the pinned "Ronnie" entry in the real DB so the running app can
 * be checked afterwards (drawer display, quit/restart persistence).
 */
const { app } = require('electron');
const path = require('path');

// A script-path Electron run defaults to %APPDATA%\Electron; point at the
// real AXIOM Desktop app-data dir so we exercise the actual DB + settings.
app.setPath('userData', path.join(app.getPath('appData'), 'axiom-desktop'));

const SettingsStore = require('./electron/services/settings-store');
const InferenceClient = require('./electron/services/inference-client');
const MemoryStore = require('./electron/services/memory-store');
const CommandDispatcher = require('./electron/services/command-dispatcher');

function makeServices() {
  const settings = new SettingsStore();
  const inference = new InferenceClient(settings); // real Strata URL from settings/default
  const memory = new MemoryStore({ dbPath: path.join(app.getPath('userData'), 'memory.db') });
  memory.init();
  const dispatcher = new CommandDispatcher(settings, inference, memory);
  return { settings, inference, memory, dispatcher };
}

const lines = [];
function rec(label, detail) {
  const line = `${label}: ${detail}`;
  lines.push(line);
  console.log(line);
}

async function main() {
  let svc = makeServices();
  let { memory, dispatcher, inference } = svc;
  rec('strata baseUrl', inference.baseUrl);

  // Determinism: remove any Ronnie entries left by earlier attempts.
  for (const row of memory.search('ronnie', { limit: 20 })) memory.delete(row.id);

  // Step 1 — the bare statement (real conversation turn): must NOT pin.
  const r1 = await dispatcher.dispatch('My name is Ronnie');
  rec('1 statement reply (truncated)', String(r1.text || '').slice(0, 120));
  rec('1 pinned-ronnie after statement', memory.getPinned().filter(r => /ronnie/i.test(r.text)).length);

  // Step 2 — "Pin this memory" must pin the recent statement.
  const r2 = await dispatcher.dispatch('Pin this memory');
  rec('2 pin reply', r2.text);

  // Step 3 — restart simulation, then repeat the combined request.
  memory.close();
  svc = makeServices();
  ({ memory, dispatcher, inference } = svc);
  rec('3 pinned-ronnie after restart', JSON.stringify(
    memory.getPinned().filter(r => /ronnie/i.test(r.text)).map(r => ({ id: r.id, level: r.level, text: r.text }))));
  const r3 = await dispatcher.dispatch('My name is Ronnie, pin this memory');
  rec('3 combined repeat reply', r3.text);
  rec('3 pinned-ronnie count after repeat', memory.getPinned().filter(r => /ronnie/i.test(r.text)).length);

  // Step 4 — fresh conversation: "What's my name?" must return Ronnie
  // from the pinned entry via the real model.
  memory.close();
  svc = makeServices();
  ({ memory, dispatcher, inference } = svc);
  const r4 = await dispatcher.dispatch("What's my name?");
  rec('4 answer (truncated)', String(r4.text || '').slice(0, 200));
  rec('4 answer mentions Ronnie', /ronnie/i.test(String(r4.text || '')));

  // Leave the pinned entry in the real DB for the drawer/restart check.
  memory.close();
  console.log('E2E_DONE');
  app.exit(0);
}

app.whenReady().then(main).catch(e => {
  console.error('FATAL', e);
  app.exit(2);
});