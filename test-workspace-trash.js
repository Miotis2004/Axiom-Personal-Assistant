/**
 * Workspace removal tests — move-to-Recycle-Bin support (no Electron, no LLM).
 * The trasher is a recorder stand-in for shell.trashItem; real Recycle Bin
 * behaviour is covered by the AXIOM_VERIFY_TRASH hook in the Electron app.
 * Run: node test-workspace-trash.js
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
const expectThrow = (name, fn, codePart) => {
  try {
    fn();
    ok(name, false, 'did not throw');
  } catch (e) {
    ok(name, !codePart || e.message.includes(codePart) || (e.code || '').includes(codePart), e.message);
  }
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

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-trash-'));
const root = path.join(base, 'Jenna');
fs.mkdirSync(root);
const trashed = [];
const ws = new WorkspaceService({
  settingsStore: store,
  trashItem: async (p) => {
    trashed.push(p);
    // Simulate the OS move: remove from the workspace.
    fs.rmSync(p, { recursive: true, force: true });
  }
});
ws.setRoot(root);
ws.createProject('Workshop Plans');
ws.writeFile('Workshop Plans', 'drafts/old-checklist.md', '# Old checklist\n');
ws.writeFile('Workshop Plans', 'drafts/notes.txt', 'keep me\n');
ws.writeFile('Workshop Plans', 'keep.md', 'stays\n');

const dispatcher = new CommandDispatcher(store, null, null, ws);

(async () => {
  console.log('== Target resolution ==');
  let t = ws.resolveTrashTarget(null, 'drafts/old-checklist.md');
  ok('resolves file inside active project',
    t.kind === 'file' && t.absolutePath === path.join(root, 'Workshop Plans', 'drafts', 'old-checklist.md')
    && t.path === 'Workshop Plans/drafts/old-checklist.md');

  t = ws.resolveTrashTarget(null, 'Workshop Plans');
  ok('project name resolves to the folder itself',
    t.kind === 'folder' && t.projectFolder === 'Workshop Plans' && t.childCount >= 3,
    `childCount=${t.childCount}`);

  t = ws.resolveTrashTarget(null, 'Workshop Plans/drafts');
  ok('subfolder resolves with child count', t.kind === 'folder' && t.childCount === 2);

  expectThrow('workspace root itself rejected (".")', () => ws.resolveTrashTarget(null, '.'), 'cannot be removed');
  expectThrow('traversal rejected', () => ws.resolveTrashTarget(null, '../elsewhere'), 'traversal');
  expectThrow('absolute path rejected', () => ws.resolveTrashTarget(null, 'C:\\Windows\\notepad.exe'), 'Absolute');
  expectThrow('history folder rejected', () => ws.resolveTrashTarget(null, '.axiom-history'), 'history folder');
  expectThrow('missing target rejected', () => ws.resolveTrashTarget(null, 'nope/missing.md'), 'not found');

  // Junction pointing outside the workspace
  const outside = path.join(base, 'outside-target');
  fs.mkdirSync(outside);
  const link = path.join(root, 'Workshop Plans', 'escape-link');
  fs.symlinkSync(outside, link, 'junction');
  expectThrow('junction escape rejected', () => ws.resolveTrashTarget(null, 'escape-link'), 'outside the workspace');
  fs.unlinkSync(link);

  console.log('== Confirmation flow (tool path) ==');
  let r = await dispatcher.executeWorkspaceTool('workspace_trash', { path: 'drafts/old-checklist.md' });
  ok('first call asks for confirmation, touches nothing',
    r.confirmation_required === true && !!r.confirm_token
    && fs.existsSync(path.join(root, 'Workshop Plans', 'drafts', 'old-checklist.md'))
    && trashed.length === 0);
  ok('confirmation shows the exact absolute path', r.absolutePath.endsWith('old-checklist.md'));

  r = await dispatcher.executeWorkspaceTool('workspace_trash', { path: 'drafts/old-checklist.md', confirm_token: 'wrong-token' });
  ok('wrong token refused, item still in place', !!r.error && trashed.length === 0 && dispatcher._pendingTrash === null);

  r = await dispatcher.executeWorkspaceTool('workspace_trash', { path: 'drafts/old-checklist.md' });
  const token = r.confirm_token;
  r = await dispatcher.executeWorkspaceTool('workspace_trash', { path: 'keep.md', confirm_token: token });
  ok('token bound to its target refuses a different path', !!r.error && trashed.length === 0
    && fs.existsSync(path.join(root, 'Workshop Plans', 'keep.md')));

  r = await dispatcher.executeWorkspaceTool('workspace_trash', { path: 'drafts/old-checklist.md' });
  r = await dispatcher.executeWorkspaceTool('workspace_trash', { path: 'drafts/old-checklist.md', confirm_token: r.confirm_token });
  ok('confirmed token moves the file via the trasher',
    r.ok === true && trashed.length === 1
    && trashed[0] === path.join(root, 'Workshop Plans', 'drafts', 'old-checklist.md')
    && !fs.existsSync(path.join(root, 'Workshop Plans', 'drafts', 'old-checklist.md')));

  r = await dispatcher.executeWorkspaceTool('workspace_trash', { path: 'drafts/notes.txt', confirm_token: token });
  ok('token is single-use', !!r.error && trashed.length === 1);

  console.log('== Folder confirmation notes ==');
  r = await dispatcher.executeWorkspaceTool('workspace_trash', { path: 'drafts' });
  ok('folder confirmation states contents are included',
    r.confirmation_required === true && r.kind === 'folder' && /inside it/i.test(r.contents_note || ''),
    r.contents_note);
  r = await dispatcher.executeWorkspaceTool('workspace_trash', { path: 'drafts', confirm_token: r.confirm_token });
  ok('confirmed folder move includes children',
    r.ok === true && !fs.existsSync(path.join(root, 'Workshop Plans', 'drafts')));

  console.log('== Explicit typed commands ==');
  let d = await dispatcher.dispatch('remove Workshop Plans/keep.md');
  ok('remove command asks for confirmation with the path',
    /Recycle Bin/.test(d.text) && d.text.includes('keep.md') && /confirm/i.test(d.text) && dispatcher._pendingTrash);
  d = await dispatcher.dispatch('cancel');
  ok('cancel keeps the file',
    /nothing was removed/i.test(d.text) && dispatcher._pendingTrash === null
    && fs.existsSync(path.join(root, 'Workshop Plans', 'keep.md')));

  d = await dispatcher.dispatch('delete the Workshop Plans keep.md file');
  // "keep.md" with the trailing "file" stripped → still resolves? It will not
  // match; expect a friendly not-found rather than a crash.
  ok('malformed remove request handled gracefully', /could not remove|not found|confirm/i.test(d.text), d.text);

  d = await dispatcher.dispatch('remove Workshop Plans/keep.md');
  d = await dispatcher.dispatch('confirm');
  ok('typed confirm moves the file',
    /Recycle Bin/.test(d.text) && !fs.existsSync(path.join(root, 'Workshop Plans', 'keep.md')));

  d = await dispatcher.dispatch('remove Workshop Plans/drafts');
  // arm again for the unrelated-reply check
  d = await dispatcher.dispatch('what time is it');
  ok('unrelated reply disarms the pending removal', dispatcher._pendingTrash === null);

  console.log('== Failure handling ==');
  fs.mkdirSync(path.join(root, 'Workshop Plans', 'drafts2'));
  fs.writeFileSync(path.join(root, 'Workshop Plans', 'drafts2', 'a.txt'), 'a');
  const ws2 = new WorkspaceService({
    settingsStore: store,
    trashItem: async () => { throw new Error('volume not writable'); }
  });
  ws2.setRoot(root);
  const disp2 = new CommandDispatcher(store, null, null, ws2);
  r = await disp2.executeWorkspaceTool('workspace_trash', { path: 'drafts2' });
  const rr = await disp2.executeWorkspaceTool('workspace_trash', { path: 'drafts2', confirm_token: r.confirm_token });
  ok('trash failure is reported and the item stays in place',
    !!rr.error && /volume not writable/.test(rr.error)
    && fs.existsSync(path.join(root, 'Workshop Plans', 'drafts2', 'a.txt')));

  console.log('== Active-project clearing ==');
  // Active project is "Workshop Plans"; removing it clears the selection.
  const before = ws.getActiveProject();
  r = await dispatcher.executeWorkspaceTool('workspace_trash', { path: 'Workshop Plans' });
  r = await dispatcher.executeWorkspaceTool('workspace_trash', { path: 'Workshop Plans', confirm_token: r.confirm_token });
  ok('removing the active project clears the selection',
    r.ok === true && r.clearedActiveProject === true && before === 'Workshop Plans' && ws.getActiveProject() === null,
    `active=${ws.getActiveProject()}`);

  console.log('== Subfolder of active project keeps selection ==');
  ws.createProject('Shelf Build');
  ws.writeFile('Shelf Build', 'plans/notes.md', 'x\n');
  r = await dispatcher.executeWorkspaceTool('workspace_trash', { path: 'plans' });
  r = await dispatcher.executeWorkspaceTool('workspace_trash', { path: 'plans', confirm_token: r.confirm_token });
  ok('removing a subfolder keeps the active project',
    r.ok === true && r.clearedActiveProject === false && ws.getActiveProject() === 'Shelf Build');

  console.log('== Service-level guard rails ==');
  const bare = new WorkspaceService({ settingsStore: store });
  bare.setRoot(root);
  let guardErr = null;
  try { await bare.moveToTrash(null, 'anything'); } catch (e) { guardErr = e; }
  ok('moveToTrash without a trasher refuses', !!guardErr && /not available/i.test(guardErr.message));

  console.log('');
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });