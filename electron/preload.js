const { contextBridge, ipcRenderer } = require('electron');

// Expose protected methods that allow the renderer process
// to use ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('electronAPI', {
  nativeSpeech: process.platform === 'win32',
  speakText: (text, voice) => ipcRenderer.invoke('speak-text', text, voice),
  stopSpeech: () => ipcRenderer.invoke('stop-speech'),
  showConsole: () => ipcRenderer.invoke('show-console'),
  setSpeechRecognition: (enabled) => ipcRenderer.invoke('set-speech-recognition', enabled),
  // Hold-to-dictate (push-to-talk): start/end/cancel a hold recording and
  // tell main the interaction is over (so a hold-only worker can be stopped).
  dictateStart: () => ipcRenderer.invoke('dictate-start'),
  dictateEnd: () => ipcRenderer.invoke('dictate-end'),
  dictateCancel: () => ipcRenderer.invoke('dictate-cancel'),
  dictateFinished: () => ipcRenderer.send('dictate-finished'),
  onSpeechRecognition: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('speech-recognition', listener);
    return () => ipcRenderer.removeListener('speech-recognition', listener);
  },
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  
  // Command dispatch — main entry point for user input
  dispatchCommand: (input) => ipcRenderer.invoke('dispatch-command', input),
  
  // Initial state hydration
  getInitialState: () => ipcRenderer.invoke('get-initial-state'),
  
  // Notes
  saveNote: (text) => ipcRenderer.invoke('save-note', text),
  findNotes: (query) => ipcRenderer.invoke('find-notes', query),
  
  // Timers
  setTimer: (name, durationMs) => ipcRenderer.invoke('set-timer', name, durationMs),
  getTimers: () => ipcRenderer.invoke('get-timers'),
  
  // Models
  discoverModels: () => ipcRenderer.invoke('discover-models'),
  setModel: (modelId) => ipcRenderer.invoke('set-model', modelId),
  
  // Memory (three-level persistent memory; SQLite access stays in main)
  memory: {
    list: (opts) => ipcRenderer.invoke('memory-list', opts),
    search: (query, opts) => ipcRenderer.invoke('memory-search', query, opts),
    add: (text, level) => ipcRenderer.invoke('memory-add', text, level),
    update: (id, text) => ipcRenderer.invoke('memory-update', id, text),
    remove: (id) => ipcRenderer.invoke('memory-delete', id),
    pin: (id) => ipcRenderer.invoke('memory-pin', id),
    unpin: (id) => ipcRenderer.invoke('memory-unpin', id),
    getAutoCapture: () => ipcRenderer.invoke('memory-get-auto-capture'),
    setAutoCapture: (enabled) => ipcRenderer.invoke('memory-set-auto-capture', enabled)
  },
  
  // Project workspace (paths are validated in the main process; the
  // renderer only ever sends strings)
  workspace: {
    getState: () => ipcRenderer.invoke('workspace-get-state'),
    chooseFolder: () => ipcRenderer.invoke('workspace-choose-folder'),
    setActiveProject: (name) => ipcRenderer.invoke('workspace-set-active-project', name),
    openFolder: () => ipcRenderer.invoke('workspace-open'),
    openFile: (relPath) => ipcRenderer.invoke('workspace-open-file', relPath),
    showInFolder: (relPath) => ipcRenderer.invoke('workspace-show-in-folder', relPath)
  },

  // Voice control events from main process
  onToggleListening: (callback) => {
    const listener = (_event, enabled) => callback(enabled);
    ipcRenderer.on('toggle-listening', listener);
    return () => ipcRenderer.removeListener('toggle-listening', listener);
  },
  
  // Timer completion event from main process
  onTimerComplete: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('timer-complete', listener);
    return () => ipcRenderer.removeListener('timer-complete', listener);
  },
  
  // Send listening state to main process (for tray menu sync)
  setListeningState: (enabled) => {
    ipcRenderer.send('set-listening-state', enabled);
  }
});