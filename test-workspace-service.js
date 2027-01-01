/**
 * Unit tests for electron/services/workspace-service.js
 * Run: node test-workspace-service.js
 *
 * No Electron needed — the service takes any settings store with
 * getSetting/setSetting, so tests use an in-memory fake plus temp folders.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const WorkspaceService = require('./electron/services/workspace-service');

let passed = 0, failed = 0;
const failures = [];

function ok(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; failures.push(name + (detail ? ` — ${detail}` : '')); console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

function expectReject(name, fn, codePart) {
  try {
    fn();
    ok(name, false, 'expected a rejection but the call succeeded');
  } catch (e) {
    const code = e.code || '';
    ok(name, !codePart || code.includes(codePart), `rejected with code "${code}" (wanted "${codePart}"): ${e.message}`);
  }
}

function makeStore(initial = {}) {
  const data = { ...initial };
  return {
    getSetting: (k, def = null) => (data[k] !== undefined ? data[k] : def),
    setSetting: (k, v) => { data[k] = v; },
    _data: data
  };
}

// Fresh workspace per scenario group
function freshWorkspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'axiom-ws-'));
  const root = path.join(base, 'Workspace');
  fs.mkdirSync(root);
  const store = makeStore();
  const svc = new WorkspaceService({ settingsStore: store });
  svc.setRoot(root);
  return { base, root, store, svc };
}

console.log('== Workspace root selection ==');
{
  const { base, root, svc } = freshWorkspace();
  ok('root stored as realpath', fs.realpathSync(svc.getRoot()) === fs.realpathSync(root));
  expectReject('setRoot rejects missing folder', () => svc.setRoot(path.join(base, 'nope')), 'not-found');
  // Restart simulation: a new service over the same store sees the root
  const svc2 = new WorkspaceService({ settingsStore: svc.settings });
  ok('root persists across "restart" (same store)', svc2.getRoot() === svc.getRoot());
}

console.log('== Projects ==');
{
  const { svc } = freshWorkspace();
  const p = svc.createProject('Workshop Plans');
  ok('createProject creates folder', fs.existsSync(path.join(svc.getRoot(), 'Workshop Plans')));
  ok('createProject activates it', svc.getActiveProject() === 'Workshop Plans');
  ok('createProject reports created', p.created === true);
  svc.createProject('Garden Stuff');
  ok('listProjects lists both, sorted', JSON.stringify(svc.listProjects()) === JSON.stringify(['Garden Stuff', 'Workshop Plans']));
  expectReject('project name with traversal rejected', () => svc.createProject('../evil'), 'unsafe-path');
  expectReject('project name with separator rejected', () => svc.createProject('a\\b'), 'unsafe-path');
  expectReject('setActiveProject to missing project rejected', () => svc.setActiveProject('Nope'), 'project-not-found');
  svc.setActiveProject('Garden Stuff');
  ok('setActiveProject switches', svc.getActiveProject() === 'Garden Stuff');
}

console.log('== File create / read / update ==');
{
  const { svc } = freshWorkspace();
  svc.createProject('Workshop Plans');
  const w = svc.writeFile(null, 'materials-checklist.md', '# Materials Checklist\n\n- clamps\n');
  ok('write creates file on disk', fs.existsSync(path.join(svc.getRoot(), 'Workshop Plans', 'materials-checklist.md')));
  ok('write reports created', w.ok && w.created === true);
  ok('write returns revision', typeof w.revision === 'string' && w.revision.length === 16);

  const r = svc.readFile(null, 'materials-checklist.md');
  ok('read returns content', r.content.includes('clamps'));
  ok('read revision matches write revision', r.revision === w.revision);

  // Update with correct revision
  const u = svc.writeFile(null, 'materials-checklist.md', r.content + '- safety glasses\n', { expectedRevision: r.revision });
  ok('update with correct revision succeeds', u.ok === true && u.created === false);
  ok('update bumps revision', u.revision !== r.revision);
  ok('update archives previous version', typeof u.previousVersion === 'string' && u.previousVersion.startsWith('.axiom-history/'));
  const hist = fs.readdirSync(path.join(svc.getRoot(), '.axiom-history', 'Workshop Plans'));
  ok('history file exists on disk', hist.length === 1 && hist[0].endsWith('.md'));
  const archived = fs.readFileSync(path.join(svc.getRoot(), '.axiom-history', 'Workshop Plans', hist[0]), 'utf8');
  ok('archived version has OLD content', archived.includes('clamps') && !archived.includes('safety glasses'));

  // Update without revision on existing file → conflict-style refusal
  const noRev = svc.writeFile(null, 'materials-checklist.md', 'clobbered');
  ok('update without revision is refused (no clobber)', noRev.conflict === true);
  ok('file unchanged after refused update', svc.readFile(null, 'materials-checklist.md').content.includes('safety glasses'));
}

console.log('== Conflict detection (external change between read and save) ==');
{
  const { svc } = freshWorkspace();
  svc.createProject('Workshop Plans');
  svc.writeFile(null, 'checklist.md', '- clamps\n');
  const read = svc.readFile(null, 'checklist.md');           // Jenna reads (records revision)
  fs.writeFileSync(path.join(svc.getRoot(), 'Workshop Plans', 'checklist.md'), '- clamps\n- EXTERNAL EDIT\n', 'utf8'); // external change
  const result = svc.writeFile(null, 'checklist.md', read.content + '- Jenna edit\n', { expectedRevision: read.revision });
  ok('stale revision reports conflict', result.conflict === true);
  const onDisk = fs.readFileSync(path.join(svc.getRoot(), 'Workshop Plans', 'checklist.md'), 'utf8');
  ok('external change preserved on disk', onDisk.includes('EXTERNAL EDIT') && !onDisk.includes('Jenna edit'));
  ok('conflict payload carries current content', result.currentContent && result.currentContent.includes('EXTERNAL EDIT'));
}

console.log('== History restore ==');
{
  const { svc } = freshWorkspace();
  svc.createProject('P');
  svc.writeFile(null, 'a.txt', 'version one\n');
  const r2 = svc.readFile(null, 'a.txt');
  svc.writeFile(null, 'a.txt', 'version two\n', { expectedRevision: r2.revision });
  const hist = svc.listHistory(null, 'a.txt');
  ok('listHistory finds the archived version', hist.versions.length === 1);
  const restored = svc.restoreVersion(null, 'a.txt', hist.versions[0].file);
  ok('restore succeeds', restored.ok === true);
  ok('file content restored', svc.readFile(null, 'a.txt').content === 'version one\n');
  ok('restore archived the replaced version too', svc.listHistory(null, 'a.txt').versions.length === 2);
}

console.log('== Path safety: traversal / absolute / reserved ==');
{
  const { base, root, svc } = freshWorkspace();
  svc.createProject('P');
  expectReject('".." traversal rejected', () => svc.writeFile(null, '../evil.txt', 'x'), 'unsafe-path');
  expectReject('"..\\.." traversal rejected', () => svc.writeFile(null, '..\\..\\evil.txt', 'x'), 'unsafe-path');
  expectReject('nested ".." rejected', () => svc.writeFile(null, 'sub/../../evil.txt', 'x'), 'unsafe-path');
  expectReject('absolute drive path rejected', () => svc.writeFile(null, 'C:\\Windows\\evil.txt', 'x'), 'unsafe-path');
  expectReject('UNC path rejected', () => svc.readFile(null, '\\\\server\\share\\f.txt'), 'unsafe-path');
  expectReject('read via ".." rejected', () => svc.readFile(null, '../secret.txt'), 'unsafe-path');
  expectReject('history folder not reachable', () => svc.readFile(null, '.axiom-history/P/x.txt'), 'unsafe-path');
  expectReject('reserved device name rejected', () => svc.writeFile(null, 'NUL.txt', 'x'), 'unsafe-path');
  expectReject('unsupported extension rejected', () => svc.writeFile(null, 'payload.exe', 'x'), 'unsupported-type');
  expectReject('binary-ish extension rejected', () => svc.writeFile(null, 'image.png', 'x'), 'unsupported-type');
  ok('no evil files created outside workspace', !fs.existsSync(path.join(base, 'evil.txt')) && !fs.existsSync(path.join(root, '..', 'evil.txt')));
  // Allowed types round-trip
  for (const f of ['a.md', 'b.txt', 'c.csv', 'd.json', 'e.js', 'f.py', 'Makefile']) {
    const w = svc.writeFile(null, f, 'x');
    ok(`allowed type accepted: ${f}`, w.ok === true);
  }
}

console.log('== Path safety: symlinks and junctions ==');
{
  const { base, root, svc } = freshWorkspace();
  svc.createProject('P');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret', 'utf8');

  // Directory junction inside the project pointing outside the workspace
  const junctionPath = path.join(root, 'P', 'linked');
  let junctionMade = false;
  try {
    fs.symlinkSync(outside, junctionPath, 'junction');
    junctionMade = true;
  } catch (e) {
    try {
      fs.symlinkSync(outside, junctionPath); // fall back to plain symlink (dir)
      junctionMade = true;
    } catch (e2) { console.log('  (skip: could not create junction/symlink:', e2.message + ')'); }
  }
  if (junctionMade) {
    expectReject('write through junction pointing outside rejected',
      () => svc.writeFile(null, 'linked/evil.txt', 'x'), 'escape');
    expectReject('read through junction pointing outside rejected',
      () => svc.readFile(null, 'linked/secret.txt'), 'escape');
    ok('junction target outside untouched', fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8') === 'secret');
  }

  // File symlink inside the project pointing at a file outside the workspace
  const linkPath = path.join(root, 'P', 'alias.txt');
  let fileLinkMade = false;
  try {
    fs.symlinkSync(path.join(outside, 'secret.txt'), linkPath, 'file');
    fileLinkMade = true;
  } catch (e) {
    try {
      fs.symlinkSync(path.join(outside, 'secret.txt'), linkPath);
      fileLinkMade = true;
    } catch (e2) { console.log('  (skip: could not create file symlink:', e2.message + ')'); }
  }
  if (fileLinkMade) {
    expectReject('read through file symlink pointing outside rejected',
      () => svc.readFile(null, 'alias.txt'), 'escape');
  }

  // A symlink INSIDE the workspace stays allowed (containment is the rule)
  const innerDir = path.join(root, 'inner');
  fs.mkdirSync(innerDir);
  let innerLinkMade = false;
  try {
    fs.symlinkSync(innerDir, path.join(root, 'P', 'innerlink'), 'junction');
    innerLinkMade = true;
  } catch (e) { /* skip on systems without junction support */ }
  if (innerLinkMade) {
    let allowed = true;
    try { svc.writeFile(null, 'innerlink/ok.txt', 'fine'); } catch (e) { allowed = false; }
    ok('link pointing INSIDE workspace is allowed', allowed);
  }
}

console.log('== Listing ==');
{
  const { svc } = freshWorkspace();
  svc.createProject('P');
  svc.writeFile(null, 'notes/todo.md', 'a');
  svc.writeFile(null, 'data.csv', 'a,b');
  svc.writeFile(null, 'app.js', 'x');
  const all = svc.listFiles(null);
  ok('listFiles recursive incl. subfolder', all.files.map(f => f.path).join(',') === 'app.js,data.csv,notes/todo.md');
  const q = svc.listFiles(null, 'todo');
  ok('listFiles query filters', q.files.length === 1 && q.files[0].path === 'notes/todo.md');
  ok('listFiles excludes history dir', !all.files.some(f => f.path.startsWith('.axiom-history')));
  const noProj = freshWorkspace(); // no project yet
  expectReject('listFiles without project rejected', () => noProj.svc.listFiles(null), 'no-project');
}

console.log('== Status ==');
{
  const store = makeStore();
  const svc = new WorkspaceService({ settingsStore: store });
  ok('status before selection: not configured', svc.status().configured === false);
  const { root, store: store2, svc: svc2 } = freshWorkspace();
  svc2.createProject('P');
  const st = svc2.status();
  ok('status shows root + active project', st.configured && st.root === root && st.activeProject === 'P' && st.projects.includes('P'));
  // "restart": workspace + active project restored from settings only
  const svc3 = new WorkspaceService({ settingsStore: store2 });
  ok('workspace + active project restored after restart', svc3.status().root === root && svc3.getActiveProject() === 'P');
}

console.log('');
console.log(`${passed} passed, ${failed} failed`);
if (failures.length) {
  console.log('Failures:');
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}