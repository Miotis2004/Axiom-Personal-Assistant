/**
 * Test timer parsing and natural language detection.
 * Run with: node test-timer-parsing.js
 */

const path = require('path');

// Mock Electron app for testing outside main process
const mockApp = {
  getPath: (name) => {
    if (name === 'userData') {
      return path.join(__dirname, 'test-data-timer');
    }
    return __dirname;
  },
  getVersion: () => '1.0.0-test'
};

// Patch require to mock electron
const Module = require('module');
const originalRequire = Module.prototype.require;
Module.prototype.require = function(id) {
  if (id === 'electron') {
    return { app: mockApp };
  }
  return originalRequire.apply(this, arguments);
};

// Now import services
const SettingsStore = require('./electron/services/settings-store');
const CommandDispatcher = require('./electron/services/command-dispatcher');
const InferenceClient = require('./electron/services/inference-client');

async function runTests() {
  console.log('=== Timer Parsing Tests ===\n');
  
  const settings = new SettingsStore();
  const inference = new InferenceClient(settings);
  const dispatcher = new CommandDispatcher(settings, inference);
  
  let passed = 0;
  let failed = 0;
  
  function test(name, fn) {
    return fn().then(() => {
      console.log(`✅ ${name}`);
      passed++;
    }).catch(e => {
      console.log(`❌ ${name}: ${e.message}`);
      failed++;
    });
  }
  
  // Test parseDuration with various formats
  await test('parseDuration: "30 seconds" -> 30000ms', async () => {
    const result = dispatcher.parseDuration('30 seconds');
    if (result !== 30000) throw new Error(`Expected 30000, got ${result}`);
  });
  
  await test('parseDuration: "30s" -> 30000ms', async () => {
    const result = dispatcher.parseDuration('30s');
    if (result !== 30000) throw new Error(`Expected 30000, got ${result}`);
  });
  
  await test('parseDuration: "5 minutes" -> 300000ms', async () => {
    const result = dispatcher.parseDuration('5 minutes');
    if (result !== 300000) throw new Error(`Expected 300000, got ${result}`);
  });
  
  await test('parseDuration: "1h30m" -> 5400000ms', async () => {
    const result = dispatcher.parseDuration('1h30m');
    if (result !== 5400000) throw new Error(`Expected 5400000, got ${result}`);
  });
  
  // Test explicit timer command with different formats
  await test('timer 30 seconds waiting -> creates timer', async () => {
    const result = await dispatcher.dispatch('timer 30 seconds waiting');
    if (!result.text.includes('waiting')) throw new Error('Name not preserved');
    if (!result.data || !result.data.timer) throw new Error('Timer not created');
  });
  
  await test('timer 30s Waiting -> creates timer (preserves capitalization)', async () => {
    const result = await dispatcher.dispatch('timer 30s Waiting');
    if (!result.text.includes('Waiting')) throw new Error('Capitalization not preserved');
    if (!result.data || !result.data.timer) throw new Error('Timer not created');
  });
  
  // Test natural language timer detection
  await test('Set a 30 second timer called Waiting -> creates timer', async () => {
    const result = await dispatcher.dispatch('Set a 30 second timer called Waiting');
    if (!result.text.includes('Waiting')) throw new Error('Name not extracted correctly');
    if (!result.data || !result.data.timer) throw new Error('Timer not created');
  });
  
  await test('Start a 5 minute timer for tea -> creates timer', async () => {
    const result = await dispatcher.dispatch('Start a 5 minute timer for tea');
    if (!result.text.includes('tea')) throw new Error('Name not extracted');
    if (!result.data || !result.data.timer) throw new Error('Timer not created');
  });
  
  await test('Create a 1 hour reminder named meeting -> creates timer', async () => {
    const result = await dispatcher.dispatch('Create a 1 hour reminder named meeting');
    if (!result.text.includes('meeting')) throw new Error('Name not extracted');
    if (!result.data || !result.data.timer) throw new Error('Timer not created');
  });
  
  // Test that invalid inputs fall through to AI (or error gracefully)
  await test('invalid timer input falls through gracefully', async () => {
    const result = await dispatcher.dispatch('timer abc');
    // Should get usage error, not crash
    if (!result.text.includes('usage') && !result.text.includes('Error')) {
      throw new Error('Should handle invalid input gracefully');
    }
  });
  
  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  
  // Cleanup
  const fs = require('fs');
  const testDataDir = path.join(__dirname, 'test-data-timer');
  if (fs.existsSync(testDataDir)) {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  }
  
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(e => {
  console.error('Test runner error:', e);
  process.exit(1);
});