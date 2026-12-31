/**
 * Named timers extension tests for AXIOM Desktop.
 * Run with: node test-named-timers.js
 *
 * Verifies (with Strata offline):
 *  1. "Start a 30-second timer" / "Start a timer for 30 seconds" -> exactly 30s
 *  2. "Start a 2-minute timer called Tea Break" -> name + duration preserved
 *  3. "How much time is left on Tea Break?" -> reads actual remaining time
 *  4. "Cancel Tea Break" -> cancel by name, no ID
 *  5. "Cancel the timer" -> cancels sole timer; asks when several active,
 *     then accepts the name as the next reply
 *  6. Explicit typed commands work offline
 *  7. Timer-loop semantics: fires exactly once at expiry; cancelled timer
 *     produces no alert (same logic as electron/main.js startTimerLoop)
 */

const path = require('path');
const fs = require('fs');

const TEST_DATA_DIR = path.join(__dirname, 'test-data-named-timers');

// Mock Electron app for testing outside the main process
const mockApp = {
  getPath: () => TEST_DATA_DIR,
  getVersion: () => '1.0.0-test'
};

const Module = require('module');
const originalRequire = Module.prototype.require;
Module.prototype.require = function(id) {
  if (id === 'electron') return { app: mockApp };
  return originalRequire.apply(this, arguments);
};

const SettingsStore = require('./electron/services/settings-store');
const CommandDispatcher = require('./electron/services/command-dispatcher');
const InferenceClient = require('./electron/services/inference-client');

let passed = 0, failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    passed++;
  } catch (e) {
    console.log(`FAIL  ${name}: ${e.message}`);
    failed++;
  }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

async function runTests() {
  console.log('=== Named Timers Extension Tests (Strata offline) ===\n');

  const settings = new SettingsStore();
  // Force inference to a dead port so every run is a true offline test,
  // regardless of whether Strata happens to be running on this machine.
  settings.setSetting('inferenceBaseUrl', 'http://127.0.0.1:9/v1');
  const inference = new InferenceClient(settings);
  const dispatcher = new CommandDispatcher(settings, inference);

  const clearTimers = () => {
    settings.timers = [];
    settings.saveJSON(settings.timersFile, settings.timers);
  };

  // Confirm the inference backend is unreachable so NL forms must be handled locally
  await test('precondition: inference backend unreachable (simulated offline)', async () => {
    const models = await inference.discoverModels();
    assert(models.length === 0, 'inference unexpectedly reachable — this run is not an offline test');
  });

  // --- Duration parsing (hyphenated forms) ---
  await test('parseDuration: "30-second" -> 30000ms (not 30 minutes)', async () => {
    assert(dispatcher.parseDuration('30-second') === 30000, `got ${dispatcher.parseDuration('30-second')}`);
  });
  await test('parseDuration: "2-minute" -> 120000ms', async () => {
    assert(dispatcher.parseDuration('2-minute') === 120000, `got ${dispatcher.parseDuration('2-minute')}`);
  });

  // --- Creation forms ---
  await test('"Start a 30-second timer" -> exactly 30s, name "timer"', async () => {
    const r = await dispatcher.dispatch('Start a 30-second timer');
    assert(r.data && r.data.timer, 'no timer returned');
    // endAt should be ~now + 30000
    assert(Math.abs((r.data.timer.endAt - Date.now()) - 30000) < 1500,
      `expected ~30000ms remaining, got ${r.data.timer.endAt - Date.now()}`);
    assert(r.data.timer.name === 'timer', `name was "${r.data.timer.name}"`);
  });

  await test('"Start a timer for 30 seconds" -> exactly 30s', async () => {
    const r = await dispatcher.dispatch('Start a timer for 30 seconds');
    assert(r.data && r.data.timer, 'no timer returned');
    assert(Math.abs((r.data.timer.endAt - Date.now()) - 30000) < 1500,
      `expected ~30000ms remaining, got ${r.data.timer.endAt - Date.now()}`);
  });

  await test('"Start a 2-minute timer called Tea Break" -> name "Tea Break", 2 min', async () => {
    const r = await dispatcher.dispatch('Start a 2-minute timer called Tea Break');
    assert(r.data && r.data.timer, 'no timer returned');
    assert(r.data.timer.name === 'Tea Break', `name was "${r.data.timer.name}" (capitalization must be preserved)`);
    assert(Math.abs((r.data.timer.endAt - Date.now()) - 120000) < 1500,
      `expected ~120000ms remaining, got ${r.data.timer.endAt - Date.now()}`);
  });

  // --- Remaining-time query ---
  await test('"How much time is left on Tea Break?" -> actual remaining time', async () => {
    const r = await dispatcher.dispatch('How much time is left on Tea Break?');
    assert(!/Error|couldn't reach/i.test(r.text), `unexpected reply: ${r.text}`);
    // Should mention minutes and the name, matching the real timer
    assert(/Tea Break/i.test(r.text), `reply missing name: ${r.text}`);
    assert(/minute|second/i.test(r.text), `reply missing duration: ${r.text}`);
    // Cross-check against service data
    const timers = settings.getActiveTimers();
    const tea = timers.find(t => t.name === 'Tea Break');
    assert(tea, 'Tea Break not active in service');
    assert(r.data && r.data.remaining !== undefined, 'no remaining data returned');
    assert(Math.abs(r.data.remaining - (tea.endAt - Date.now())) < 50, 'remaining time does not match service');
  });

  await test('query for unknown name handled gracefully', async () => {
    const r = await dispatcher.dispatch('How much time is left on Nonexistent?');
    assert(/No active timer/i.test(r.text), `unexpected reply: ${r.text}`);
  });

  // --- Cancel by name ---
  await test('"Cancel Tea Break" -> cancels by name, no ID needed', async () => {
    const r = await dispatcher.dispatch('Cancel Tea Break');
    assert(r.text.includes('Cancelled'), `unexpected reply: ${r.text}`);
    assert(!settings.getActiveTimers().some(t => t.name === 'Tea Break'), 'timer still active after cancel');
  });

  // --- Cancel the timer (sole active) ---
  await test('"Cancel the timer" with one active -> cancels it', async () => {
    clearTimers();
    await dispatcher.dispatch('timer 5 laundry');
    assert(settings.getActiveTimers().length === 1, 'expected exactly one active timer');
    const r = await dispatcher.dispatch('Cancel the timer');
    assert(r.text.includes('Cancelled timer: "laundry"'), `unexpected reply: ${r.text}`);
    assert(settings.getActiveTimers().length === 0, 'timer not removed');
  });

  // --- Ambiguous cancel with two active timers ---
  await test('"Cancel the timer" with two active -> asks which, accepts name reply', async () => {
    clearTimers();
    await dispatcher.dispatch('timer 5 Tea Break');
    await dispatcher.dispatch('timer 9 Coffee');
    assert(settings.getActiveTimers().length === 2, 'expected two active timers');

    const ask = await dispatcher.dispatch('Cancel the timer');
    assert(/Which timer/i.test(ask.text), `expected disambiguation prompt, got: ${ask.text}`);
    assert(ask.text.includes('Tea Break') && ask.text.includes('Coffee'), 'prompt must list both timers');

    // Both still active — nothing cancelled yet
    assert(settings.getActiveTimers().length === 2, 'timer cancelled before user chose');

    // Next reply is the name
    const done = await dispatcher.dispatch('Coffee');
    assert(done.text.includes('Cancelled timer: "Coffee"'), `unexpected reply: ${done.text}`);
    assert(!settings.getActiveTimers().some(t => t.name === 'Coffee'), 'Coffee still active');
    assert(settings.getActiveTimers().some(t => t.name === 'Tea Break'), 'Tea Break wrongly cancelled');

    // Clean up remaining timer
    await dispatcher.dispatch('Cancel Tea Break');
    assert(settings.getActiveTimers().length === 0, 'cleanup failed');
  });

  // --- Explicit commands offline ---
  await test('explicit "timer 30 seconds waiting" works offline', async () => {
    const r = await dispatcher.dispatch('timer 30 seconds waiting');
    assert(r.data && r.data.timer, 'no timer');
    assert(Math.abs((r.data.timer.endAt - Date.now()) - 30000) < 1500, 'wrong duration');
    await dispatcher.dispatch('Cancel waiting');
  });

  await test('explicit "timer 30s Waiting" works offline, preserves capitalization', async () => {
    const r = await dispatcher.dispatch('timer 30s Waiting');
    assert(r.data && r.data.timer, 'no timer');
    assert(r.data.timer.name === 'Waiting', `name was "${r.data.timer.name}"`);
    await dispatcher.dispatch('Cancel Waiting');
  });

  // --- Timer loop semantics (same logic as main.js startTimerLoop) ---
  await test('30s-style timer fires exactly once at expiry (simulated loop)', async () => {
    clearTimers();
    // Use a fast-forwarded timer: create with 2s duration instead of waiting 30s
    const before = Date.now();
    const created = await dispatcher.dispatch('timer 2s expiry-once-test');
    const timer = created.data.timer;
    assert(Math.abs((timer.endAt - before) - 2000) < 500, 'timer duration wrong');

    // Replicate main.js startTimerLoop tick logic
    const events = [];
    const tick = () => {
      const now = Date.now();
      const timers = settings.getTimers();
      const expired = timers.filter(t => t.endAt <= now && !t.fired);
      for (const t of expired) {
        t.fired = true;
        settings.saveJSON(settings.timersFile, timers);
        events.push({ id: t.id, name: t.name });
      }
    };

    await new Promise(resolve => {
      const iv = setInterval(() => {
        tick();
        if (Date.now() - before >= 3500) { clearInterval(iv); resolve(); }
      }, 200);
    });
    tick(); // extra tick after expiry to prove no duplicate
    tick();

    const mine = events.filter(e => e.name === 'expiry-once-test');
    assert(mine.length === 1, `expected exactly 1 event, got ${mine.length}`);
    const elapsed = events.length ? 1 : 0;
    void elapsed;
  });

  await test('cancelled timer produces no alert', async () => {
    const created = await dispatcher.dispatch('timer 3 cancel-no-alert');
    const timer = created.data.timer;

    const events = [];
    const tick = () => {
      const now = Date.now();
      const timers = settings.getTimers();
      const expired = timers.filter(t => t.endAt <= now && !t.fired);
      for (const t of expired) {
        t.fired = true;
        settings.saveJSON(settings.timersFile, timers);
        events.push({ id: t.id, name: t.name });
      }
    };

    // Let it run 1s, then cancel — well before its 3s expiry
    await new Promise(r => setTimeout(r, 1000));
    const cancelResult = await dispatcher.dispatch('Cancel cancel-no-alert');
    assert(cancelResult.text.includes('Cancelled'), 'cancel failed');

    // Run the loop past the original expiry time
    await new Promise(resolve => {
      const iv = setInterval(() => { tick(); }, 200);
      setTimeout(() => { clearInterval(iv); resolve(); }, 3000);
    });

    const mine = events.filter(e => e.name === 'cancel-no-alert');
    assert(mine.length === 0, `cancelled timer fired ${mine.length} alert(s)`);
  });

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);

  // Cleanup
  if (fs.existsSync(TEST_DATA_DIR)) {
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  }
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(e => { console.error('Test runner error:', e); process.exit(1); });