const { app, BrowserWindow, Tray, Menu, ipcMain } = require('electron');
const path = require('path');
const { spawn } = require('node:child_process');
const startRecognition = require('./services/recognition');

// Service layer imports
const SettingsStore = require('./services/settings-store');
const CommandDispatcher = require('./services/command-dispatcher');
const InferenceClient = require('./services/inference-client');
const MemoryStore = require('./services/memory-store');

let mainWindow = null;
let tray = null;
let trayMenu = null;
let settingsStore = null;
let commandDispatcher = null;
let inferenceClient = null;
let memoryStore = null;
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
  const stop = stopRecognition;
  stopRecognition = null;
  if (stop) stop();
}

function syncTrayListening(enabled) {
  const item = trayMenu?.getMenuItemById('listen');
  if (item) item.checked = enabled;
}

function sendVoiceEvent(event) {
  if (event.kind === 'ready') syncTrayListening(true);
  if (event.kind === 'error') syncTrayListening(false);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('speech-recognition', event);
  }
}

ipcMain.handle('set-speech-recognition', (event, enabled) => {
  if (event.sender !== mainWindow?.webContents) return false;
  if (!enabled) {
    disableRecognition();
    syncTrayListening(false);
    return true;
  }
  if (process.platform !== 'win32') {
    sendVoiceEvent({ kind: 'error', text: 'Desktop microphone input currently requires Windows.' });
    return false;
  }
  if (!stopRecognition) {
    const stop = startRecognition(sendVoiceEvent, () => {
      if (stopRecognition === stop) stopRecognition = null;
    });
    stopRecognition = stop;
  }
  return true;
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

  commandDispatcher = new CommandDispatcher(settingsStore, inferenceClient, memoryStore);
  
  // Auto-discover models on startup (non-blocking)
  inferenceClient.discoverModels().then(models => {
    if (models.length > 0 && !inferenceClient.getModel()) {
      inferenceClient.setModel(models[0]);
      console.log('Auto-selected model:', models[0]);
    }
  }).catch(() => {});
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
  if (memoryStore) memoryStore.close();
});

// ==================== IPC Handlers ====================

ipcMain.handle('get-app-version', () => {
  return app.getVersion();
});

// Command dispatch — the main entry point for all user input
ipcMain.handle('dispatch-command', async (event, input) => {
  try {
    const result = await commandDispatcher.dispatch(input);
    return { success: true, result };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Get initial state (notes, timers, activity) for UI hydration
ipcMain.handle('get-initial-state', async () => {
  return {
    notes: settingsStore.getNotes(),
    timers: settingsStore.getActiveTimers(),
    activity: settingsStore.getActivity(10),
    model: inferenceClient.getModel(),
    muted: settingsStore.getSetting('muted', false),
    voiceEnabled: settingsStore.getSetting('voiceEnabled', false)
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