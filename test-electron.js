/**
 * Automated test script for AXIOM Electron acceptance checks.
 * Run with: node test-electron.js
 * 
 * This script tests the command dispatcher and service layer directly,
 * bypassing the GUI to verify core functionality works.
 */

const path = require('path');

// Mock Electron app for testing outside main process
const mockApp = {
  getPath: (name) => {
    if (name === 'userData') {
      return path.join(__dirname, 'test-data');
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
  console.log('=== AXIOM Electron Service Layer Tests ===\n');
  
  // Initialize services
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
  
  // Test 1: Help command (no Strata needed)
  await test('help command returns command list', async () => {
    const result = await dispatcher.dispatch('help');
    if (!result.text.includes('AXIOM Commands')) {
      throw new Error('Help text missing expected content');
    }
    if (!result.text.includes('timer')) {
      throw new Error('Help text missing timer command');
    }
  });
  
  // Test 2: Calc command
  await test('calc command evaluates expression', async () => {
    const result = await dispatcher.dispatch('calc 17*(3+4)');
    if (!result.text.includes('119')) {
      throw new Error(`Expected 119, got: ${result.text}`);
    }
  });
  
  // Test 3: Note save and find
  await test('note command saves and retrieves note', async () => {
    const saveResult = await dispatcher.dispatch('note test-note-12345');
    if (!saveResult.text.includes('Note saved')) {
      throw new Error('Note not saved');
    }
    
    const findResult = await dispatcher.dispatch('find test-note-12345');
    if (!findResult.text.includes('test-note-12345')) {
      throw new Error('Note not found after save');
    }
  });
  
  // Test 4: Timer set and list
  await test('timer command creates timer', async () => {
    const result = await dispatcher.dispatch('timer 1 minute test-timer');
    if (!result.text.includes('Timer set')) {
      throw new Error('Timer not set');
    }
    
    const listResult = await dispatcher.dispatch('timers');
    if (!listResult.text.includes('test-timer')) {
      throw new Error('Timer not in list');
    }
  });
  
  // Test 5: Briefing command
  await test('briefing command returns status', async () => {
    const result = await dispatcher.dispatch('briefing');
    if (!result.text.includes('AXIOM Briefing')) {
      throw new Error('Briefing missing header');
    }
  });
  
  // Test 6: Activity log
  await test('activity command shows history', async () => {
    const result = await dispatcher.dispatch('activity');
    if (!result.text.includes('Recent activity')) {
      throw new Error('Activity command failed');
    }
  });
  
  // Test 7: Conversational fallback (will fail without Strata, but should handle gracefully)
  await test('conversational fallback handles missing Strata', async () => {
    const result = await dispatcher.dispatch('what is the meaning of life');
    // Should get error message about unreachable backend, not crash
    if (!result.text.includes("couldn't reach") && !result.text.includes('Error')) {
      throw new Error('Should handle missing Strata gracefully');
    }
  });
  
  // Test 8: Settings persistence
  await test('settings persist across instances', async () => {
    settings.setSetting('test-key', 'test-value');
    
    // Create new instance (simulates app restart)
    const settings2 = new SettingsStore();
    const value = settings2.getSetting('test-key');
    
    if (value !== 'test-value') {
      throw new Error(`Expected 'test-value', got '${value}'`);
    }
  });
  
  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  
  // Cleanup test data
  const fs = require('fs');
  const testDataDir = path.join(__dirname, 'test-data');
  if (fs.existsSync(testDataDir)) {
    fs.rmSync(testDataDir, { recursive: true, force: true });
  }
  
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(e => {
  console.error('Test runner error:', e);
  process.exit(1);
});