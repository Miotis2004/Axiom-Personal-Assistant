/**
 * Smoke test: CommandDispatcher workspace integration (no Electron, no LLM).
 * Run: node test-dispatcher-workspace.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const WorkspaceService = require('./electron/services/workspace-service');
const CommandDispatcher = require('./electron/services/command-dispatcher');

let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};

const store = {
  _data: {},
  getSetting(k, def = null) { return this._data[k] !== undefined ? this._data[k] : def; },
  setSetting(k, v) { this._data[k] = v; },
  logActivity() {},
  addTimer() { return null; },
  getActiveTimers() { return []; },
  getNotes() { return []; }
};

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-disp-'));
const root = path.join(base, 'Jenna');
fs.mkdirSync(root);
const ws = new WorkspaceService({ settingsStore: store });
ws.setRoot(root);

const dispatcher = new CommandDispatcher(store, null, null, ws);

(async () => {
  console.log('== Explicit commands ==');
  let r = await dispatcher.dispatch('workspace');
  ok('workspace command shows root', r.text.includes(root));

  r = await dispatcher.dispatch('project new Workshop Plans');
  ok('project new creates + activates', r.text.includes('Workshop Plans') && ws.getActiveProject() === 'Workshop Plans');

  r = await dispatcher.dispatch('project');
  ok('project lists', r.text.includes('Workshop Plans'));

  r = await dispatcher.dispatch('project use workshop plans');
  ok('project use switches (case-insensitive)', r.text.includes('Workshop Plans'));

  console.log('== Tools ==');
  let t = await dispatcher.executeWorkspaceTool('workspace_create_project', { name: 'Garden' });
  ok('tool create_project', t.created === true && t.activeProject === 'Garden');
  await dispatcher.executeWorkspaceTool('workspace_status', {});

  t = await dispatcher.executeWorkspaceTool('workspace_write_file', { path: 'materials.md', content: '# Materials\n\n- clamps\n' });
  ok('tool write_file creates', t.ok === true && t.created === true && t.absolutePath);

  t = await dispatcher.executeWorkspaceTool('workspace_read_file', { path: 'materials.md' });
  ok('tool read_file returns revision', t.revision && t.content.includes('clamps'));

  t = await dispatcher.executeWorkspaceTool('workspace_write_file', { path: 'materials.md', content: '# Materials\n\n- clamps\n- safety glasses\n', expected_revision: t.revision });
  ok('tool write with revision saves', t.ok === true && t.created === false && t.previousVersionArchived);

  t = await dispatcher.executeWorkspaceTool('workspace_write_file', { path: 'materials.md', content: 'clobber' });
  ok('tool write without revision conflicts', t.conflict === true && t.instruction);

  t = await dispatcher.executeWorkspaceTool('workspace_write_file', { path: '../evil.md', content: 'x' });
  ok('tool write traversal rejected', !!t.error);

  t = await dispatcher.executeWorkspaceTool('workspace_list_files', { query: 'material' });
  ok('tool list_files filters', t.count === 1 && t.files[0].path === 'materials.md');

  t = await dispatcher.executeWorkspaceTool('workspace_write_file', { path: 'x.exe', content: 'x' });
  ok('tool write unsupported type rejected', !!t.error && t.error.includes('not a supported'));

  console.log('== No-workspace behavior ==');
  const bare = new CommandDispatcher(store, null, null, null);
  r = await bare.dispatch('workspace');
  ok('workspace command without service degrades gracefully', /unavailable/i.test(r.text));

  console.log('');
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });