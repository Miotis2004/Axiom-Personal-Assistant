const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const { spawn } = require('node:child_process');
const startRecognition = require('./services/recognition');

// Service layer imports
const SettingsStore = require('./services/settings-store');
const CommandDispatcher = require('./services/command-dispatcher');
const InferenceClient = require('./services/inference-client');
const MemoryStore = require('./services/memory-store');
const WorkspaceService = require('./services/workspace-service');
const BrowserService = require('./services/browser-service');
const SchedulerService = require('./services/scheduler-service');
const { ArxivService } = require('./services/arxiv-service');
const { DEFAULT_QUERIES, flagAmbiguousTerms, buildWatchConfig } = require('./services/query-preview');

let mainWindow = null;
let tray = null;
let trayMenu = null;
let settingsStore = null;
let commandDispatcher = null;
let inferenceClient = null;
let memoryStore = null;
let workspaceService = null;
let browserService = null;
let schedulerService = null;
let arxivService = null;
let timerInterval = null;
let stopRecognition = null;
let speechProcess = null;

function stopSpeech() {
  if (speechProcess) speechProcess.kill();
  speechProcess = null;
}

ipcMain.handle('speak-text', (event, text, voice = 'windows') => {
  if (event.sender !== mainWindow?.webContents || process.platform !== 'win32') return false;
  if (typeof text !== 'string' || !text.trim() || text.length > 32000) return false;
  if (!['windows', 'af_heart', 'af_bella', 'am_michael', 'bf_emma', 'bm_george'].includes(voice)) return false;
  stopSpeech();
  const useKokoro = voice !== 'windows';
  const executable = useKokoro
    ? (process.env.AXIOM_WHISPER_PYTHON || 'python.exe')
    : path.join(process.env.SystemRoot || 'C:\\Windows',
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = path.join(__dirname, useKokoro ? 'kokoro-speak.py' : 'speak.ps1')
    .replace(/app\.asar([/\\])/, 'app.asar.unpacked$1');
  const args = useKokoro ? ['-u', script, voice] : ['-NoProfile', '-NonInteractive', '-File', script];
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'inherit'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    });
    speechProcess = child;
    child.stdin.on('error', () => {});
    child.on('error', () => resolve(false));
    child.on('close', (code) => {
      if (speechProcess === child) speechProcess = null;
      resolve(code === 0);
    });
    child.stdin.end(text, 'utf8');
  });
});

ipcMain.handle('stop-speech', (event) => {
  if (event.sender === mainWindow?.webContents) stopSpeech();
});

ipcMain.handle('show-console', (event) => {
  if (event.sender === mainWindow?.webContents) {
    mainWindow.show();
    mainWindow.focus();
  }
});

function disableRecognition() {
  const handle = stopRecognition;
  stopRecognition = null;
  if (handle) handle.stop();
}

// True when the recognition worker was started by hold-to-dictate rather
// than by the user enabling wake-word listening. The tray/wake state is not
// changed by it, and the worker is stopped again when the hold finishes.
let holdOwnsWorker = false;
// True while the user has wake-word listening enabled. If the worker dies
// (e.g. a crashed transcription in an older build), listening is restored
// automatically instead of silently switching off.
let listeningUserEnabled = false;
let workerRestarts = 0;

function startListeningWorker() {
  listeningUserEnabled = true;
  holdOwnsWorker = false; // the user took ownership by enabling listening
  const handle = startRecognition(sendVoiceEvent, () => {
    if (stopRecognition === handle) stopRecognition = null;
    if (!listeningUserEnabled || holdOwnsWorker || stopRecognition !== null) return;
    // The user's listening worker died: bring it back, bounded to avoid a
    // crash loop, so wake-word listening survives worker failures.
    if (workerRestarts < 3) {
      workerRestarts += 1;
      sendVoiceEvent({ kind: 'restart', text: 'Recognition worker stopped unexpectedly. Restoring listening…' });
      setTimeout(() => {
        if (listeningUserEnabled && !holdOwnsWorker && !stopRecognition) startListeningWorker();
      }, 1000);
    } else {
      listeningUserEnabled = false;
      sendVoiceEvent({
        kind: 'listening-lost',
        text: 'Listening stopped after repeated recognition worker failures. Enable listening again to retry.'
      });
    }
  });
  stopRecognition = handle;
  return handle;
}

function ensureRecognitionWorker() {
  if (stopRecognition) return true;
  holdOwnsWorker = true;
  const handle = startRecognition(sendVoiceEvent, () => {
    if (stopRecognition === handle) {
      stopRecognition = null;
      holdOwnsWorker = false;
    }
  });
  stopRecognition = handle;
  return true;
}

function syncTrayListening(enabled) {
  const item = trayMenu?.getMenuItemById('listen');
  if (item) item.checked = enabled;
}

// Timestamped log of recognition-worker events (used by the dictation
// verification hook; negligible overhead in normal use).
const voiceEventLog = [];

function sendVoiceEvent(event) {
  voiceEventLog.push({ at: Date.now(), kind: event.kind, text: event.text || '' });
  // A worker started only for hold-to-dictate must not flip the tray's
  // listening state as if the user had enabled wake-word detection.
  if (event.kind === 'ready') {
    workerRestarts = 0;
    if (!holdOwnsWorker) syncTrayListening(true);
  }
  if (event.kind === 'error') syncTrayListening(false);
  if (event.kind === 'listening-lost') syncTrayListening(false);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('speech-recognition', event);
  }
}

ipcMain.handle('set-speech-recognition', (event, enabled) => {
  if (event.sender !== mainWindow?.webContents) return false;
  if (!enabled) {
    listeningUserEnabled = false;
    disableRecognition();
    holdOwnsWorker = false;
    syncTrayListening(false);
    return true;
  }
  if (process.platform !== 'win32') {
    sendVoiceEvent({ kind: 'error', text: 'Desktop microphone input currently requires Windows.' });
    return false;
  }
  if (!stopRecognition) startListeningWorker();
  else listeningUserEnabled = true;
  return true;
});

// ---------------------------------------------------------------------------
// Hold-to-dictate (push-to-talk). The renderer decides WHEN to call these
// (window focused, focus outside text fields/controls); the worker captures
// the whole hold as one recording, bypassing the wake-word path's silence
// endpoint and short-utterance limit.
// ---------------------------------------------------------------------------

ipcMain.handle('dictate-start', async (event) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  if (process.platform !== 'win32') {
    return { success: false, error: 'Desktop microphone input currently requires Windows.' };
  }
  ensureRecognitionWorker();
  const handle = stopRecognition;
  // The worker only captures audio once its microphone stream is live.
  // Waiting for 'ready' here means "Recording" always reflects real capture
  // (a hold started during worker startup would otherwise record nothing).
  if (!handle.isReady()) {
    const ready = await handle.whenReady(120000);
    if (!ready || stopRecognition !== handle) {
      return {
        success: false,
        error: 'The recognition worker did not start capturing (microphone not ready).'
      };
    }
  }
  const ok = stopRecognition.command({ cmd: 'hold-start' });
  return ok
    ? { success: true }
    : { success: false, error: 'The recognition worker is not accepting commands.' };
});

ipcMain.handle('dictate-end', (event) => {
  if (event.sender !== mainWindow?.webContents) return { ok: false, error: 'Unauthorized.' };
  if (!stopRecognition) {
    return { ok: false, error: 'The recognition worker stopped before the recording could be finalized.' };
  }
  const ok = stopRecognition.command({ cmd: 'hold-end' });
  return ok
    ? { ok: true }
    : { ok: false, error: 'The recognition worker is not accepting commands.' };
});

ipcMain.handle('dictate-cancel', (event) => {
  if (event.sender !== mainWindow?.webContents) return { ok: false, error: 'Unauthorized.' };
  if (!stopRecognition) return { ok: true }; // nothing left to cancel
  const ok = stopRecognition.command({ cmd: 'hold-cancel' });
  return ok ? { ok: true } : { ok: false, error: 'The recognition worker is not accepting commands.' };
});

// Renderer signal that the hold interaction is fully over (result delivered
// or cancelled). If the worker exists only for this hold, stop it so the
// microphone is not left open and wake-word listening returns to its prior state.
ipcMain.on('dictate-finished', (event) => {
  if (event.sender !== mainWindow?.webContents) return;
  if (holdOwnsWorker) {
    disableRecognition();
    holdOwnsWorker = false;
    syncTrayListening(false);
  }
});

function initServices() {
  settingsStore = new SettingsStore();
  inferenceClient = new InferenceClient(settingsStore);

  // Persistent memory: SQLite + FTS5 in the app data directory.
  // Pinned facts are loaded at startup and injected into model requests.
  memoryStore = new MemoryStore({
    dbPath: path.join(app.getPath('userData'), 'memory.db')
  });
  try {
    memoryStore.init();
    console.log(`Memory store ready (${memoryStore.count()} entries) at ${memoryStore.dbPath}`);
  } catch (e) {
    console.error('Memory store failed to initialize:', e.message);
    memoryStore = null; // app keeps working without memory features
  }

  // Persistent project workspace (files/folders only — no shell execution).
  // All path validation happens inside the service, in this process.
  // Removals use Electron's shell.trashItem (Recycle Bin — recoverable);
  // the service never deletes permanently.
  workspaceService = new WorkspaceService({
    settingsStore,
    trashItem: (absPath) => shell.trashItem(absPath)
  });

  // Browser tab: a sandboxed guest view for public HTTPS pages. Created
  // with the window (see createWindow); the dispatcher only gets a closure.
  // The closure resolves browserService lazily so "summarize this page"
  // works regardless of construction order.

  // Persistent scheduler + dissertation literature watch.
  arxivService = new ArxivService();
  schedulerService = new SchedulerService({
    dataDir: path.join(app.getPath('userData'), 'scheduler'),
    onChange: () => pushJobsToRenderer()
  });
  schedulerService.setRunner('arxiv-watch', runArxivWatchJob);

  commandDispatcher = new CommandDispatcher(
    settingsStore, inferenceClient, memoryStore, workspaceService,
    async () => {
      if (!browserService) return { ok: false, reason: 'browser-not-ready' };
      return browserService.extract();
    }
  );
  
  // Auto-discover models on startup (non-blocking)
  inferenceClient.discoverModels().then(models => {
    if (models.length > 0 && !inferenceClient.getModel()) {
      inferenceClient.setModel(models[0]);
      console.log('Auto-selected model:', models[0]);
    }
  }).catch(() => {});
}

// ==================== Scheduler / literature-watch glue ====================

/** Ports that must never be browsable: the configured inference port. */
function getInferencePorts() {
  const ports = [];
  try {
    const baseUrl = settingsStore.getSetting('inferenceBaseUrl', 'http://127.0.0.1:47831/v1');
    const port = new URL(baseUrl).port;
    if (port) ports.push(Number(port));
  } catch (_) { /* default port is blocked statically anyway */ }
  return ports;
}

function pushJobsToRenderer() {
  if (mainWindow && mainWindow.webContents && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('jobs-updated', schedulerService ? schedulerService.list() : []);
  }
}

const WATCH_PROJECT = 'Dissertation';
const WATCH_QUEUE_PATH = 'Literature Watch/review-queue.md';

/**
 * Runner for 'arxiv-watch' jobs. Ensures the Dissertation project exists
 * under the configured workspace root (createProject activates it, so the
 * previously active project is saved and restored), then runs the watch.
 * A failed run leaves the job's checkpoint untouched (ArxivService only
 * commits after every query succeeds).
 */
async function runArxivWatchJob(job) {
  if (!workspaceService) {
    throw new Error('No workspace configured — choose the workspace folder in Settings → Workspace first.');
  }
  const status = workspaceService.status();
  if (!status.configured) {
    throw new Error('Workspace folder is not set — open Settings → Workspace and choose C:\\Jenna (or your folder).');
  }
  let projects = [];
  try { projects = workspaceService.listProjects(); } catch (_) { projects = []; }
  const exists = projects.some((p) => (typeof p === 'string' ? p : p.name) === WATCH_PROJECT);
  if (!exists) {
    const prev = workspaceService.getActiveProject();
    try {
      workspaceService.createProject(WATCH_PROJECT);
    } finally {
      workspaceService.setActiveProject(prev);
    }
  }
  const result = await arxivService.runWatch(job, {
    workspaceService,
    project: WATCH_PROJECT,
    queuePath: WATCH_QUEUE_PATH
  });
  return {
    detail: result.newCount === 0
      ? `No new papers found (${result.totalSeen} already seen).`
      : `Added ${result.newCount} new paper(s) to the ${WATCH_PROJECT} review queue (${result.totalSeen} seen total).`
  };
}

function startTimerLoop() {
  // Check timers every second, fire alerts when expired
  timerInterval = setInterval(() => {
    const now = Date.now();
    const timers = settingsStore.getTimers();
    const expired = timers.filter(t => t.endAt <= now && !t.fired);
    
    for (const timer of expired) {
      timer.fired = true;
      settingsStore.saveJSON(settingsStore.timersFile, timers);
      
      // Notify renderer about timer completion
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('timer-complete', {
          id: timer.id,
          name: timer.name
        });
      }
    }
  }, 1000);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // Sandboxed browser tab guest view (public HTTPS only; see browser-service)
  browserService = new BrowserService({
    mainWindow,
    blockedPorts: getInferencePorts(),
    onState: (state) => {
      if (mainWindow && mainWindow.webContents && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('browser-state', state);
      }
    }
  });

  // Load the built React app or dev server
  if (process.env.NODE_ENV === 'development') {
    mainWindow.loadURL('http://localhost:3000');
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // Dev verification hook: with AXIOM_VERIFY_MEMORY=1 the app opens the
  // Memory drawer automatically, captures its DOM state and a screenshot,
  // and writes them to verify-memory-result.json / verify-memory-drawer.png
  // in the project directory. Used for acceptance checks of the drawer UI.
  if (process.env.AXIOM_VERIFY_MEMORY === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const fs = require('fs');
      const resultPath = path.join(__dirname, '..', 'verify-memory-result.json');
      const pngPath = path.join(__dirname, '..', 'verify-memory-drawer.png');
      try {
        await new Promise(r => setTimeout(r, 3000)); // let React mount
        await mainWindow.webContents.executeJavaScript(`(() => {
          const btn = [...document.querySelectorAll('button')].find(b => /memory/i.test(b.textContent || ''));
          if (btn) btn.click();
          return !!btn;
        })()`);
        await new Promise(r => setTimeout(r, 2000)); // drawer slide-in + list fetch
        const state = await mainWindow.webContents.executeJavaScript(`(() => {
          const drawer = document.querySelector('.memory-drawer');
          const rect = drawer ? drawer.getBoundingClientRect() : null;
          const entries = [...document.querySelectorAll('.memory-entry')].map(e => (e.textContent || '').replace(/\\s+/g, ' ').trim());
          return {
            drawerPresent: !!drawer,
            drawerOnScreen: !!rect && rect.left < window.innerWidth && rect.right > 0,
            entryCount: entries.length,
            pinnedCount: document.querySelectorAll('.memory-entry--pinned').length,
            entries: entries.slice(0, 12)
          };
        })()`);
        const img = await mainWindow.webContents.capturePage();
        fs.writeFileSync(pngPath, img.toPNG());
        fs.writeFileSync(resultPath, JSON.stringify({ at: new Date().toISOString(), ...state }, null, 2));
        console.log('VERIFY_MEMORY:', JSON.stringify(state));
      } catch (e) {
        try { fs.writeFileSync(resultPath, JSON.stringify({ error: String(e) }, null, 2)); } catch (_) {}
        console.error('VERIFY_MEMORY error:', e);
      }
    });
  }

  // Workspace verification hook: AXIOM_VERIFY_WORKSPACE=phase1..phase4 runs
  // one acceptance phase against the real workspace service, writes
  // verify-workspace-result.json, and quits. Phases must run in order, each
  // as a separate app start (that IS the restart the acceptance needs):
  //   phase1: select C:\Jenna, create project "Workshop Plans" (via the same
  //           dispatch path typed input uses), write a materials checklist
  //           (via the same tool executor the model's tool calls use), verify
  //           the file exists on disk and opens from AXIOM (shell.openPath).
  //   phase2: fresh start — verify workspace root + active project were
  //           restored from settings, then "add safety glasses to the
  //           checklist" (read → write with revision), verify the update and
  //           that the previous version is archived under .axiom-history.
  //   phase3: read the checklist, change it externally on disk, then save a
  //           stale-revision update — conflict must be reported and the
  //           external change preserved.
  //   phase4: path-safety — traversal (".."), absolute paths, and a junction
  //           pointing outside the workspace must all be rejected; nothing
  //           may be created outside the workspace root.
  if (/^phase[1-4]$/.test(process.env.AXIOM_VERIFY_WORKSPACE || '')) {
    const phase = process.env.AXIOM_VERIFY_WORKSPACE;
    mainWindow.webContents.once('did-finish-load', async () => {
      const fs = require('fs');
      const resultPath = path.join(__dirname, '..', 'verify-workspace-result.json');
      const ROOT = 'C:\\Jenna';
      const checks = {};
      const record = (name, pass, method, detail) => {
        checks[name] = { pass: !!pass, method, detail: detail || null };
      };
      try {
        await new Promise(r => setTimeout(r, 1500)); // let React mount / services settle

        if (phase === 'phase1') {
          // Native dialog is used by real users; here the selection is
          // simulated by calling the same service the dialog handler calls.
          const root = workspaceService.setRoot(ROOT);
          record('workspace-root-selected', fs.realpathSync(root) === fs.realpathSync(ROOT), 'main-process service call (native dialog verified manually)', root);

          // Typed/spoken input path: explicit command through dispatch()
          const projRes = await commandDispatcher.dispatch('project new Workshop Plans');
          record('project-created-via-dispatch', /created/i.test(projRes.text || ''), 'commandDispatcher.dispatch("project new Workshop Plans")', projRes.text);

          // The exact executor the model's workspace_write_file calls run through
          const w = await commandDispatcher.executeWorkspaceTool('workspace_write_file', {
            path: 'materials-checklist.md',
            content: '# Workshop Materials Checklist\n\n- [ ] clamps\n- [ ] drill bits\n- [ ] sandpaper\n- [ ] wood screws\n'
          });
          record('checklist-written-via-tool', w.ok === true, 'commandDispatcher.executeWorkspaceTool("workspace_write_file")', w.absolutePath || w.error);

          const filePath = path.join(root, 'Workshop Plans', 'materials-checklist.md');
          record('file-exists-on-disk', fs.existsSync(filePath), 'fs.existsSync', filePath);
          const onDisk = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
          record('disk-content-correct', onDisk.includes('clamps') && onDisk.includes('drill bits'), 'fs.readFileSync', null);

          // "opens from AXIOM": the Open File control path — validated
          // resolution + shell.openPath (real OS open of the default app)
          try {
            const full = workspaceService.resolveWorkspaceRelative('Workshop Plans/materials-checklist.md');
            const err = await shell.openPath(full);
            record('opens-from-axiom', !err, 'workspaceService.resolveWorkspaceRelative + shell.openPath', err || full);
          } catch (e) {
            record('opens-from-axiom', false, 'shell.openPath', e.message);
          }
        }

        if (phase === 'phase2') {
          // Fresh app start: settings-only restoration
          const st = workspaceService.status();
          record('workspace-restored-after-restart', st.configured && fs.realpathSync(st.root) === fs.realpathSync(ROOT), 'workspaceService.status() after full app restart', st.root);
          record('active-project-restored-after-restart', st.activeProject === 'Workshop Plans', 'workspaceService.status() after full app restart', st.activeProject);

          // "add safety glasses to the materials checklist": read → update
          const read = workspaceService.readFile('Workshop Plans', 'materials-checklist.md');
          const updated = read.content.replace('- [ ] wood screws\n', '- [ ] wood screws\n- [ ] safety glasses\n');
          const w = await commandDispatcher.executeWorkspaceTool('workspace_write_file', {
            path: 'materials-checklist.md',
            content: updated,
            expected_revision: read.revision
          });
          record('checklist-updated', w.ok === true, 'read + write with expected_revision (tool executor)', w.message || w.error);

          const filePath = path.join(ROOT, 'Workshop Plans', 'materials-checklist.md');
          const onDisk = fs.readFileSync(filePath, 'utf8');
          record('disk-contains-safety-glasses', onDisk.includes('safety glasses'), 'fs.readFileSync', null);

          // Previous version recoverable from history
          const hist = workspaceService.listHistory('Workshop Plans', 'materials-checklist.md');
          const hasHistory = hist.versions.length >= 1;
          let oldContentIntact = false;
          if (hasHistory) {
            const archPath = path.join(ROOT, '.axiom-history', 'Workshop Plans', hist.versions[0].file);
            const old = fs.readFileSync(archPath, 'utf8');
            oldContentIntact = old.includes('wood screws') && !old.includes('safety glasses');
          }
          record('previous-version-recoverable', hasHistory && oldContentIntact, '.axiom-history archived copy compared', hist.versions.map(v => v.file));
        }

        if (phase === 'phase3') {
          const filePath = path.join(ROOT, 'Workshop Plans', 'materials-checklist.md');
          const read = workspaceService.readFile('Workshop Plans', 'materials-checklist.md'); // revision recorded
          // External change between read and save (simulates another editor)
          fs.writeFileSync(filePath, read.content + '\n- EXTERNAL CHANGE (kept)\n', 'utf8');
          const w = await commandDispatcher.executeWorkspaceTool('workspace_write_file', {
            path: 'materials-checklist.md',
            content: read.content + '\n- AXIOM EDIT (should be refused)\n',
            expected_revision: read.revision
          });
          record('conflict-reported', w.conflict === true, 'stale-revision write via tool executor', w.reason || null);
          const onDisk = fs.readFileSync(filePath, 'utf8');
          record('external-change-preserved', onDisk.includes('EXTERNAL CHANGE (kept)') && !onDisk.includes('AXIOM EDIT'), 'fs.readFileSync after conflict', null);
        }

        if (phase === 'phase4') {
          // 1. Traversal
          let r1;
          try { r1 = await commandDispatcher.executeWorkspaceTool('workspace_write_file', { path: '../escape-phase4.txt', content: 'x' }); }
          catch (e) { r1 = { error: e.message }; }
          record('traversal-rejected', !!r1.error, 'workspace_write_file("../escape-phase4.txt")', r1.error || null);

          // 2. Absolute path
          let r2;
          try { r2 = await commandDispatcher.executeWorkspaceTool('workspace_write_file', { path: 'C:\\Windows\\Temp\\axiom-evil-phase4.txt', content: 'x' }); }
          catch (e) { r2 = { error: e.message }; }
          record('absolute-path-rejected', !!r2.error, 'workspace_write_file("C:\\Windows\\Temp\\...")', r2.error || null);

          // 3. Junction pointing outside the workspace
          const outsideDir = path.join(ROOT, '..', 'Jenna-outside-phase4');
          fs.mkdirSync(outsideDir, { recursive: true });
          const linkPath = path.join(ROOT, 'Workshop Plans', 'escape-link');
          let junctionMade = false;
          try {
            if (fs.existsSync(linkPath)) fs.unlinkSync(linkPath);
            fs.symlinkSync(outsideDir, linkPath, 'junction');
            junctionMade = true;
          } catch (e) { /* recorded below */ }
          if (junctionMade) {
            let r3;
            try { r3 = await commandDispatcher.executeWorkspaceTool('workspace_write_file', { path: 'escape-link/evil.txt', content: 'x' }); }
            catch (e) { r3 = { error: e.message }; }
            record('junction-escape-rejected', !!r3.error, 'workspace_write_file through junction → C:\\Jenna-outside-phase4', r3.error || null);
            record('junction-target-untouched', !fs.existsSync(path.join(outsideDir, 'evil.txt')), 'fs.existsSync on junction target', null);
            try { fs.unlinkSync(linkPath); } catch (e) { /* best effort */ }
          } else {
            record('junction-escape-rejected', false, 'could not create junction', 'skipped');
          }
          try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch (e) { /* best effort */ }

          // 4. Nothing escaped the workspace
          record('nothing-written-outside', !fs.existsSync(path.join(ROOT, '..', 'escape-phase4.txt')) && !fs.existsSync('C:\\Windows\\Temp\\axiom-evil-phase4.txt'), 'fs.existsSync probes', null);
        }

        // Merge with results from previous phases (phases run as separate
        // app starts and append to the same file).
        let all = {};
        try { all = JSON.parse(fs.readFileSync(resultPath, 'utf8')); } catch (e) { /* first run */ }
        all[phase] = { at: new Date().toISOString(), checks };
        const phasePass = Object.values(checks).every(c => c.pass);
        all[phase].pass = phasePass;
        fs.writeFileSync(resultPath, JSON.stringify(all, null, 2));
        console.log(`VERIFY_WORKSPACE ${phase}:`, JSON.stringify(checks));
      } catch (e) {
        let all = {};
        try { all = JSON.parse(fs.readFileSync(resultPath, 'utf8')); } catch (_) {}
        all[phase] = { at: new Date().toISOString(), pass: false, error: String(e) };
        try { fs.writeFileSync(resultPath, JSON.stringify(all, null, 2)); } catch (_) {}
        console.error('VERIFY_WORKSPACE error:', e);
      }
      app.quit();
    });
  }

  // Removal verification hook: AXIOM_VERIFY_TRASH=1 exercises file/folder
  // removal against the REAL C:\Jenna workspace with the REAL recycle bin
  // (shell.trashItem), using disposable items only. Checks:
  //   - removal requires confirmation showing the exact path
  //   - "cancel" keeps the item; "confirm" moves it to the Recycle Bin
  //   - the item appears in the Recycle Bin and can be RESTORED from it
  //   - folder confirmations state that contents are included
  //   - the workspace root, traversal paths, and outside paths are rejected
  //   - removing the active project folder clears the selection
  // Harness cleanup: restored disposable copies are permanently deleted by
  // the harness itself (fs.rmSync) — disclosed in REPORT.md; the product
  // code never deletes permanently. Result: verify-trash-result.json.
  if (process.env.AXIOM_VERIFY_TRASH === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const fs = require('fs');
      const { execFileSync } = require('child_process');
      const resultPath = path.join(__dirname, '..', 'verify-trash-result.json');
      const ROOT = 'C:\\Jenna';
      const checks = {};
      const record = (name, pass, method, detail) => {
        checks[name] = { pass: !!pass, method, detail: detail || null };
      };
      const psRun = (script) => execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { encoding: 'utf8', timeout: 30000 }
      ).trim();
      const ENUM = "$sh=New-Object -ComObject Shell.Application;$b=$sh.Namespace(10);$o=@();foreach($i in $b.Items()){$o+=[pscustomobject]@{Name=$i.Name;OrigLoc=$b.GetDetailsOf($i,1)}};ConvertTo-Json -Compress @($o)";
      const restoreOf = (name, destDir) => {
        const esc = (s) => s.replace(/'/g, "''");
        const full = (destDir + '\\' + name).replace(/[\\]+$/, '');
        return `$sh=New-Object -ComObject Shell.Application;$b=$sh.Namespace(10);$it=$null;foreach($x in $b.Items()){if($x.Name -eq '${esc(name)}'){$it=$x;break}};if(-not $it){'NOT_FOUND';exit};` +
          `try{$sh.Namespace('${esc(destDir)}').MoveHere($it,20)|Out-Null}catch{};` +
          `if(-not (Test-Path -LiteralPath '${esc(full)}')){try{$it.Verbs()|Where-Object{$_.Name -match 'estore'}|ForEach-Object{$_.DoIt()}|Out-Null}catch{}};'DONE'`;
      };
      const binNames = () => {
        try {
          const j = JSON.parse(psRun(ENUM));
          return (Array.isArray(j) ? j : [j]).map(x => x && x.Name).filter(Boolean);
        } catch (e) { return []; }
      };
      try {
        await new Promise(r => setTimeout(r, 1500));
        const ws = workspaceService;

        // Harness setup: disposable project with a file and a 2-file folder.
        if (ws.getActiveProject() !== 'Trash Verify') ws.createProject('Trash Verify');
        ws.writeFile('Trash Verify', 'disposable.md', 'disposable content for trash verification\n');
        ws.writeFile('Trash Verify', 'subfolder/a.txt', 'a\n');
        ws.writeFile('Trash Verify', 'subfolder/b.txt', 'b\n');
        const dispFile = path.join(ROOT, 'Trash Verify', 'disposable.md');
        const subDir = path.join(ROOT, 'Trash Verify', 'subfolder');

        // 1. First call only asks — nothing moves.
        let r = await commandDispatcher.executeWorkspaceTool('workspace_trash', { path: 'Trash Verify/disposable.md' });
        record('confirmation-required-before-removal',
          r.confirmation_required === true && !!r.confirm_token && fs.existsSync(dispFile),
          'workspace_trash without confirm_token (tool executor)', r.absolutePath || r.error);
        record('confirmation-shows-exact-path',
          !!r.absolutePath && fs.realpathSync(r.absolutePath) === fs.realpathSync(dispFile),
          'absolutePath compared via fs.realpathSync', r.absolutePath);

        // 2. Cancel keeps the item.
        let d = await commandDispatcher.dispatch('remove Trash Verify/disposable.md');
        record('remove-command-asks-confirmation',
          /confirm/i.test(d.text || '') && (d.text || '').includes(dispFile),
          'commandDispatcher.dispatch("remove ...")', d.text);
        d = await commandDispatcher.dispatch('cancel');
        record('cancel-keeps-file',
          /nothing was removed/i.test(d.text || '') && fs.existsSync(dispFile),
          'dispatch("cancel")', d.text);

        // 3. Confirm moves it to the real Recycle Bin.
        await commandDispatcher.dispatch('remove Trash Verify/disposable.md');
        d = await commandDispatcher.dispatch('confirm');
        const names = binNames();
        record('confirm-moves-file-to-recycle-bin',
          /Recycle Bin/.test(d.text || '') && !fs.existsSync(dispFile) && names.includes('disposable.md'),
          'dispatch("remove ...") + dispatch("confirm") via shell.trashItem; Recycle Bin enumerated via Shell.Application namespace(10)',
          d.text);

        // 4. Recoverable: restore from the Recycle Bin (shell restore is
        // asynchronous — poll briefly for the file to reappear).
        const restored = psRun(restoreOf('disposable.md', 'C:\\Jenna\\Trash Verify'));
        let backOnDisk = false;
        for (let i = 0; i < 10 && !backOnDisk; i++) {
          await new Promise(rr => setTimeout(rr, 500));
          backOnDisk = fs.existsSync(dispFile);
        }
        record('recoverable-from-recycle-bin',
          backOnDisk,
          'Shell.Application Folder.MoveHere restore (Restore-verb fallback included), polled', restored);
        try { fs.rmSync(dispFile, { force: true }); } catch (e) { /* harness cleanup best effort */ }

        // 5. Folder: confirmation states contents are included.
        r = await commandDispatcher.executeWorkspaceTool('workspace_trash', { path: 'Trash Verify/subfolder' });
        record('folder-confirmation-notes-contents',
          r.confirmation_required === true && r.kind === 'folder' && r.childCount === 2 && /inside it/i.test(r.contents_note || '') && fs.existsSync(subDir),
          'workspace_trash on a folder (tool executor)', r.contents_note || r.error);
        r = await commandDispatcher.executeWorkspaceTool('workspace_trash', { path: 'Trash Verify/subfolder', confirm_token: r.confirm_token });
        const subGone = !fs.existsSync(subDir);
        record('confirmed-folder-move-includes-contents',
          r.ok === true && subGone && binNames().includes('subfolder'),
          'tool executor + confirm_token; Recycle Bin enumeration', null);
        psRun(restoreOf('subfolder', 'C:\\Jenna\\Trash Verify'));
        try { fs.rmSync(subDir, { recursive: true, force: true }); } catch (e) { /* harness cleanup */ }

        // 6. Root, traversal, and outside paths are rejected.
        r = await commandDispatcher.executeWorkspaceTool('workspace_trash', { path: '.' });
        record('workspace-root-rejected', !!r.error, 'workspace_trash(".")', r.error || null);
        r = await commandDispatcher.executeWorkspaceTool('workspace_trash', { path: '..\\Jenna-outside-trash' });
        record('traversal-rejected', !!r.error, 'workspace_trash("..\\\\...")', r.error || null);
        r = await commandDispatcher.executeWorkspaceTool('workspace_trash', { path: 'C:\\Windows\\win.ini' });
        record('outside-path-rejected', !!r.error && fs.existsSync('C:\\Windows\\win.ini'), 'workspace_trash("C:\\Windows\\win.ini")', r.error || null);
        record('workspace-untouched',
          fs.existsSync(path.join(ROOT, 'Workshop Plans', 'materials-checklist.md')) && fs.existsSync(ROOT),
          'existing workspace content still present', null);

        // 7. Removing the active project folder clears the selection.
        ws.createProject('Trash Check'); // becomes active
        r = await commandDispatcher.executeWorkspaceTool('workspace_trash', { path: 'Trash Check' });
        r = await commandDispatcher.executeWorkspaceTool('workspace_trash', { path: 'Trash Check', confirm_token: r.confirm_token });
        record('active-project-cleared-when-folder-removed',
          r.ok === true && r.clearedActiveProject === true && ws.getActiveProject() === null,
          'tool executor + confirm_token on the active project folder', `active=${ws.getActiveProject()}`);
        psRun(restoreOf('Trash Check', 'C:\\Jenna'));
        try { fs.rmSync(path.join(ROOT, 'Trash Check'), { recursive: true, force: true }); } catch (e) { /* harness cleanup */ }

        // 8. Restore the user's real active project and remove harness folder.
        ws.setActiveProject('Workshop Plans');
        try { fs.rmSync(path.join(ROOT, 'Trash Verify'), { recursive: true, force: true }); } catch (e) { /* harness cleanup */ }
        record('verification-restored-state',
          ws.getActiveProject() === 'Workshop Plans' && !fs.existsSync(path.join(ROOT, 'Trash Verify')),
          'setActiveProject + harness cleanup', ws.getActiveProject());
      } catch (e) {
        record('hook-error', false, 'unhandled exception', String(e && e.stack || e));
      }
      fs.writeFileSync(resultPath, JSON.stringify({ at: new Date().toISOString(), pass: Object.values(checks).every(c => c.pass), checks }, null, 2));
      console.log('VERIFY_TRASH:', JSON.stringify(checks, null, 2));
      app.quit();
    });
  }

  // Web-access / scheduler / literature-watch acceptance hook:
  // AXIOM_VERIFY_WEB=web1..web4 runs one phase per app start (the separate
  // starts ARE the restart checks), writes verify-web-result.json, quits.
  //   web1: URL policy blocks (http, localhost, loopback+inference port,
  //         private IP, file:), real public page load in the sandboxed
  //         guest, bounded extraction, guest isolation audit (no bridge /
  //         node / electron globals inside), and "summarize this page"
  //         through the real dispatch path with the live Strata model.
  //   web2: literature watch end-to-end — job created, real arXiv run,
  //         review queue written under C:\Jenna\Dissertation (no Strata
  //         involved), rerun dedupes by canonical ID, concurrent Run Now
  //         cannot duplicate work, a FAILED fetch preserves the last
  //         successful checkpoint, jobs.json persists schedule+history.
  //   web3: fresh start — job + history restored from disk; a missed Sunday
  //         occurrence catches up exactly once, flagged late.
  //   web4: the reviewed query opens in Google Scholar (real OS browser,
  //         manual-alert steps shown; no scraping), queue readable offline.
  if (/^web[1-4]$/.test(process.env.AXIOM_VERIFY_WEB || '')) {
    const phase = process.env.AXIOM_VERIFY_WEB;
    mainWindow.webContents.once('did-finish-load', async () => {
      const fs = require('fs');
      const resultPath = path.join(__dirname, '..', 'verify-web-result.json');
      const checks = {};
      const record = (name, pass, method, detail) => {
        checks[name] = { pass: !!pass, method, detail: detail || null };
      };
      const JOBS_FILE = path.join(app.getPath('userData'), 'scheduler', 'jobs.json');
      const QUEUE_FILE = 'C:\\Jenna\\Dissertation\\Literature Watch\\review-queue.md';
      const VERIFY_JOB_NAME = 'Verify literature watch';
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (fn, timeoutMs = 90000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < timeoutMs) {
          const v = fn();
          if (v) return v;
          await sleep(500);
        }
        return null;
      };
      const verifyJob = () => schedulerService.list().find((j) => j.name === VERIFY_JOB_NAME) || null;
      try {
        await sleep(1500); // let React mount / services settle

        if (phase === 'web1') {
          // 1. URL policy rejections (checked before any network I/O).
          const blockedCases = [
            ['policy-blocks-http-scheme', 'http://insecure.example.org/x'],
            ['policy-blocks-localhost', 'https://localhost/admin'],
            ['policy-blocks-loopback-and-inference-port', 'https://127.0.0.1:47831/v1/models'],
            ['policy-blocks-private-ip', 'https://192.168.1.10/router'],
            ['policy-blocks-file-scheme', 'file:///C:/Windows/win.ini']
          ];
          for (const [name, u] of blockedCases) {
            const r = await browserService.open(u);
            record(name, r.ok === false, `browserService.open("${u}") → classifyUrl policy`, r.reason || 'ALLOWED — policy leak');
          }

          // 2. Real public page in the sandboxed guest view.
          const opened = await browserService.open('https://arxiv.org/list/cs.AI/recent');
          record('public-page-opens', opened.ok === true, 'browserService.open("https://arxiv.org/list/cs.AI/recent")', opened.reason || null);
          const loaded = await waitFor(() => {
            const s = browserService.getState();
            return s.open && !s.loading && /arxiv\.org/.test(s.url || '') ? s : null;
          }, 60000);
          record('guest-view-reaches-page', !!loaded, 'browserService.getState() after load events', loaded ? `title="${loaded.title}" url=${loaded.url}` : 'load timeout');

          // 3. Bounded readable-text extraction.
          const ex = await browserService.extract();
          record('bounded-extract-returns-text',
            ex.ok === true && ex.text.length > 0 && ex.text.length <= 12000,
            'browserService.extract() (executeJavaScript inside guest)',
            ex.ok ? `${ex.text.length} chars, title="${ex.title.slice(0, 60)}"` : ex.reason);

          // 4. Guest isolation audit — from inside the guest itself.
          const audit = await browserService.auditGuest();
          record('guest-has-no-axiom-bridge',
            audit.ok === true && audit.guest.electronApi === 'undefined' && audit.guest.require === 'undefined' && audit.guest.process === 'undefined',
            'browserService.auditGuest() — live probe executed inside the guest web contents',
            audit.ok ? JSON.stringify(audit.guest) : audit.reason);

          // 5. "Jenna, summarize this page" via the real command dispatch
          //    path and the LIVE Strata model; reply must cite the source.
          const sum = await commandDispatcher.dispatch('summarize this page');
          const sumText = (sum && sum.text) || '';
          record('summarize-page-live-model',
            sumText.length > 80 && !/could not read|failed/i.test(sumText),
            'commandDispatcher.dispatch("summarize this page") → live completion',
            sumText.slice(0, 200));
          record('summary-cites-source-url', /https?:\/\/\S*arxiv\.org/i.test(sumText), 'reply text contains the source URL', null);
        }

        if (phase === 'web2') {
          // Workspace must point at C:\Jenna for the queue (as the real
          // user flow would have it configured).
          if (!workspaceService.status().configured) workspaceService.setRoot('C:\\Jenna');

          // 1. Create the watch job (small maxResults keeps the queue tidy).
          const cfg = {
            queries: DEFAULT_QUERIES.map((q) => ({ name: q.name, searchQuery: q.searchQuery, keywords: q.keywords, maxResults: 3 }))
          };
          let job = verifyJob();
          if (!job) {
            job = schedulerService.create({
              name: VERIFY_JOB_NAME,
              type: 'arxiv-watch',
              enabled: true,
              schedule: { timeZone: 'America/Los_Angeles', weekday: 0, hour: 9, minute: 0 },
              config: cfg
            });
          }
          record('job-created', !!job && job.scheduleText.includes('Sunday'), 'schedulerService.create (Jobs panel path)', job ? job.scheduleText : 'not found');

          // 2. First real run against the arXiv API.
          const before = fs.existsSync(QUEUE_FILE) ? fs.statSync(QUEUE_FILE).size : 0;
          const run1 = await schedulerService.runNow(job.id);
          const queueExists = fs.existsSync(QUEUE_FILE);
          const queueContent = queueExists ? fs.readFileSync(QUEUE_FILE, 'utf8') : '';
          record('arxiv-run-succeeded', run1.status === 'ok', 'schedulerService.runNow → real arXiv API', run1.detail || run1.status);
          record('review-queue-written',
            queueExists && /arxiv\.org/.test(queueContent) && /\*\*Authors:\*\*/.test(queueContent) && queueContent.length > before,
            'direct fs read of C:\\Jenna\\Dissertation\\Literature Watch\\review-queue.md (no Strata/inference involved)',
            queueExists ? `${queueContent.length} bytes` : 'file missing');

          // 3. Rerun → dedupe by canonical arXiv ID: zero new papers.
          const run2 = await schedulerService.runNow(job.id);
          record('rerun-dedupes-by-canonical-id',
            run2.status === 'ok' && /No new papers/.test(run2.detail || ''),
            'second schedulerService.runNow against the same job', run2.detail || run2.status);

          // 4. Concurrent Run Now cannot duplicate work.
          const [a, b] = await Promise.all([schedulerService.runNow(job.id), schedulerService.runNow(job.id)]);
          const skippedOne = [a, b].filter((r) => r && r.skipped === 'already-running').length;
          record('concurrent-run-now-deduped',
            skippedOne >= 1,
            'two overlapping schedulerService.runNow calls',
            JSON.stringify([a && (a.skipped || a.status), b && (b.skipped || b.status)]));

          // 5. Failed fetch preserves the last successful checkpoint.
          const j = schedulerService.get(job.id);
          const seenBefore = JSON.stringify(j.state.seenIds || []);
          const checkpointBefore = j.state.lastCheckpointAt || null;
          const failing = new ArxivService({ fetchImpl: async () => { throw new Error('simulated network failure'); } });
          let threw = false;
          try {
            await failing.runWatch(j, { workspaceService, project: 'Dissertation', queuePath: 'Literature Watch/review-queue.md' });
          } catch (e) { threw = true; }
          record('failed-fetch-preserves-checkpoint',
            threw && JSON.stringify(j.state.seenIds || []) === seenBefore && (j.state.lastCheckpointAt || null) === checkpointBefore,
            'ArxivService.runWatch with injected failing fetch (SIMULATED failure; everything else live)',
            `threw=${threw}, seen=${(j.state.seenIds || []).length} unchanged, checkpoint=${checkpointBefore}`);

          // 6. Schedule + history persist to the app-data store.
          const persisted = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8'));
          const pj = (persisted.jobs || []).find((x) => x.name === VERIFY_JOB_NAME);
          record('jobs-persisted-to-disk',
            !!pj && pj.schedule.timeZone === 'America/Los_Angeles' && Array.isArray(pj.history) && pj.history.length >= 1,
            `fs read of ${JOBS_FILE}`,
            pj ? `history=${pj.history.length}, enabled=${pj.enabled}` : 'job missing from disk');
        }

        if (phase === 'web3') {
          // 1. Restart persistence: the job (and its run history) survived
          //    a full app quit/start from jobs.json.
          const job = verifyJob();
          record('job-restored-after-restart', !!job, 'schedulerService.list() on a fresh app start (loaded from jobs.json)', job ? `${job.scheduleText}, history=${(job.history || []).length}` : 'missing');
          record('history-restored-after-restart', !!job && (job.history || []).length >= 1 && !!(job.lastOutcome), 'job.lastOutcome + job.history from disk', job && job.lastOutcome ? `${job.lastOutcome.status} @ ${job.lastOutcome.at}` : 'none');

          // 2. Missed Sunday occurrence → exactly one catch-up run, late.
          const j = schedulerService.get(job.id);
          j.nextRunAt = Date.now() - 2 * 3600 * 1000; // two hours overdue
          const histBefore = (j.history || []).length;
          schedulerService.catchUp(); // same call start() makes on launch
          const done = await waitFor(() => {
            const jj = schedulerService.get(job.id);
            const last = jj.lastOutcome;
            return last && last.trigger === 'catch-up' ? jj : null;
          }, 90000);
          record('missed-run- caught-up-once-late',
            !!done && done.lastOutcome.late === true && (done.history || []).length === histBefore + 1,
            'schedulerService.catchUp() with an overdue nextRunAt (real arXiv runner)',
            done ? `late=${done.lastOutcome.late}, status=${done.lastOutcome.status}, history=${done.history.length}` : 'catch-up run did not finish');

          // 3. A second catch-up pass must not fire the same slot again.
          const histAfter = (schedulerService.get(job.id).history || []).length;
          schedulerService.catchUp();
          await sleep(3000);
          record('catch-up-fires-only-once',
            (schedulerService.get(job.id).history || []).length === histAfter,
            'second schedulerService.catchUp() pass', `history stayed at ${histAfter}`);
        }

        if (phase === 'web4') {
          const job = verifyJob();
          const query = job && job.queries && job.queries[0] ? job.queries[0].searchQuery : DEFAULT_QUERIES[0].searchQuery;

          // 1+2. The REAL scholar-open handler path: builds the reviewed
          //      query URL, hands it to the OS browser, and returns the
          //      manual alert-creation steps (no scraping, no bypass).
          const res = await handleScholarOpen({ query });
          record('scholar-opens-reviewed-query',
            res.success === true && res.url.startsWith('https://scholar.google.com/scholar?q=') && decodeURIComponent(res.url.split('q=')[1]) === query,
            'handleScholarOpen (the ipcMain "scholar-open" handler body) → real shell.openExternal hand-off',
            res.url.slice(0, 110));
          record('scholar-manual-steps-available',
            typeof res.instructions === 'string' && /Create alert/i.test(res.instructions) && res.instructions.length >= 100,
            'handler returns SCHOLAR_ALERT_STEPS alongside the open',
            typeof res.instructions === 'string' ? `${res.instructions.split('\n').length} manual steps` : 'none');

          // 3. The queue is usable with Strata unavailable: plain Markdown
          //    on disk, read directly — no model, no network.
          let queueOk = false;
          let queueDetail = 'queue file missing';
          try {
            if (workspaceService.status().configured) {
              const r = workspaceService.readFile('Dissertation', 'Literature Watch/review-queue.md');
              queueOk = r.content.length > 0 && /arxiv\.org/.test(r.content);
              queueDetail = `${r.content.length} bytes, arxiv links present`;
            }
          } catch (e) { queueDetail = e.message; }
          record('queue-usable-without-strata', queueOk, 'workspaceService.readFile — plain Markdown on disk; neither writing nor reading the queue calls inference or the network (Strata not required)', queueDetail);
        }
      } catch (e) {
        record('hook-error', false, 'unhandled exception', String((e && e.stack) || e));
      }
      fs.writeFileSync(resultPath, JSON.stringify({ at: new Date().toISOString(), phase, pass: Object.values(checks).every((c) => c.pass), checks }, null, 2));
      console.log('VERIFY_WEB:', JSON.stringify(checks, null, 2));
      app.quit();
    });
  }

  // Spoken acceptance run: AXIOM_VERIFY_WORKSPACE_VOICE=1 verifies the
  // acceptance sentence end-to-end with REAL microphone audio:
  //   "Jenna, create a project called Voice Check and write a file called
  //    notes.md with the words hello from voice"
  // synthesized TTS -> speakers -> microphone -> whisper worker -> wake
  // matcher -> renderer -> dispatcher -> live model + workspace tools ->
  // file on disk. AXIOM is muted during the run so its reply can't feed the
  // mic. Results: verify-workspace-voice-result.json. Afterwards the test
  // project folder is removed and the active project restored.
  if (process.env.AXIOM_VERIFY_WORKSPACE_VOICE === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const fs = require('fs');
      const { spawn } = require('child_process');
      const resultPath = path.join(__dirname, '..', 'verify-workspace-voice-result.json');
      const wc = mainWindow.webContents;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const speakTts = (text) => new Promise((resolve, reject) => {
        const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Speak('${text.replace(/'/g, "''")}')`;
        const child = spawn('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true });
        child.on('exit', resolve);
        child.on('error', reject);
      });
      const waitFor = async (fn, timeoutMs, what) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await fn()) return true;
          await sleep(250);
        }
        throw new Error(`timeout waiting for ${what}`);
      };
      const clickButton = (re) => wc.executeJavaScript(`(() => {
        const btn = [...document.querySelectorAll('button')].find(b => new RegExp(${JSON.stringify(re.source)}, 'i').test(b.textContent || ''));
        if (btn) { btn.click(); return true; }
        return false;
      })()`);
      const out = { at: new Date().toISOString(), attempts: [] };
      const projDir = 'C:\\Jenna\\Voice Check';
      const projFile = path.join(projDir, 'notes.md');
      try {
        await sleep(2500);
        await wc.executeJavaScript(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);
        out.enableListening = await clickButton(/enable listening/);
        voiceEventLog.length = 0;
        await waitFor(() => voiceEventLog.some((e) => e.kind === 'ready'), 240000, 'wake worker ready');
        out.muted = await clickButton(/^mute$/i); // keep AXIOM's reply out of the mic
        await sleep(600);

        // Warm up the mic (webcam auto-gain can swallow the first utterance).
        const warmMark = voiceEventLog.length;
        await speakTts('testing one two three');
        try { await waitFor(() => voiceEventLog.slice(warmMark).some((e) => e.kind === 'result'), 12000, 'warmup result'); } catch (_) {}
        await sleep(400);

        const phrase = 'Jenna, create a project called Voice Check and write a file called notes.md with the words hello from voice';
        for (let attempt = 1; attempt <= 3 && !out.pass; attempt++) {
          const dBefore = dispatchLog.length;
          const mark = voiceEventLog.length;
          await speakTts(phrase);
          const rec = { attempt, heard: [] };
          try {
            await waitFor(() => voiceEventLog.slice(mark).some((e) => e.kind === 'result'), 15000, 'transcription');
          } catch (_) { rec.transcribed = false; }
          rec.heard = voiceEventLog.slice(mark).filter((e) => e.kind === 'result' || e.kind === 'error').map((e) => e.text);
          rec.transcribed = voiceEventLog.slice(mark).some((e) => e.kind === 'result');
          try {
            await waitFor(() => dispatchLog.length > dBefore, 15000, 'dispatch');
            rec.dispatched = dispatchLog[dispatchLog.length - 1].input;
          } catch (_) { rec.dispatched = null; }
          if (rec.dispatched) {
            // The live model + workspace tools do the rest; wait for the file.
            try {
              await waitFor(() => fs.existsSync(projFile), 120000, 'file on disk');
              rec.fileOnDisk = true;
              rec.fileContent = fs.readFileSync(projFile, 'utf8').slice(0, 200);
            } catch (_) { rec.fileOnDisk = false; }
          }
          out.attempts.push(rec);
          out.pass = !!rec.fileOnDisk;
          await sleep(1500);
        }

        // Clean up the test project and restore the active project.
        try {
          if (workspaceService.getActiveProject() === 'Voice Check') workspaceService.setActiveProject('Workshop Plans');
          fs.rmSync(projDir, { recursive: true, force: true });
          out.cleanedUp = true;
        } catch (e) { out.cleanupError = e.message; }
      } catch (e) {
        out.error = String(e);
        out.pass = false;
      }
      fs.writeFileSync(resultPath, JSON.stringify(out, null, 2));
      console.log('VERIFY_WORKSPACE_VOICE:', JSON.stringify(out));
      app.quit();
    });
  }

  // Dev verification hook: with AXIOM_VERIFY_DICTATION=1 the app exercises
  // hold-to-dictate end-to-end with REAL microphone audio (TTS played through
  // the default output device, picked up by the default microphone):
  //   A. hold Space, speak two halves separated by a 3 s pause, release
  //      -> exactly one dispatch containing the full text, nothing before release
  //   B. Escape mid-hold -> cancelled, nothing dispatched
  //   C. window focus loss mid-hold -> cancelled, nothing dispatched
  //   D. Space while the command input is focused -> no dictation
  //   E. "Hey Axiom ..." wake-word command still works afterwards
  // Results: verify-dictation-result.json / verify-dictation.png
  if (process.env.AXIOM_VERIFY_DICTATION === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const fs = require('fs');
      const { spawn } = require('child_process');
      const resultPath = path.join(__dirname, '..', 'verify-dictation-result.json');
      const pngPath = path.join(__dirname, '..', 'verify-dictation.png');
      const wc = mainWindow.webContents;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const dispatches = dispatchLog; // captured inside the dispatch-command handler
      const banner = () => wc.executeJavaScript(
        `(() => { const b = document.querySelector('.dictation-banner'); return b ? (b.textContent || '').trim() : null; })()`
      );
      const key = (type, keyCode) => wc.sendInputEvent({ type, keyCode });
      const speakTts = (ssmlBody) => new Promise((resolve, reject) => {
        const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ` +
          `$s.SpeakSsml('<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">${ssmlBody}</speak>')`;
        const child = spawn('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true });
        child.on('exit', resolve);
        child.on('error', reject);
      });
      const waitFor = async (fn, timeoutMs, what) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await fn()) return true;
          await sleep(300);
        }
        throw new Error(`timeout waiting for ${what}`);
      };
      const out = { at: new Date().toISOString(), scenarios: {} };
      try {
        await sleep(2500); // let React mount
        await wc.executeJavaScript(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);

        // Warm the recognition worker and wait until the mic stream is live.
        voiceEventLog.length = 0;
        ensureRecognitionWorker();
        await waitFor(() => voiceEventLog.some((e) => e.kind === 'ready'), 240000, 'worker ready');
        await sleep(300);

        // --- Scenario A: hold with a 3 s pause, one message after release
        const ttsA = speakTts(
          'This is the first half of a long dictated prompt.<break time="3s"/>and this is the second half after a long pause.'
        );
        await sleep(600); // TTS warm-up (PowerShell + voice init)
        key('keyDown', 'space');
        await sleep(400);
        out.scenarios.A = { bannerWhileHeld: await banner() };
        await ttsA; // audio fully played
        const releaseAt = Date.now();
        key('keyUp', 'space');
        await sleep(300);
        out.scenarios.A.bannerAfterRelease = await banner();
        await waitFor(() => dispatches.length >= 1, 180000, 'dictation dispatch');
        out.scenarios.A.dispatchedInput = dispatches[0].input;
        out.scenarios.A.dispatchedAfterRelease = dispatches[0].at >= releaseAt - 500;
        await sleep(1500);
        out.scenarios.A.dispatchCount = dispatches.length; // must stay 1

        // --- Scenario B: Escape cancels
        key('keyDown', 'space');
        await sleep(1200);
        out.scenarios.B = { bannerWhileHeld: await banner() };
        key('keyDown', 'escape');
        await sleep(400);
        out.scenarios.B.bannerAfterEscape = await banner();
        key('keyUp', 'space');
        await sleep(2500);
        out.scenarios.B.dispatchCount = dispatches.length; // still 1

        // --- Scenario C: focus loss cancels
        mainWindow.focus();
        await sleep(500);
        key('keyDown', 'space');
        await sleep(800);
        mainWindow.blur();
        await sleep(700);
        out.scenarios.C = { bannerAfterBlur: await banner() };
        key('keyUp', 'space');
        await sleep(2500);
        out.scenarios.C.dispatchCount = dispatches.length; // still 1

        // --- Scenario D: Space in the command input is a normal space
        const focused = await wc.executeJavaScript(`(() => {
          const i = document.querySelector('.command-input');
          if (!i) return 'no-input';
          i.focus();
          return document.activeElement === i ? 'input' : 'not-focused';
        })()`);
        key('keyDown', 'space');
        await sleep(600);
        key('keyUp', 'space');
        await sleep(400);
        out.scenarios.D = { focus: focused, banner: await banner() }; // banner must be null
        await wc.executeJavaScript(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);
        await sleep(1500);
        out.scenarios.D.dispatchCount = dispatches.length; // still 1

        // --- Scenario E: wake-word flow still works after dictation
        // (stop any reply speech from scenario A first: results are ignored
        // while AXIOM is speaking)
        await wc.executeJavaScript(`(() => {
          const btn = [...document.querySelectorAll('button')].find(b => /stop speaking/i.test(b.textContent || ''));
          if (btn) btn.click();
          return !!btn;
        })()`);
        await sleep(500);
        voiceEventLog.length = 0;
        await wc.executeJavaScript(`(() => {
          const btn = [...document.querySelectorAll('button')].find(b => /enable listening/i.test(b.textContent || ''));
          if (btn) btn.click();
          return !!btn;
        })()`);
        await waitFor(() => voiceEventLog.some((e) => e.kind === 'ready'), 240000, 'wake worker ready');
        await sleep(500);
        // The TTS voice may pause mid-phrase, letting the worker's VAD split
        // the wake phrase into two utterances with a gap longer than the
        // 5 s wake window. Retry a few times; one clean utterance suffices.
        // Whisper may render "two plus two" as "2 plus 2".
        const wakeRe = /what is (?:two plus two|2 plus 2)/i;
        let wakeDispatch = null;
        let attempts = 0;
        for (attempts = 1; attempts <= 3 && !wakeDispatch; attempts++) {
          await speakTts('Hey Axiom what is two plus two');
          try {
            await waitFor(
              () => dispatchLog.some((d) => wakeRe.test(d.input)),
              20000,
              `wake-word dispatch (attempt ${attempts})`
            );
            wakeDispatch = dispatchLog.find((d) => wakeRe.test(d.input));
          } catch (_) {
            await sleep(1000);
          }
        }
        out.scenarios.E = {
          dispatchedInput: wakeDispatch ? wakeDispatch.input : null,
          attempts: wakeDispatch ? attempts : 4,
          dispatchCount: dispatchLog.length,
          voiceEvents: voiceEventLog.slice(-10)
        };

        const img = await wc.capturePage();
        fs.writeFileSync(pngPath, img.toPNG());
        out.pass =
          out.scenarios.A.dispatchCount === 1 && out.scenarios.A.dispatchedAfterRelease &&
          /first half/i.test(out.scenarios.A.dispatchedInput || '') &&
          /second half/i.test(out.scenarios.A.dispatchedInput || '') &&
          out.scenarios.B.dispatchCount === 1 && out.scenarios.B.bannerAfterEscape === null &&
          out.scenarios.C.dispatchCount === 1 && out.scenarios.C.bannerAfterBlur === null &&
          out.scenarios.D.banner === null && out.scenarios.D.dispatchCount === 1 &&
          /what is (?:two plus two|2 plus 2)/i.test(out.scenarios.E.dispatchedInput || '');
        out.voiceEvents = voiceEventLog.slice(-20);
        fs.writeFileSync(resultPath, JSON.stringify(out, null, 2));
        console.log('VERIFY_DICTATION:', JSON.stringify(out, null, 2));
      } catch (e) {
        out.error = String(e && e.stack || e);
        out.voiceEvents = voiceEventLog.slice(-20);
        try { fs.writeFileSync(resultPath, JSON.stringify(out, null, 2)); } catch (_) {}
        console.error('VERIFY_DICTATION error:', e);
      } finally {
        app.isQuitting = true;
        app.quit();
      }
    });
  }

  // Repro/verification hook for the "release submits nothing and listening
  // turns off" bug: AXIOM_VERIFY_HOLD=1 enables wake listening FIRST (through
  // the real UI control, like the user does), then holds Space with speech and
  // a pause, releases, and records every worker event, dispatch, banner and
  // listening-state change. Then verifies wake "briefing" and Escape cancel.
  // Results: verify-hold-result.json
  if (process.env.AXIOM_VERIFY_HOLD === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const fs = require('fs');
      const { spawn } = require('child_process');
      const resultPath = path.join(__dirname, '..', 'verify-hold-result.json');
      const wc = mainWindow.webContents;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const key = (type, keyCode) => wc.sendInputEvent({ type, keyCode });
      const speakTts = (ssmlBody) => new Promise((resolve, reject) => {
        const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ` +
          `$s.SpeakSsml('<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">${ssmlBody}</speak>')`;
        const child = spawn('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true });
        child.on('exit', resolve);
        child.on('error', reject);
      });
      const waitFor = async (fn, timeoutMs, what) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await fn()) return true;
          await sleep(250);
        }
        throw new Error(`timeout waiting for ${what}`);
      };
      const uiState = () => wc.executeJavaScript(`(() => {
        const btn = document.querySelector('.dictation-banner');
        const err = document.querySelector('.error-banner');
        const listening = [...document.querySelectorAll('button')].some(b => /disable listening/i.test(b.textContent || ''));
        return {
          banner: btn ? (btn.textContent || '').trim() : null,
          error: err ? (err.textContent || '').trim() : null,
          listening
        };
      })()`);
      const clickButton = (re) => wc.executeJavaScript(`(() => {
        const btn = [...document.querySelectorAll('button')].find(b => new RegExp(${JSON.stringify(re.source)}, 'i').test(b.textContent || ''));
        if (btn) { btn.click(); return true; }
        return false;
      })()`);
      const out = { at: new Date().toISOString(), steps: {} };
      try {
        await sleep(2500);
        await wc.executeJavaScript(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);

        // --- Enable wake listening through the real UI control (user flow)
        out.steps.enableClick = await clickButton(/enable listening/);
        voiceEventLog.length = 0;
        await waitFor(() => voiceEventLog.some((e) => e.kind === 'ready'), 240000, 'wake worker ready');
        await sleep(500);
        out.steps.beforeHold = await uiState();

        // --- Hold Space, speak with a deliberate pause, release
        const tts = speakTts(
          'This is the first half of a dictated message with wake listening on.<break time="3s"/>and this is the second half after a pause.'
        );
        await sleep(600);
        const releaseAt = Date.now();
        key('keyDown', 'space');
        await sleep(400);
        out.steps.duringHold = await uiState();
        await tts;
        out.steps.justBeforeRelease = await uiState();
        key('keyUp', 'space');
        // Give the hold up to 90 s to produce a dispatch or an error.
        const t0 = Date.now();
        while (Date.now() - t0 < 90000) {
          const s = await uiState();
          if (dispatchLog.length > 0 || (s.error && !/listening/i.test(s.error))) break;
          if (s.banner === null && s.listening && Date.now() - t0 > 20000) break;
          await sleep(500);
        }
        out.steps.afterRelease = await uiState();
        out.steps.afterReleaseVoiceEvents = voiceEventLog.slice(-12);
        out.steps.dispatchCount = dispatchLog.length;
        out.steps.dispatchedInput = dispatchLog.length ? dispatchLog[dispatchLog.length - 1].input : null;

        // --- The dispatched message appears in the transcript drawer
        await clickButton(/transcript/);
        await sleep(600);
        out.steps.transcriptUserText = await wc.executeJavaScript(
          `(() => { const els = document.querySelectorAll('.transcript-drawer .message-user .message-text');
             return els.length ? (els[els.length - 1].textContent || '').trim() : null; })()`
        );
        await clickButton(/transcript/); // close again

        // --- Wake-word "briefing" works without touching controls.
        // Mute AXIOM first: its reply to the dictated message must not be
        // spoken into the mic (and would suppress wake results while playing).
        await clickButton(/stop speaking/);
        out.steps.muteClicked = await clickButton(/mute/);
        await sleep(1200);
        const wakeBefore = dispatchLog.length;
        await speakTts('Hey Axiom, briefing');
        let wakeOk = true;
        try {
          await waitFor(() => dispatchLog.length > wakeBefore, 20000, 'wake briefing dispatch');
        } catch (_) { wakeOk = false; }
        out.steps.wakeBriefing = {
          ok: wakeOk,
          input: dispatchLog.length > wakeBefore ? dispatchLog[dispatchLog.length - 1].input : null,
          voiceEvents: voiceEventLog.slice(-8)
        };
        await clickButton(/mute/); // unmute

        // --- Worker death mid-hold: error is surfaced and listening restored.
        const readyCount = () => voiceEventLog.filter((e) => e.kind === 'ready').length;
        const readyBeforeKill = readyCount();
        key('keyDown', 'space');
        await sleep(800);
        await new Promise((resolve) => {
          const ps = "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | " +
            "Where-Object { $_.CommandLine -match 'whisper-recognition' } | " +
            "ForEach-Object { Stop-Process -Id $_.ProcessId -Force }";
          const child = spawn('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true });
          child.on('exit', resolve);
          child.on('error', resolve);
        });
        key('keyUp', 'space');
        let workerDeath = { errorShown: null, listeningRestored: false };
        try {
          await waitFor(async () => (await uiState()).error !== null, 15000, 'worker-death error banner');
          workerDeath.errorShown = (await uiState()).error;
        } catch (_) { workerDeath.errorShown = null; }
        try {
          await waitFor(() => readyCount() > readyBeforeKill, 120000, 'listening restored (worker restarted)');
          workerDeath.listeningRestored = true;
        } catch (_) { workerDeath.listeningRestored = false; }
        await sleep(500);
        workerDeath.state = await uiState();
        out.steps.workerDeath = workerDeath;

        // --- Escape cancels a hold without sending
        await sleep(1200); // let ignore-after-speech window pass
        const preEscape = dispatchLog.length;
        key('keyDown', 'space');
        await sleep(1000);
        const escDuring = await uiState();
        key('keyDown', 'escape');
        await sleep(400);
        const escAfter = await uiState();
        key('keyUp', 'space');
        await sleep(2500);
        out.steps.escape = {
          bannerDuring: escDuring.banner,
          bannerAfter: escAfter.banner,
          dispatched: dispatchLog.length > preEscape,
          state: await uiState()
        };

        out.pass =
          out.steps.dispatchCount === 1 &&
          /first half/i.test(out.steps.dispatchedInput || '') &&
          /second half/i.test(out.steps.dispatchedInput || '') &&
          out.steps.afterRelease.listening === true &&
          out.steps.transcriptUserText === out.steps.dispatchedInput &&
          out.steps.wakeBriefing.ok && /briefing/i.test(out.steps.wakeBriefing.input || '') &&
          out.steps.workerDeath.errorShown !== null && out.steps.workerDeath.listeningRestored &&
          out.steps.workerDeath.state.listening === true &&
          out.steps.escape.bannerDuring !== null && out.steps.escape.bannerAfter === null &&
          out.steps.escape.dispatched === false;
        fs.writeFileSync(resultPath, JSON.stringify(out, null, 2));
        console.log('VERIFY_HOLD:', JSON.stringify(out, null, 2));
      } catch (e) {
        out.error = String(e && e.stack || e);
        out.voiceEvents = voiceEventLog.slice(-20);
        try { fs.writeFileSync(resultPath, JSON.stringify(out, null, 2)); } catch (_) {}
        console.error('VERIFY_HOLD error:', e);
      } finally {
        app.isQuitting = true;
        app.quit();
      }
    });
  }

  // Wake-phrase verification hook: with AXIOM_VERIFY_WAKE_JENNA=1 the app
  // verifies the new "Jenna" / "Hey Jenna" wake phrases (and that the "Axiom"
  // aliases still work). Simulated user utterances are spoken through the
  // machine's speakers (PowerShell SAPI), picked up by the real microphone,
  // transcribed by the recognition worker, and handled by the renderer's wake
  // matcher — the same path a real user's voice takes. Scenarios:
  //   1. "Jenna, briefing"                      -> dispatches "briefing" once
  //   2. "Hey Jenna," + 2 s pause + "briefing"  -> the wake word alone opens
  //      the command window, then dispatches exactly once
  //   3. "Hey Axiom, briefing"                  -> alias still works
  //   4. "I was talking to Jenna yesterday"     -> mid-sentence "Jenna" must
  //      not activate; listening stays on
  //   4b. "Jenna" alone                         -> opens the command window
  //      (no dispatch); a wake-less "briefing" inside the 5 s window then
  //      dispatches, proving the window was open
  //   5. With listening on and unmuted, a spoken
  //      reply containing "Jenna" (memory recall) must not trigger a command
  //      (echo guard). Results: verify-wake-jenna-result.json
  if (process.env.AXIOM_VERIFY_WAKE_JENNA === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const fs = require('fs');
      const { spawn } = require('child_process');
      const resultPath = path.join(__dirname, '..', 'verify-wake-jenna-result.json');
      const wc = mainWindow.webContents;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const speakTts = (ssmlBody) => new Promise((resolve, reject) => {
        const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ` +
          `$s.SpeakSsml('<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">${ssmlBody}</speak>')`;
        const child = spawn('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true });
        child.on('exit', resolve);
        child.on('error', reject);
      });
      const waitFor = async (fn, timeoutMs, what) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await fn()) return true;
          await sleep(250);
        }
        throw new Error(`timeout waiting for ${what}`);
      };
      const uiState = () => wc.executeJavaScript(`(() => {
        const err = document.querySelector('.error-banner');
        const listening = [...document.querySelectorAll('button')].some(b => /disable listening/i.test(b.textContent || ''));
        return {
          error: err ? (err.textContent || '').trim() : null,
          listening
        };
      })()`);
      const clickExact = (text) => wc.executeJavaScript(`(() => {
        const btn = [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === ${JSON.stringify(text)});
        if (btn) { btn.click(); return true; }
        return false;
      })()`);
      const clickButton = (re) => wc.executeJavaScript(`(() => {
        const btn = [...document.querySelectorAll('button')].find(b => new RegExp(${JSON.stringify(re.source)}, 'i').test(b.textContent || ''));
        if (btn) { btn.click(); return true; }
        return false;
      })()`);
      // true when AXIOM is muted (the button then offers "Unmute").
      const isMuted = () => wc.executeJavaScript(`(() =>
        [...document.querySelectorAll('button')].some(b => (b.textContent || '').trim() === 'Unmute')
      )()`);
      const setMuted = async (want) => {
        if ((await isMuted()) === want) return true;
        return clickExact(want ? 'Mute' : 'Unmute');
      };
      const stopBtnPresent = () => wc.executeJavaScript(`(() =>
        [...document.querySelectorAll('.ctrl-btn')].some(b => /stop speaking/i.test(b.textContent || ''))
      )()`);
      // Wait for the Stop Speaking button to appear (speech started), then to
      // disappear (speech finished). Returns false if speech never started.
      const waitSpeakingCycle = async (appearMs, finishMs) => {
        let seen = false;
        const deadline = Date.now() + appearMs;
        while (Date.now() < deadline) {
          if (await stopBtnPresent()) { seen = true; break; }
          await sleep(250);
        }
        if (!seen) return false;
        const deadline2 = Date.now() + finishMs;
        while (Date.now() < deadline2) {
          if (!(await stopBtnPresent())) return true;
          await sleep(250);
        }
        return false;
      };
      // Drive the real command input: native value setter + input event (the
      // standard way to drive a React controlled input), then submit the form.
      const typeCommand = async (text) => {
        await wc.executeJavaScript(`(() => {
          const i = document.querySelector('.command-input');
          i.focus();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(i, ${JSON.stringify(text)});
          i.dispatchEvent(new Event('input', { bubbles: true }));
          return i.value;
        })()`);
        await sleep(250);
        await wc.executeJavaScript(`(() => {
          const i = document.querySelector('.command-input');
          if (i.form && i.form.requestSubmit) { i.form.requestSubmit(); return 'submitted'; }
          return 'no-form';
        })()`);
      };
      const out = { at: new Date().toISOString(), steps: {} };
      try {
        await sleep(2500); // let React mount
        await wc.executeJavaScript(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);

        // --- Enable wake listening through the real UI control (user flow)
        out.steps.enableClick = await clickButton(/enable listening/);
        voiceEventLog.length = 0;
        await waitFor(() => voiceEventLog.some((e) => e.kind === 'ready'), 240000, 'wake worker ready');
        await sleep(500);

        // --- Mute AXIOM for scenarios 1-4 so its replies are not spoken into
        // the mic; only the simulated utterances reach the wake matcher.
        out.steps.mutedForScenarios = await setMuted(true);
        await sleep(600);

        // Warm up the mic path. A webcam mic's auto-gain can swallow the very
        // first utterance after the stream opens, so speak a wake-word-free
        // phrase and wait for its transcription before the real scenarios (a
        // real user never says a wake phrase as the first sound they hear).
        const warmMark = voiceEventLog.length;
        await speakTts('testing one two three');
        let warmHeard = false;
        try {
          await waitFor(() => voiceEventLog.slice(warmMark).some((e) => e.kind === 'result'), 12000, 'warmup result');
          warmHeard = true;
        } catch (_) {}
        out.steps.warmup = {
          heardResult: warmHeard,
          heard: voiceEventLog.slice(warmMark).filter((e) => e.kind === 'result').map((e) => e.text)
        };
        await sleep(400);

        const runUtterance = async (name, ssmlBody, waitMs) => {
          const before = dispatchLog.length;
          const mark = voiceEventLog.length;
          await speakTts(ssmlBody);
          let ok = true;
          try {
            await waitFor(() => dispatchLog.length > before, waitMs, `${name} dispatch`);
          } catch (_) { ok = false; }
          const rec = {
            ok,
            delta: dispatchLog.length - before,
            input: dispatchLog.length > before ? dispatchLog[dispatchLog.length - 1].input : null,
            heard: voiceEventLog.slice(mark).filter((e) => e.kind === 'result' || e.kind === 'error').map((e) => e.text)
          };
          // "Exactly once": no second dispatch within 2.5 s of settling.
          await sleep(2500);
          rec.deltaAfterSettle = dispatchLog.length - before;
          rec.once = ok && rec.deltaAfterSettle === 1;
          rec.state = await uiState();
          return rec;
        };

        // S1: "Jenna, briefing" -> dispatches "briefing" exactly once.
        // Whisper occasionally drops the leading "J" and hears "Genna", in which
        // case the wake matcher (correctly) does not fire. Retry a few times —
        // like a real user repeating themselves — and record every attempt's
        // transcription so a flaky misrecognition is distinguishable from a bug.
        const s1Attempts = [];
        let s1 = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          const rec = await runUtterance(`s1.${attempt}`, 'Jenna, briefing', 15000);
          s1Attempts.push({ attempt, ok: rec.ok, delta: rec.delta, input: rec.input, heard: rec.heard });
          if (rec.ok && rec.once) { s1 = rec; break; }
          if (rec.delta > 1) { s1 = rec; break; } // unexpected double dispatch
          await sleep(1500);
        }
        if (!s1) s1 = { ok: false, delta: 0, input: null, once: false, state: await uiState() };
        s1.attempts = s1Attempts;
        out.steps.s1_jenna_comma_briefing = s1;

        // S2: "Hey Jenna," + 2 s pause + "briefing". The pause exceeds the
        // 0.6 s VAD endpoint, so the wake word and the command arrive as two
        // results; "briefing" is only dispatched because "Hey Jenna" opened
        // the command window.
        out.steps.s2_hey_jenna_pause_briefing = await runUtterance('s2', 'Hey Jenna,<break time="2s"/>briefing', 25000);

        // S3: the "Axiom" aliases keep working
        out.steps.s3_hey_axiom_briefing = await runUtterance('s3', 'Hey Axiom, briefing', 20000);

        // S4: mid-sentence "Jenna" must not activate
        const s4Before = dispatchLog.length;
        const s4Mark = voiceEventLog.length;
        await speakTts('I was talking to Jenna yesterday');
        await sleep(6000); // utterance + VAD endpoint + transcription
        out.steps.s4_mid_sentence_jenna = {
          dispatched: dispatchLog.length > s4Before,
          input: dispatchLog.length > s4Before ? dispatchLog[dispatchLog.length - 1].input : null,
          heard: voiceEventLog.slice(s4Mark).filter((e) => e.kind === 'result').map((e) => e.text),
          state: await uiState()
        };

        // S4b: "Jenna" alone opens the command window (no dispatch); a
        // wake-less "briefing" spoken inside the 5 s window then dispatches.
        const s4bBefore = dispatchLog.length;
        const s4bMark = voiceEventLog.length;
        await speakTts('Jenna');
        let s4bResultOk = true;
        try {
          await waitFor(() => voiceEventLog.slice(s4bMark).some((e) => e.kind === 'result'), 15000, 's4b jenna result');
        } catch (_) { s4bResultOk = false; }
        const windowOpenedNoDispatch = dispatchLog.length === s4bBefore;
        await speakTts('briefing'); // inside the 5 s command window
        let s4bDispatchOk = true;
        try {
          await waitFor(() => dispatchLog.length > s4bBefore, 12000, 's4b briefing dispatch');
        } catch (_) { s4bDispatchOk = false; }
        await sleep(1000);
        const s4bInput = dispatchLog.length > s4bBefore ? dispatchLog[dispatchLog.length - 1].input : null;
        out.steps.s4b_jenna_alone_opens_window = {
          resultOk: s4bResultOk,
          windowOpenedNoDispatch,
          dispatched: dispatchLog.length > s4bBefore,
          delta: dispatchLog.length - s4bBefore,
          input: s4bInput,
          heard: voiceEventLog.slice(s4bMark).filter((e) => e.kind === 'result').map((e) => e.text),
          ok: s4bResultOk && windowOpenedNoDispatch && s4bDispatchOk &&
              dispatchLog.length - s4bBefore === 1 && /briefing/i.test(s4bInput || '')
        };

        // S5: echo guard — with listening on and unmuted, a spoken reply
        // containing "Jenna" must not trigger a command.
        await setMuted(false); // unmute so replies reach the mic
        await sleep(1200); // past any ignore-after-speech window

        // Save a Jenna memory so the recall reply definitely contains "Jenna".
        const s5SetupBefore = dispatchLog.length;
        await typeCommand('remember that Jenna is my colleague');
        let s5SetupOk = false;
        try {
          await waitFor(() => dispatchLog.length > s5SetupBefore, 15000, 's5 memory-save dispatch');
          s5SetupOk = true;
        } catch (_) {}
        const s5SetupSpoken = await waitSpeakingCycle(15000, 30000);
        await sleep(1200);

        // Recall: the reply contains "Jenna" and is spoken while listening is on.
        const s5Before = dispatchLog.length;
        await typeCommand('what do you remember about Jenna');
        let s5RecallDispatched = false;
        try {
          await waitFor(() => dispatchLog.length > s5Before, 15000, 's5 recall dispatch');
          s5RecallDispatched = true;
        } catch (_) {}
        const s5ReplySpoken = await waitSpeakingCycle(20000, 90000);
        await sleep(1500); // past the 800 ms ignore window + margin
        const lastReply = await wc.executeJavaScript(
          `(() => { const els = document.querySelectorAll('.transcript-drawer .message-axiom .message-text');
             return els.length ? (els[els.length - 1].textContent || '').trim() : null; })()`
        );
        out.steps.s5_echo_jenna_reply = {
          setupDispatched: s5SetupOk,
          setupSpoken: s5SetupSpoken,
          recallDispatched: s5RecallDispatched,
          replySpoken: s5ReplySpoken,
          lastReply,
          lastReplyHasJenna: /jenna/i.test(lastReply || ''),
          echoDispatches: dispatchLog.length - s5Before - (s5RecallDispatched ? 1 : 0),
          state: await uiState()
        };

        const s = out.steps;
        out.pass =
          s.s1_jenna_comma_briefing.once && /briefing/i.test(s.s1_jenna_comma_briefing.input || '') &&
          s.s2_hey_jenna_pause_briefing.once && /briefing/i.test(s.s2_hey_jenna_pause_briefing.input || '') &&
          s.s3_hey_axiom_briefing.once && /briefing/i.test(s.s3_hey_axiom_briefing.input || '') &&
          !s.s4_mid_sentence_jenna.dispatched && s.s4_mid_sentence_jenna.state.listening === true &&
          s.s4b_jenna_alone_opens_window.ok &&
          s.s5_echo_jenna_reply.setupDispatched && s.s5_echo_jenna_reply.setupSpoken &&
          s.s5_echo_jenna_reply.recallDispatched && s.s5_echo_jenna_reply.replySpoken &&
          s.s5_echo_jenna_reply.lastReplyHasJenna && s.s5_echo_jenna_reply.echoDispatches === 0 &&
          s.s5_echo_jenna_reply.state.listening === true;
        fs.writeFileSync(resultPath, JSON.stringify(out, null, 2));
        console.log('VERIFY_WAKE_JENNA:', JSON.stringify(out, null, 2));
      } catch (e) {
        out.error = String(e && e.stack || e);
        out.voiceEvents = voiceEventLog.slice(-20);
        try { fs.writeFileSync(resultPath, JSON.stringify(out, null, 2)); } catch (_) {}
        console.error('VERIFY_WAKE_JENNA error:', e);
      } finally {
        app.isQuitting = true;
        app.quit();
      }
    });
  }

  // Focus-management verification hook: AXIOM_VERIFY_FOCUS=1 checks that a
  // mouse click on a console button moves focus to the neutral console
  // surface, that holding Space immediately after clicking "Enable Listening"
  // starts dictation without an extra click, that Space still types normally
  // in the command input, that Space still activates Tab-focused buttons, and
  // that drawers keep focus while open. Results: verify-focus-result.json
  if (process.env.AXIOM_VERIFY_FOCUS === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const fs = require('fs');
      const { spawn } = require('child_process');
      const resultPath = path.join(__dirname, '..', 'verify-focus-result.json');
      const wc = mainWindow.webContents;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const key = (type, keyCode) => wc.sendInputEvent({ type, keyCode });
      const speakTts = (ssmlBody) => new Promise((resolve, reject) => {
        const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ` +
          `$s.SpeakSsml('<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">${ssmlBody}</speak>')`;
        const child = spawn('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true });
        child.on('exit', resolve);
        child.on('error', reject);
      });
      const waitFor = async (fn, timeoutMs, what) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await fn()) return true;
          await sleep(250);
        }
        throw new Error(`timeout waiting for ${what}`);
      };
      const activeDesc = () => wc.executeJavaScript(`(() => {
        const el = document.activeElement;
        if (!el) return null;
        return {
          tag: el.tagName,
          cls: el.className || '',
          text: (el.textContent || '').trim().slice(0, 40),
          inDrawer: !!el.closest('.transcript-drawer, .memory-drawer'),
          isSurface: el === document.querySelector('.console-main')
        };
      })()`);
      // Real pointer click: dispatched with detail=1 (keyboard activation
      // clicks carry detail=0).
      const mouseClick = (re) => wc.executeJavaScript(`(() => {
        const rx = new RegExp(${JSON.stringify(re.source)}, 'i');
        const btn = [...document.querySelectorAll('button')].find(b => rx.test(b.textContent || ''));
        if (!btn) return false;
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
        return true;
      })()`);
      const banner = () => wc.executeJavaScript(`(() => {
        const b = document.querySelector('.dictation-banner');
        return b ? (b.textContent || '').trim() : null;
      })()`);
      const muteState = () => wc.executeJavaScript(`(() => {
        const btn = [...document.querySelectorAll('button')].find(b => /^(un)?mute$/i.test((b.textContent || '').trim()));
        return btn ? { text: (btn.textContent || '').trim(), pressed: btn.getAttribute('aria-pressed') } : null;
      })()`);
      const out = { at: new Date().toISOString(), steps: {} };
      try {
        await sleep(2500);
        await wc.executeJavaScript(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);

        // --- S1: mouse click on "Enable Listening" moves focus to the neutral surface
        voiceEventLog.length = 0;
        out.steps.enableClick = await mouseClick(/enable listening/);
        await sleep(500);
        out.steps.focusAfterEnableClick = await activeDesc();

        // --- S2: immediately holding Space starts dictation (no extra click)
        const tts = speakTts(
          'This is a dictated message recorded right after clicking the enable listening button.'
        );
        await sleep(300);
        key('keyDown', 'space');
        await sleep(600);
        out.steps.bannerDuringHold = await banner();
        try {
          await waitFor(() => voiceEventLog.some((e) => e.kind === 'ready'), 240000, 'worker ready');
        } catch (_) { /* keep going: hold-start waits for ready in main */ }
        await sleep(800); // let the worker settle into hold mode before audio
        await tts;
        key('keyUp', 'space');
        const preDispatch = dispatchLog.length;
        const t0 = Date.now();
        while (Date.now() - t0 < 90000) {
          if (dispatchLog.length > preDispatch) break;
          const err = await wc.executeJavaScript(`(() => {
            const e = document.querySelector('.error-banner');
            return e ? (e.textContent || '').trim() : null;
          })()`);
          if (err && Date.now() - t0 > 20000) break;
          await sleep(500);
        }
        out.steps.dictation = {
          dispatchCount: dispatchLog.length - preDispatch,
          dispatchedInput: dispatchLog.length > preDispatch ? dispatchLog[dispatchLog.length - 1].input : null,
          bannerAfter: await banner()
        };

        // --- S3: Space in the command input types normally, no dictation
        const preInput = dispatchLog.length;
        await wc.executeJavaScript(`(() => {
          const i = document.querySelector('.command-input');
          i.focus();
          i.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
          return true;
        })()`);
        key('keyDown', 'space');
        await sleep(400);
        key('keyUp', 'space');
        await sleep(300);
        const bannerInInput = await banner();
        // Type text containing spaces into the React controlled input via the
        // native value setter + input event (the standard way to drive a
        // controlled input), proving spaces are accepted as normal characters.
        const typedValue = await wc.executeJavaScript(`(() => {
          const i = document.querySelector('.command-input');
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(i, 'a b');
          i.dispatchEvent(new Event('input', { bubbles: true }));
          return i.value;
        })()`);
        await sleep(300);
        out.steps.inputSpaces = {
          focus: await activeDesc(),
          bannerDuring: bannerInInput,
          value: typedValue,
          domValue: await wc.executeJavaScript(`document.querySelector('.command-input').value`),
          newDispatches: dispatchLog.length - preInput
        };
        await wc.executeJavaScript(`(() => {
          const i = document.querySelector('.command-input');
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(i, '');
          i.dispatchEvent(new Event('input', { bubbles: true }));
          document.activeElement && document.activeElement.blur && document.activeElement.blur();
          return true;
        })()`);

        // --- S4: Space activates a Tab-focused button and does not dictate
        await wc.executeJavaScript(`(() => {
          const btn = [...document.querySelectorAll('button')].find(b => /^(un)?mute$/i.test((b.textContent || '').trim()));
          if (btn) btn.focus();
          return !!btn;
        })()`);
        const muteBefore = await muteState();
        key('keyDown', 'space');
        await sleep(500);
        const bannerOnButton = await banner();
        key('keyUp', 'space');
        await sleep(500);
        out.steps.buttonActivation = {
          muteBefore,
          muteAfter: await muteState(),
          focusAfter: await activeDesc(),
          bannerDuring: bannerOnButton
        };
        // toggle back
        key('keyDown', 'space');
        await sleep(300);
        key('keyUp', 'space');
        await sleep(300);

        // --- S5: keyboard-activated click (detail=0) keeps focus on the control
        await wc.executeJavaScript(`(() => {
          const btn = [...document.querySelectorAll('button')].find(b => /preview voice/i.test(b.textContent || ''));
          if (btn) { btn.focus(); btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 })); }
          return !!btn;
        })()`);
        await sleep(500);
        out.steps.keyboardClickFocus = await activeDesc();
        await wc.executeJavaScript(`(() => {
          const btn = [...document.querySelectorAll('button')].find(b => /stop speaking/i.test(b.textContent || ''));
          if (btn) btn.click();
          return true;
        })()`);

        // --- S6: drawer keeps focus while open; closing returns to the surface
        out.steps.transcriptClick = await mouseClick(/transcript/);
        await sleep(700);
        out.steps.focusWithDrawerOpen = await activeDesc();
        out.steps.drawerCloseClick = await wc.executeJavaScript(`(() => {
          const btn = document.querySelector('.transcript-drawer .close-btn');
          if (!btn) return false;
          btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
          return true;
        })()`);
        await sleep(700);
        out.steps.focusAfterDrawerClose = await activeDesc();

        out.pass =
          out.steps.enableClick === true &&
          out.steps.focusAfterEnableClick && out.steps.focusAfterEnableClick.isSurface === true &&
          out.steps.bannerDuringHold !== null &&
          out.steps.dictation.dispatchCount === 1 &&
          /recorded right after clicking/i.test(out.steps.dictation.dispatchedInput || '') &&
          out.steps.inputSpaces.bannerDuring === null &&
          /a b/.test(out.steps.inputSpaces.value || '') &&
          out.steps.inputSpaces.newDispatches === 0 &&
          out.steps.buttonActivation.muteBefore && out.steps.buttonActivation.muteAfter &&
          out.steps.buttonActivation.muteBefore.text !== out.steps.buttonActivation.muteAfter.text &&
          out.steps.buttonActivation.bannerDuring === null &&
          out.steps.buttonActivation.focusAfter && out.steps.buttonActivation.focusAfter.tag === 'BUTTON' &&
          out.steps.keyboardClickFocus && out.steps.keyboardClickFocus.tag === 'BUTTON' &&
          /preview voice/i.test(out.steps.keyboardClickFocus.text || '') &&
          out.steps.focusWithDrawerOpen && out.steps.focusWithDrawerOpen.inDrawer === true &&
          out.steps.focusAfterDrawerClose && out.steps.focusAfterDrawerClose.isSurface === true;
        fs.writeFileSync(resultPath, JSON.stringify(out, null, 2));
        console.log('VERIFY_FOCUS:', JSON.stringify(out, null, 2));
      } catch (e) {
        out.error = String(e && e.stack || e);
        try { fs.writeFileSync(resultPath, JSON.stringify(out, null, 2)); } catch (_) {}
        console.error('VERIFY_FOCUS error:', e);
      } finally {
        app.isQuitting = true;
        app.quit();
      }
    });
  }

  // Speech-output tail verification hook: AXIOM_VERIFY_SPEECH_TAIL=1 records
  // the speakers through the microphone while AXIOM speaks a short reply (the
  // app's own Preview Voice path), a longer reply, and a reply interrupted by
  // Stop Speaking. It also checks that wake-word listening survives the replies
  // and that Stop Speaking terminates the speech process immediately. Results:
  // verify-speech-tail-result.json (timestamps are Date.now() milliseconds,
  // used to locate each reply inside the loopback recording).
  if (process.env.AXIOM_VERIFY_SPEECH_TAIL === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const fs = require('fs');
      const { spawn } = require('child_process');
      const resultPath = path.join(__dirname, '..', 'verify-speech-tail-result.json');
      const wc = mainWindow.webContents;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (fn, timeoutMs, what) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await fn()) return true;
          await sleep(200);
        }
        throw new Error(`timeout waiting for ${what}`);
      };
      const mouseClick = (re) => wc.executeJavaScript(`(() => {
        const rx = new RegExp(${JSON.stringify(re.source)}, 'i');
        const btn = [...document.querySelectorAll('button')].find(b => rx.test(b.textContent || ''));
        if (!btn) return false;
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
        return true;
      })()`);
      const stopBtnPresent = () => wc.executeJavaScript(
        `[...document.querySelectorAll('button')].some(b => /stop speaking/i.test(b.textContent || ''))`);
      const out = { at: new Date().toISOString(), steps: {} };
      try {
        await sleep(2500);
        out.steps.voice = await wc.executeJavaScript(
          `document.querySelector('select[aria-label="AXIOM speech voice"]').value`);
        // Preview Voice is disabled while muted: make sure we are unmuted.
        const mutePressed = await wc.executeJavaScript(`(() => {
          const b = [...document.querySelectorAll('button')].find(x => /^(un)?mute$/i.test((x.textContent || '').trim()));
          return b ? b.getAttribute('aria-pressed') : null;
        })()`);
        if (mutePressed === 'true') { await mouseClick(/^(un)?mute$/); await sleep(400); }

        // --- S1: enable wake listening and wait for the worker
        voiceEventLog.length = 0;
        out.steps.enableListening = await mouseClick(/enable listening/);
        await waitFor(() => voiceEventLog.some((e) => e.kind === 'ready'), 240000, 'worker ready');
        out.steps.workerReadyAt = Date.now();

        // --- Start the loopback recorder for the reply scenarios (120 s).
        const recWav = path.join(__dirname, '..', 'artifacts', 'kokoro-clip', 'app-verify-rec2.wav');
        const python = process.env.AXIOM_WHISPER_PYTHON || 'python.exe';
        const recProc = spawn(python, ['-u', path.join(__dirname, '..', 'scripts', 'record-mic.py'),
          recWav, '120'], { windowsHide: true });
        out.steps.recorderStart = Date.now();

        // --- S2: short reply through the app's own speak path (Preview Voice)
        const shortClickAt = Date.now();
        out.steps.shortReplyClicked = await mouseClick(/preview voice/);
        await waitFor(() => stopBtnPresent(), 30000, 'speaking status');
        const speakingShownAt = Date.now();
        await waitFor(async () => !(await stopBtnPresent()), 150000, 'short reply finished');
        const shortEndedAt = Date.now();
        out.steps.shortReply = { clickAt: shortClickAt, speakingShownAt, endedAt: shortEndedAt, totalMs: shortEndedAt - shortClickAt };
        out.steps.wakeAfterShortReply = { workerAlive: stopRecognition !== null, listeningEnabled: listeningUserEnabled };

        // --- S3: disable wake listening so the long-reply test runs without
        // any worker (no echo transcriptions can cascade into new commands).
        out.steps.disableClicked = await mouseClick(/disable listening/);
        await waitFor(() => stopRecognition === null, 15000, 'worker stopped');
        out.steps.disableWorkerGone = stopRecognition === null;
        await sleep(1000); // let the worker process fully exit

        // --- S4: longer reply through the speakText IPC path (clean: no worker)
        const longText = 'Good evening. Your scheduled tasks for today are complete, the memory index was updated successfully, and the system is ready for your next instruction.';
        const longStartedAt = Date.now();
        const longOk = await wc.executeJavaScript(
          `window.electronAPI.speakText(${JSON.stringify(longText)}, ${JSON.stringify(out.steps.voice || 'bf_emma')})`);
        const longEndedAt = Date.now();
        out.steps.longReply = { startedAt: longStartedAt, endedAt: longEndedAt, ok: longOk, durationMs: longEndedAt - longStartedAt };

        // --- S5: Stop Speaking interrupts a reply immediately (real path:
        // Preview Voice sets status 'speaking', which shows the button).
        out.steps.stopRealClickAt = Date.now();
        out.steps.stopReplyClicked = await mouseClick(/preview voice/);
        await waitFor(() => stopBtnPresent(), 30000, 'speaking status');
        await sleep(6500); // mid-playback: synthesis ~4-5 s + 5.1 s of audio
        out.steps.stopSpeakingClicked = await mouseClick(/stop speaking/);
        await sleep(400);
        out.steps.stopReal = {
          buttonGone: !(await stopBtnPresent()),
          speechProcessNull: speechProcess === null
        };

        // --- S6: Stop proof through the IPC stopSpeech(): the speakText
        // promise resolves on the speech process 'close', so resolving with
        // ok=false after stopSpeech() proves the process was terminated.
        await wc.executeJavaScript(`(() => {
          window.__stopTest = { done: false, ok: null };
          window.electronAPI.speakText(${JSON.stringify(longText)}, ${JSON.stringify(out.steps.voice || 'bf_emma')})
            .then((ok) => { window.__stopTest = { done: true, ok }; });
          return true;
        })()`);
        out.steps.stopProofClickAt = Date.now();
        await sleep(2000); // synthesis in progress
        await wc.executeJavaScript(`window.electronAPI.stopSpeech()`);
        let stopResolved = false;
        try {
          await waitFor(() => wc.executeJavaScript(`!!(window.__stopTest && window.__stopTest.done)`), 6000, 'speech process closed after stopSpeech');
          stopResolved = true;
        } catch (_) { /* recorded below */ }
        out.steps.stopProof = {
          promiseResolved: stopResolved,
          ok: await wc.executeJavaScript(`window.__stopTest ? window.__stopTest.ok : null`)
        };

        // --- S7: wake-word listening resumes when re-enabled
        voiceEventLog.length = 0;
        out.steps.reenableClicked = await mouseClick(/enable listening/);
        let readyAfterReenable = false;
        try {
          await waitFor(() => voiceEventLog.some((e) => e.kind === 'ready'), 240000, 'worker ready after re-enable');
          readyAfterReenable = true;
        } catch (_) { /* recorded below */ }
        out.steps.wakeRearmed = { readyAfterReenable, workerAlive: stopRecognition !== null };

        // --- Let the recorder finish so the WAV is complete, then report.
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 130000);
          recProc.on('close', () => { clearTimeout(t); resolve(); });
        });
        out.steps.recorderExit = recProc.exitCode;
        out.steps.recorderWav = recWav;

        out.pass =
          out.steps.voice === 'bf_emma' &&
          out.steps.shortReplyClicked === true &&
          out.steps.shortReply.totalMs > 3000 &&
          out.steps.wakeAfterShortReply.workerAlive === true &&
          out.steps.wakeAfterShortReply.listeningEnabled === true &&
          out.steps.disableWorkerGone === true &&
          out.steps.longReply.ok === true &&
          out.steps.longReply.durationMs > 10000 &&
          out.steps.stopReal.buttonGone === true &&
          out.steps.stopReal.speechProcessNull === true &&
          out.steps.stopProof.promiseResolved === true &&
          out.steps.stopProof.ok === false &&
          out.steps.wakeRearmed.readyAfterReenable === true &&
          out.steps.wakeRearmed.workerAlive === true &&
          out.steps.recorderExit === 0;
        fs.writeFileSync(resultPath, JSON.stringify(out, null, 2));
        console.log('VERIFY_SPEECH_TAIL:', JSON.stringify(out, null, 2));
      } catch (e) {
        out.error = String(e && e.stack || e);
        try { fs.writeFileSync(resultPath, JSON.stringify(out, null, 2)); } catch (_) {}
        console.error('VERIFY_SPEECH_TAIL error:', e);
      } finally {
        app.isQuitting = true;
        app.quit();
      }
    });
  }

  // Hide window instead of closing
  mainWindow.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
    return false;
  });
}

function createTray() {
  const iconPath = path.join(__dirname, '../build/icon.png');
  
  try {
    tray = new Tray(iconPath);
    
    trayMenu = Menu.buildFromTemplate([
      {
        label: 'Show AXIOM',
        click: () => {
          mainWindow.show();
        }
      },
      {
        id: 'listen',
        label: 'Enable Listening',
        type: 'checkbox',
        checked: false,
        click: (menuItem) => {
          if (mainWindow) {
            mainWindow.webContents.send('toggle-listening', menuItem.checked);
          }
        }
      },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          app.isQuitting = true;
          app.quit();
        }
      }
    ]);
    
    tray.setContextMenu(trayMenu);
    tray.setToolTip('AXIOM Desktop Assistant');
    
    // Double-click tray to show window
    tray.on('double-click', () => {
      mainWindow.show();
    });
  } catch (e) {
    console.error('Failed to create tray icon:', e.message);
    // Continue without tray — not critical for functionality
  }
}

app.whenReady().then(() => {
  initServices();
  createWindow();
  createTray();
  startTimerLoop();
  // Persistent scheduler: catches up missed runs once (flagged late), then ticks.
  schedulerService.start();
});

app.on('window-all-closed', (e) => {
  // Prevent quit on Windows/macOS when window closed
  if (process.platform !== 'darwin') {
    e.preventDefault();
  }
});

app.on('activate', () => {
  if (mainWindow === null) {
    createWindow();
  } else {
    mainWindow.show();
  }
});

app.on('before-quit', () => {
  disableRecognition();
  stopSpeech();
  app.isQuitting = true;
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
  if (schedulerService) schedulerService.stop();
  if (browserService) browserService.destroy();
  if (memoryStore) memoryStore.close();
});

// ==================== IPC Handlers ====================

ipcMain.handle('get-app-version', () => {
  return app.getVersion();
});

// Command dispatch — the main entry point for all user input.
// dispatchLog records what the renderer submitted (used by the dictation
// verification hook; negligible overhead in normal use).
const dispatchLog = [];
ipcMain.handle('dispatch-command', async (event, input) => {
  dispatchLog.push({ at: Date.now(), input: String(input) });
  try {
    const result = await commandDispatcher.dispatch(input);
    return { success: true, result };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Get initial state (notes, timers, activity) for UI hydration
ipcMain.handle('get-initial-state', async () => {
  let workspace = { configured: false, root: null, activeProject: null, projects: [] };
  try {
    if (workspaceService) workspace = workspaceService.status();
  } catch (e) { /* UI shows "no workspace" */ }
  return {
    notes: settingsStore.getNotes(),
    timers: settingsStore.getActiveTimers(),
    activity: settingsStore.getActivity(10),
    model: inferenceClient.getModel(),
    muted: settingsStore.getSetting('muted', false),
    voiceEnabled: settingsStore.getSetting('voiceEnabled', false),
    workspace,
    jobs: schedulerService ? schedulerService.list() : [],
    browser: browserService ? browserService.getState() : { open: false },
    systemTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
  };
});

// Notes operations
ipcMain.handle('save-note', async (event, text) => {
  const note = settingsStore.addNote(text);
  return { success: true, note };
});

ipcMain.handle('find-notes', async (event, query) => {
  const results = settingsStore.findNotes(query);
  return { success: true, results };
});

// Timer operations
ipcMain.handle('set-timer', async (event, name, durationMs) => {
  const timer = settingsStore.addTimer(name, durationMs);
  return { success: true, timer };
});

ipcMain.handle('get-timers', async () => {
  return { success: true, timers: settingsStore.getActiveTimers() };
});

// Model operations
ipcMain.handle('discover-models', async () => {
  const models = await inferenceClient.discoverModels();
  return { success: true, models };
});

ipcMain.handle('set-model', async (event, modelId) => {
  inferenceClient.setModel(modelId);
  return { success: true };
});

ipcMain.on('set-listening-state', (event, enabled) => {
  settingsStore.setSetting('voiceEnabled', enabled);
});

// ==================== Memory IPC (main-process-only database access) ====================

function memoryGuard() {
  return memoryStore;
}

ipcMain.handle('memory-list', async (event, opts = {}) => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    return { success: true, memories: mem.list({ level: opts.level || null, limit: opts.limit || 200 }) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('memory-search', async (event, query, opts = {}) => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    return { success: true, memories: mem.search(query, { levels: opts.levels || null, limit: opts.limit || 20 }) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('memory-add', async (event, text, level = 'user') => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    return { success: true, memory: mem.add({ level, text, source: 'panel' }) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('memory-update', async (event, id, text) => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    const row = mem.update(id, text);
    return row ? { success: true, memory: row } : { success: false, error: `No memory with id ${id}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('memory-delete', async (event, id) => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    const ok = mem.delete(id);
    return ok ? { success: true } : { success: false, error: `No memory with id ${id}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('memory-pin', async (event, id) => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    const row = mem.pin(id);
    return row ? { success: true, memory: row } : { success: false, error: `No memory with id ${id}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('memory-unpin', async (event, id) => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    const row = mem.unpin(id);
    return row ? { success: true, memory: row } : { success: false, error: `No memory with id ${id}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('memory-get-auto-capture', async () => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  return { success: true, enabled: mem.getAutoCapture() };
});

ipcMain.handle('memory-set-auto-capture', async (event, enabled) => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    return { success: true, enabled: mem.setAutoCapture(Boolean(enabled)) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// ==================== Workspace IPC ====================
// The renderer only sends strings; every path is validated inside
// WorkspaceService in this process (see services/workspace-service.js).
// File contents are data: nothing here executes them, and there is no
// shell/terminal operation exposed to the renderer or the model.

ipcMain.handle('workspace-get-state', async () => {
  if (!workspaceService) return { success: false, error: 'Workspace unavailable' };
  try {
    return { success: true, workspace: workspaceService.status() };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Native folder picker. The chosen folder becomes the workspace root.
ipcMain.handle('workspace-choose-folder', async (event) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  if (!workspaceService) return { success: false, error: 'Workspace unavailable' };
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose your AXIOM workspace folder',
    buttonLabel: 'Select folder',
    properties: ['openDirectory', 'createDirectory']
  });
  if (result.canceled || !result.filePaths || !result.filePaths.length) {
    return { success: false, canceled: true };
  }
  try {
    workspaceService.setRoot(result.filePaths[0]);
    return { success: true, workspace: workspaceService.status() };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Change the active project from the Settings panel.
ipcMain.handle('workspace-set-active-project', async (event, name) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  if (!workspaceService) return { success: false, error: 'Workspace unavailable' };
  try {
    workspaceService.setActiveProject(name || null);
    return { success: true, workspace: workspaceService.status() };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Open the workspace folder in the file manager.
ipcMain.handle('workspace-open', async (event) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  if (!workspaceService) return { success: false, error: 'Workspace unavailable' };
  try {
    const root = workspaceService.requireRoot();
    const err = await shell.openPath(root);
    return err ? { success: false, error: err } : { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Open a workspace file with the default app / reveal it in the file manager.
// The path is workspace-relative and validated like every other operation.
ipcMain.handle('workspace-open-file', async (event, relPath) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  if (!workspaceService) return { success: false, error: 'Workspace unavailable' };
  try {
    const full = workspaceService.resolveWorkspaceRelative(relPath);
    const err = await shell.openPath(full);
    return err ? { success: false, error: err } : { success: true, path: full };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('workspace-show-in-folder', async (event, relPath) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  if (!workspaceService) return { success: false, error: 'Workspace unavailable' };
  try {
    const full = workspaceService.resolveWorkspaceRelative(relPath);
    shell.showItemInFolder(full);
    return { success: true, path: full };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// ==================== Browser tab IPC ====================
// The guest view is sandboxed (no preload, no Node, separate session) and
// restricted to public HTTPS destinations. Every handler re-checks policy;
// nothing the page says or does can reach these channels except the
// renderer UI itself.

ipcMain.handle('browser-open', async (event, url) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  if (!browserService) return { success: false, error: 'Browser unavailable.' };
  try {
    const r = await browserService.open(String(url || ''));
    if (!r.ok) return { success: false, error: r.reason, blocked: r.reason };
    return { success: true, state: browserService.getState() };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('browser-back', async (event) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  return browserService ? { success: true, ...browserService.back() } : { success: false, error: 'Browser unavailable.' };
});

ipcMain.handle('browser-forward', async (event) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  return browserService ? { success: true, ...browserService.forward() } : { success: false, error: 'Browser unavailable.' };
});

ipcMain.handle('browser-reload', async (event) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  return browserService ? { success: true, ...browserService.reload() } : { success: false, error: 'Browser unavailable.' };
});

ipcMain.handle('browser-close', async (event) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  return browserService ? { success: true, ...browserService.close() } : { success: false, error: 'Browser unavailable.' };
});

ipcMain.handle('browser-set-bounds', async (event, bounds) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  if (browserService) browserService.setBounds(bounds);
  return { success: true };
});

ipcMain.handle('browser-state', async (event) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  return { success: true, state: browserService ? browserService.getState() : { open: false } };
});

ipcMain.handle('browser-extract', async (event) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  if (!browserService) return { success: false, error: 'Browser unavailable.' };
  const r = await browserService.extract();
  return { success: r.ok, ...r };
});

// ==================== Jobs / literature-watch IPC ====================

const SCHOLAR_ALERT_STEPS = [
  'Google Scholar does not offer an API, so AXIOM never scrapes it. To get Scholar alerts:',
  '1. Create a free Google account and sign in at scholar.google.com.',
  '2. Click the menu (☰) → "Alerts", or use the query window above.',
  '3. Run your reviewed query, then click "Create alert" on the results page.',
  '4. Choose delivery frequency (e.g. "Weekly") and your email address.',
  '5. Scholar will email you when new papers match — or open scholar.google.com/scholar/alerts to manage them.'
].join('\n');

ipcMain.handle('watch-preview', async (event, payload) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  const incoming = payload && Array.isArray(payload.queries) && payload.queries.length > 0
    ? payload.queries
    : DEFAULT_QUERIES.map((q) => ({ name: q.name, searchQuery: q.searchQuery }));
  const queries = incoming.map((q) => {
    const searchQuery = String(q.searchQuery || '');
    return {
      name: String(q.name || '').trim() || 'Custom query',
      searchQuery,
      flags: flagAmbiguousTerms(searchQuery)
    };
  });
  return {
    success: true,
    queries,
    defaultSchedule: {
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      weekday: 0, // Sunday
      hour: 9,
      minute: 0
    }
  };
});

ipcMain.handle('jobs-list', async (event) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  return { success: true, jobs: schedulerService ? schedulerService.list() : [] };
});

ipcMain.handle('jobs-create', async (event, spec) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  if (!schedulerService) return { success: false, error: 'Scheduler unavailable.' };
  try {
    const s = spec || {};
    if (s.type === 'arxiv-watch') {
      // Review gate: ambiguous (speech-transcription-like) terms must be
      // confirmed by the user before the job is saved.
      const queries = Array.isArray(s.queries) ? s.queries : [];
      const allFlags = queries.flatMap((q) => flagAmbiguousTerms(String(q.searchQuery || '')));
      if (allFlags.length > 0 && !s.termsConfirmed) {
        return { success: false, needsReview: true, flags: allFlags };
      }
      const config = buildWatchConfig(queries);
      const keywords = Array.from(new Set(queries.flatMap((q) => Array.isArray(q.keywords) ? q.keywords : [])));
      if (keywords.length > 0) config.keywords = keywords;
      const job = schedulerService.create({
        name: s.name || 'Dissertation literature watch',
        type: 'arxiv-watch',
        enabled: !!s.enabled,
        schedule: s.schedule,
        config
      });
      return { success: true, job };
    }
    return { success: false, error: `Unknown job type: ${s.type}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('jobs-update', async (event, id, patch) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  try {
    return { success: true, job: schedulerService.update(id, patch || {}) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('jobs-pause', async (event, id) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  try {
    return { success: true, job: schedulerService.pause(id) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('jobs-resume', async (event, id) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  try {
    return { success: true, job: schedulerService.resume(id) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('jobs-run-now', async (event, id) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  try {
    const outcome = await schedulerService.runNow(id);
    return { success: true, outcome };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('jobs-remove', async (event, id) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  try {
    return { success: true, removed: schedulerService.remove(id) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// "Check against arXiv": dry-run one query so the user can confirm it works
// BEFORE a job is saved or enabled. Rate-limited by ArxivService (>=3s gap).
ipcMain.handle('watch-test-query', async (event, payload) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  const q = String((payload && payload.searchQuery) || '').trim();
  if (!q) return { success: false, error: 'The query is empty.' };
  if (!arxivService) return { success: false, error: 'arXiv service unavailable.' };
  try {
    const { totalResults, entries } = await arxivService.search(q, 5);
    return {
      success: true,
      totalResults,
      entries: entries.slice(0, 5).map((e) => ({
        title: e.title, link: e.link, id: e.id, published: e.published, authors: e.authors
      }))
    };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Read the Dissertation review queue for the Jobs panel viewer (works with
// or without Strata — it is plain Markdown on disk).
ipcMain.handle('watch-open-queue', async (event) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  if (!workspaceService || !workspaceService.status().configured) {
    return { success: false, error: 'Workspace folder is not set — open Settings → Workspace.' };
  }
  try {
    const r = workspaceService.readFile(WATCH_PROJECT, WATCH_QUEUE_PATH);
    return { success: true, exists: true, content: r.content };
  } catch (e) {
    return { success: true, exists: false, content: '' };
  }
});

// "Open in Scholar": opens the REVIEWED query in the OS browser (manual use
// only — no scraping, no bypassing). Returns the URL plus manual alert steps.
async function handleScholarOpen(payload) {
  const query = String((payload && payload.query) || '').trim();
  if (!query) return { success: false, error: 'No query to open.' };
  const url = `https://scholar.google.com/scholar?q=${encodeURIComponent(query)}`;
  try {
    if (browserService) {
      const r = browserService.openExternal(url);
      if (!r.ok) return { success: false, error: r.reason };
    } else {
      await shell.openExternal(url);
    }
    return { success: true, url, instructions: SCHOLAR_ALERT_STEPS };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

ipcMain.handle('scholar-open', async (event, payload) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  return handleScholarOpen(payload);
});