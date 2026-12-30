const { contextBridge, ipcRenderer } = require('electron');

// Expose protected methods that allow the renderer process
// to use ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('electronAPI', {
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  
  // Voice control events from main process
  onToggleListening: (callback) => {
    ipcRenderer.on('toggle-listening', (event, enabled) => callback(enabled));
  },
  
  // Send listening state to main process (for tray menu sync)
  setListeningState: (enabled) => {
    ipcRenderer.send('set-listening-state', enabled);
  }
});