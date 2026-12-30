const { contextBridge, ipcRenderer } = require('electron');

// Expose protected methods that allow the renderer process
// to use ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('electronAPI', {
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
  
  // Voice control events from main process
  onToggleListening: (callback) => {
    ipcRenderer.on('toggle-listening', (event, enabled) => callback(enabled));
  },
  
  // Timer completion event from main process
  onTimerComplete: (callback) => {
    ipcRenderer.on('timer-complete', (event, data) => callback(data));
  },
  
  // Send listening state to main process (for tray menu sync)
  setListeningState: (enabled) => {
    ipcRenderer.send('set-listening-state', enabled);
  }
});