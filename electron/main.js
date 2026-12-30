const { app, BrowserWindow, Tray, Menu, ipcMain } = require('electron');
const path = require('path');

// Service layer imports
const SettingsStore = require('./services/settings-store');
const CommandDispatcher = require('./services/command-dispatcher');
const InferenceClient = require('./services/inference-client');

let mainWindow = null;
let tray = null;
let settingsStore = null;
let commandDispatcher = null;
let inferenceClient = null;
let timerInterval = null;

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
    
    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Show AXIOM',
        click: () => {
          mainWindow.show();
        }
      },
      {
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
    
    tray.setContextMenu(contextMenu);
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