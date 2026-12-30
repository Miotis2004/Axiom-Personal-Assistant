const fs = require('fs');
const path = require('path');
const { app } = require('electron');

class SettingsStore {
  constructor() {
    this.dataDir = app.getPath('userData');
    this.settingsFile = path.join(this.dataDir, 'settings.json');
    this.notesFile = path.join(this.dataDir, 'notes.json');
    this.timersFile = path.join(this.dataDir, 'timers.json');
    this.activityFile = path.join(this.dataDir, 'activity.json');
    
    this.ensureDataDir();
    this.loadAll();
  }

  ensureDataDir() {
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }
  }

  loadAll() {
    this.settings = this.loadJSON(this.settingsFile, {});
    this.notes = this.loadJSON(this.notesFile, []);
    this.timers = this.loadJSON(this.timersFile, []);
    this.activity = this.loadJSON(this.activityFile, []);
  }

  loadJSON(filePath, defaultValue) {
    try {
      if (fs.existsSync(filePath)) {
        const data = fs.readFileSync(filePath, 'utf8');
        return JSON.parse(data);
      }
    } catch (e) {
      console.error(`Failed to load ${filePath}:`, e);
    }
    return defaultValue;
  }

  saveJSON(filePath, data) {
    try {
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
      return true;
    } catch (e) {
      console.error(`Failed to save ${filePath}:`, e);
      return false;
    }
  }

  // Settings methods
  getSetting(key, defaultValue = null) {
    return this.settings[key] !== undefined ? this.settings[key] : defaultValue;
  }

  setSetting(key, value) {
    this.settings[key] = value;
    this.saveJSON(this.settingsFile, this.settings);
  }

  // Notes methods
  getNotes() {
    return this.notes;
  }

  addNote(text) {
    const note = {
      id: Date.now(),
      text,
      at: new Date().toISOString()
    };
    this.notes.push(note);
    this.saveJSON(this.notesFile, this.notes);
    return note;
  }

  deleteNote(id) {
    this.notes = this.notes.filter(n => n.id !== id);
    this.saveJSON(this.notesFile, this.notes);
  }

  findNotes(query) {
    const lowerQuery = query.toLowerCase();
    return this.notes.filter(n => 
      n.text.toLowerCase().includes(lowerQuery)
    );
  }

  // Timers methods
  getTimers() {
    return this.timers;
  }

  addTimer(name, durationMs) {
    const timer = {
      id: Date.now(),
      name,
      endAt: Date.now() + durationMs,
      createdAt: new Date().toISOString()
    };
    this.timers.push(timer);
    this.saveJSON(this.timersFile, this.timers);
    return timer;
  }

  deleteTimer(id) {
    this.timers = this.timers.filter(t => t.id !== id);
    this.saveJSON(this.timersFile, this.timers);
  }

  getActiveTimers() {
    const now = Date.now();
    return this.timers.filter(t => t.endAt > now);
  }

  // Activity log methods
  getActivity(limit = 50) {
    return this.activity.slice(-limit);
  }

  logActivity(cmd, outcome) {
    this.activity.push({
      at: new Date().toISOString(),
      cmd,
      outcome
    });
    
    // Keep only last 100 entries
    if (this.activity.length > 100) {
      this.activity = this.activity.slice(-100);
    }
    
    this.saveJSON(this.activityFile, this.activity);
  }

  // Migration from browser localStorage
  migrateFromBrowser(exportedData) {
    try {
      if (exportedData.notes) {
        this.notes = exportedData.notes;
        this.saveJSON(this.notesFile, this.notes);
      }
      
      if (exportedData.timers) {
        this.timers = exportedData.timers;
        this.saveJSON(this.timersFile, this.timers);
      }
      
      if (exportedData.settings) {
        this.settings = { ...this.settings, ...exportedData.settings };
        this.saveJSON(this.settingsFile, this.settings);
      }
      
      return true;
    } catch (e) {
      console.error('Migration failed:', e);
      return false;
    }
  }

  // Export for backup/migration
  exportAll() {
    return {
      notes: this.notes,
      timers: this.timers,
      activity: this.activity,
      settings: this.settings,
      exportedAt: new Date().toISOString()
    };
  }
}

module.exports = SettingsStore;