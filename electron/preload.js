const { contextBridge, ipcRenderer } = require('electron');

// Expose protected methods that allow the renderer process
// to use ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('electronAPI', {
  nativeSpeech: process.platform === 'win32',
  speakText: (text) => ipcRenderer.invoke('speak-text', text),
  stopSpeech: () => ipcRenderer.invoke('stop-speech'),
  showConsole: () => ipcRenderer.invoke('show-console'),
  setSpeechRecognition: (enabled) => ipcRenderer.invoke('set-speech-recognition', enabled),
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