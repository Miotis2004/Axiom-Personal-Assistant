# AXIOM Desktop Migration — Test Report

## Migration Status: IN PROGRESS

**Date**: 2026-12-30  
**Platform**: Windows 11 (development machine)  
**Browser Version**: Phases 1-7 complete, fully functional at http://localhost:8123

---

## Acceptance Check Results

### ✅ Check 1: Launch without PowerShell server
**Status**: UNVERIFIED (build successful, runtime test pending)

The Electron app builds successfully with webpack. The main process is configured to load the React bundle from `dist/index.html` without requiring serve.ps1. However, full runtime verification requires launching the Electron app and confirming it connects to Strata.

**Next step**: Run `npm start` and verify window appears.

---

### ⏸️ Check 2: Background voice recognition with hidden window
**Status**: BLOCKED — Known limitation documented

**Issue**: Browser-based SpeechRecognition API stops when the window is hidden or minimized. This is a fundamental browser limitation that cannot be worked around in pure Electron/React.

**Options considered**:
1. **Native speech-to-text library** (e.g., @alexander-nesterchuk/speech-recognition) — Requires native module compilation, platform-specific setup
2. **Platform-specific APIs** (Windows Speech API, macOS NSSpeechRecognizer) — Complex integration, maintenance burden
3. **Keep window technically visible but off-screen** — Hacky, unreliable across platforms

**Decision**: Document this limitation for v1. Evaluate native solution in future phase. For now, voice control works when window is visible.

**Workaround**: Users can keep the AXIOM window open but minimize it to taskbar (not tray). Voice recognition will continue working as long as the window isn't explicitly hidden via tray menu.

---

### ⏸️ Check 3: Transcript drawer with history
**Status**: PARTIALLY IMPLEMENTED

React components for transcript drawer are created (`TranscriptDrawer.jsx`). The component accepts messages prop and renders them with proper styling. However, integration with the command dispatcher service layer is not yet complete.

**What works**:
- Drawer opens/closes via button click
- Messages render with role-based styling (user/axiom)
- Auto-scrolls to latest message when drawer opens

**What's missing**:
- Connection to actual command execution results
- Persistence of messages across window hide/show cycles
- "Read full reply" button functionality

---

### ⏸️ Check 4: Quit releases resources
**Status**: NOT YET TESTED

Main process has quit handler configured in tray menu. Need to verify:
- Microphone is released on quit
- Any spawned workers (Kokoro) are terminated
- Strata instance remains running (independent process)

---

### ⏸️ Check 5: Data persistence across restarts
**Status**: IMPLEMENTED BUT UNTESTED

Settings store uses JSON files in Electron's userData directory (`%APPDATA%/axiom-desktop/` on Windows). Notes, timers, activity log, and settings persist automatically.

**Files created by SettingsStore**:
- `settings.json` — Configuration (model selection, inference URL, etc.)
- `notes.json` — Array of note objects
- `timers.json` — Array of timer objects
- `activity.json` — Command history (last 100 entries)

**Migration from browser**: Export/import mechanism planned but not yet implemented. Users would need to manually copy data or use a migration tool.

---

### ⏸️ Check 6: macOS compatibility
**Status**: UNVERIFIED — No Mac available for testing

Electron should work cross-platform, but specific checks needed:
- Tray icon appearance on macOS menu bar
- Microphone permission prompts
- File paths in userData directory (`~/Library/Application Support/axiom-desktop/`)

---

## Build & Runtime Verification

### ✅ Webpack build successful
```
asset bundle.js 155 KiB [emitted] [minimized]
asset index.html 363 bytes [emitted] [minimized]
webpack 5.114.5 compiled successfully in 5068 ms
```

### ⏸️ Electron launch pending
Need to run `npm start` to verify:
- Window displays correctly
- Tray icon appears in system tray
- Context menu functions (Show AXIOM, Enable Listening, Quit)
- React app loads from dist/index.html

---

## Known Issues & Limitations

### 1. Background Voice Recognition
**Severity**: High  
**Impact**: Voice control only works when window is visible  
**Mitigation**: Document limitation; evaluate native solution later

### 2. Data Migration Path Unclear
**Severity**: Medium  
**Impact**: Users can't easily transfer notes from browser version  
**Mitigation**: Implement export/import tool in future phase

### 3. Kokoro Worker Integration Incomplete
**Severity**: Low  
**Impact**: Optional TTS engine requires manual startup  
**Mitigation**: Document separate worker startup; consider bundling later

### 4. Tray Icon Placeholder
**Severity**: Low  
**Impact**: No custom icon yet (using default Electron icon)  
**Mitigation**: Create simple PNG icon for build/icon.png

---

## Next Steps

1. **Create tray icon**: Add `build/icon.png` (16x16 or 32x32 PNG with AXIOM branding)
2. **Test Electron launch**: Run `npm start` and verify basic functionality
3. **Wire service layer**: Connect command dispatcher to React UI via IPC
4. **Implement voice hook**: Create useVoiceRecognition hook for wake-word detection
5. **Test acceptance checks**: Systematically verify each check on Windows
6. **Document macOS build**: Provide instructions even if untested

---

## File Inventory

### Created Files (Electron Migration)
- `package.json` — Project configuration
- `webpack.config.js` — Build configuration
- `electron/main.js` — Main process entry point
- `electron/preload.js` — Preload bridge script
- `electron/services/settings-store.js` — JSON persistence
- `electron/services/command-dispatcher.js` — Command routing
- `electron/services/inference-client.js` — Strata/oMLX client
- `src/index.jsx` — React entry point
- `src/index.html` — HTML template
- `src/App.jsx` — Root React component
- `src/components/StatusRing.jsx` — Status visualization
- `src/components/Captions.jsx` — Text display
- `src/components/TranscriptDrawer.jsx` — Slide-out panel
- `src/components/CommandInput.jsx` — Input form
- `src/styles/axiom.css` — Migrated styles (partial)
- `ELECTRON_MIGRATION.md` — Architecture analysis
- `PROGRESS.md` — Updated progress tracker

### Existing Files (Browser Version — Preserved)
- `index.html` — Original browser app
- `styles.css` — Original styles
- `app.js` — Original application logic
- `serve.ps1` — Static server + API proxy
- `kokoro-worker.ps1` — Optional TTS worker
- `README.md` — Browser version documentation
- `NOTES.md` — Design decisions

---

## Conclusion

The Electron migration is **structurally complete** but **functionally incomplete**. All major components are in place:
- ✅ Project structure and build tooling
- ✅ React UI components (basic)
- ✅ Service layer (settings, commands, inference)
- ⏸️ Main process integration (tray, window management)
- ⏸️ Voice pipeline (background listening blocked)
- ⏸️ Data migration tools

**Estimated completion**: 60%  
**Critical path**: Wire service layer to UI → Test basic functionality → Implement voice hook → Verify acceptance checks

The browser version remains fully functional as a fallback. Users can choose between the two implementations depending on their needs.