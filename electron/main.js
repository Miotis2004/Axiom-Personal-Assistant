const { app, BrowserWindow, Tray, Menu, ipcMain } = require('electron');
const path = require('path');
const { spawn } = require('node:child_process');
const startRecognition = require('./services/recognition');

// Service layer imports
const SettingsStore = require('./services/settings-store');
const CommandDispatcher = require('./services/command-dispatcher');
const InferenceClient = require('./services/inference-client');

let mainWindow = null;
let tray = null;
let trayMenu = null;
let settingsStore = null;
let commandDispatcher = null;
let inferenceClient = null;
let timerInterval = null;
let stopRecognition = null;
let speechProcess = null;

function stopSpeech() {
  if (speechProcess) speechProcess.kill();
  speechProcess = null;
}

ipcMain.handle('speak-text', (event, text) => {
  if (event.sender !== mainWindow?.webContents || process.platform !== 'win32') return false;
  if (typeof text !== 'string' || !text.trim() || text.length > 32000) return false;
  stopSpeech();
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = path.join(__dirname, 'speak.ps1')
    .replace(/app\.asar([/\\])/, 'app.asar.unpacked$1');
  return new Promise((resolve) => {
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-File', script], {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore']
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
  commandDispatcher = new CommandDispatcher(settingsStore, inferenceClient);
  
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