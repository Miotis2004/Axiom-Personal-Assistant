# PROGRESS

## Status: ELECTRON MIGRATION IN PROGRESS — Phase 1 complete, Phase 2 starting 2026-12-30

### Current Browser Version (Phases 1-7 Complete)
- [x] Plain HTML/CSS/JS implementation with no dependencies
- [x] Command engine: help, timer(s)/cancel, note/notes/find, briefing, activity, calc, clear
- [x] State machine: off / waiting / listening-for-command / processing / speaking
- [x] Timers: named, persisted as endAt timestamps, live countdown strip
- [x] Notes: persisted in localStorage; list & find
- [x] Activity log: last 50 commands with ok/error outcome
- [x] calc: safe recursive-descent parser
- [x] Voice input: wake-word detection ("Axiom" / "Hey Axiom")
- [x] Voice output: speechSynthesis + optional Kokoro TTS engine
- [x] Strata LLM integration via serve.ps1 proxy
- [x] Sci-fi voice console UI with status ring, captions, transcript drawer
- [x] Voice settings panel with browser/Kokoro engine selection
- [x] serve.ps1 static server + API proxy (localhost:8123)

### Electron Migration Status

#### Phase 1: Architecture Analysis ✅ COMPLETE
- [x] Documented current implementation in ELECTRON_MIGRATION.md
- [x] Analyzed command dispatch, storage, voice input/output, inference flow
- [x] Identified key challenges (background voice recognition, data migration)
- [x] Planned file structure and migration strategy

#### Phase 2: Project Setup ✅ IN PROGRESS
- [x] Created package.json with Electron + React dependencies
- [x] Configured webpack for React bundling
- [x] Set up basic directory structure (electron/, src/)
- [ ] Install npm dependencies (`npm install`)
- [ ] Create build/icon.png placeholder for tray icon
- [ ] Test initial build process

#### Phase 3: Main Process & Tray 🔄 NEXT
- [ ] Implement window management (show/hide on close)
- [ ] Create tray icon with context menu (Show, Enable Listening, Quit)
- [ ] Add IPC handlers for renderer communication
- [ ] Test window hide/show behavior on Windows

#### Phase 4: Service Layer Extraction
- [ ] Extract command dispatcher from app.js → electron/services/command-dispatcher.js ✅ DONE
- [ ] Create settings store with JSON file persistence ✅ DONE
- [ ] Implement inference client for Strata/oMLX ✅ DONE
- [ ] Wire services into main process
- [ ] Test IPC communication between main and renderer

#### Phase 5: React UI Migration
- [x] Create App.jsx root component ✅ DONE
- [x] Migrate StatusRing component ✅ DONE
- [x] Migrate Captions component ✅ DONE
- [x] Migrate TranscriptDrawer component ✅ DONE
- [x] Migrate CommandInput component ✅ DONE
- [ ] Migrate VoiceSettingsPanel component
- [ ] Migrate ModelSelector component
- [ ] Integrate with service layer via IPC

#### Phase 6: Voice Pipeline Integration
- [ ] Implement voice recognition hook (useVoiceRecognition)
- [ ] Handle microphone permissions
- [ ] Test wake-word detection in Electron
- [ ] Document background listening limitations
- [ ] Preserve Kokoro integration or add clean abstraction

#### Phase 7: Data Migration Tools
- [ ] Create export function in browser app
- [ ] Create import function in desktop app
- [ ] Document manual migration steps
- [ ] Test data persistence across restarts

### Files Created So Far

**Electron Structure:**
- `package.json` — Project configuration with Electron + React deps
- `webpack.config.js` — Build configuration
- `electron/main.js` — Main process entry point (basic window/tray setup)
- `electron/preload.js` — Preload bridge with context isolation
- `src/index.jsx` — React app entry point
- `src/index.html` — HTML template

**React Components:**
- `src/App.jsx` — Root component with state management
- `src/components/StatusRing.jsx` — SVG visualization
- `src/components/Captions.jsx` — Current/reply text display
- `src/components/TranscriptDrawer.jsx` — Slide-out panel
- `src/components/CommandInput.jsx` — Text input with chips

**Service Layer:**
- `electron/services/settings-store.js` — JSON file-based persistence
- `electron/services/command-dispatcher.js` — Command routing logic
- `electron/services/inference-client.js` — Strata/oMLX HTTP client

**Styles:**
- `src/styles/axiom.css` — Migrated from styles.css (partial)

**Documentation:**
- `ELECTRON_MIGRATION.md` — Architecture analysis and migration plan

### Next Steps (Immediate)

1. **Install dependencies**: Run `npm install` to set up node_modules
2. **Create tray icon**: Add `build/icon.png` (simple 16x16 or 32x32 PNG)
3. **Test build**: Run `npm run build` to verify webpack configuration
4. **Launch Electron**: Run `npm start` to test basic window display
5. **Verify tray icon**: Check system tray shows AXIOM icon with menu

### Known Blockers

- **Background voice recognition**: Browser SpeechRecognition stops when window hidden. Need native solution or document limitation.
- **Data migration**: No direct access to browser localStorage from Electron. Need export/import mechanism.
- **Kokoro worker**: Currently runs separately. Need to decide whether to bundle or require manual startup.

### Resume Hint

To continue development:
```powershell
cd C:\DEV2\Axiom-Personal-Assistant
npm install                    # Install dependencies
npm run build                  # Build React app
npm start                      # Launch Electron app
```

For hot-reload during development:
```powershell
npm run dev                    # Starts webpack watch + Electron
```

Test the tray icon by right-clicking it in the system tray (Windows) or menu bar (macOS).

## Previous Phases (Browser Version)

See git history for complete browser version implementation. All phases 1-7 documented in previous PROGRESS.md versions.