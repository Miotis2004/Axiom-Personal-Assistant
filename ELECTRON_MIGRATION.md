# AXIOM Electron Migration — Architecture Analysis

## Current Implementation Summary

### Command Dispatch (app.js lines ~400-600)
- **Explicit commands**: Regex-based dispatcher handles `help`, `timer(s)/cancel`, `note/notes/find`, `briefing`, `activity`, `calc`, `clear`
- **Conversational path**: Falls through to Strata LLM when no explicit command matches
- **Tool calling**: Structured tool calls (`save_note`, `find_notes`, `set_timer`, etc.) are executed and results fed back to model
- **State machine**: States = off, waiting, listening-for-command, processing, speaking

### Storage (app.js lines 8-27)
All data persisted in browser localStorage with keys:
- `axiom.notes` — Array of `{id, text, at}`
- `axiom.timers` — Array of `{id, name, endAt}`
- `axiom.activity` — Last 50 commands `{at, cmd, outcome}`
- `axiom.muted` — Boolean speech output mute state
- `axiom.voiceEnabled` — Persistent voice control toggle preference
- `axiom.selectedVoiceURI` — Browser TTS voice selection
- `axiom.selectedEngine` — "browser" or "kokoro" (new Kokoro integration)
- `axiom.model` — Selected Strata model ID

### Voice Input (app.js lines ~230-350)
- **Wake-word detection**: Text-based matching on continuous speech recognition results
- **Phrases**: "Axiom" and "Hey Axiom" (case-insensitive)
- **Two modes**: Single utterance ("Axiom, briefing") or two-part with pause (up to 1.5s)
- **Interim handling**: Uses `event.resultIndex` to prevent duplication; interims are replaceable previews
- **Auto-submit**: Finalized commands submitted through same path as typed input
- **Self-trigger prevention**: Recognition pauses during speech playback, rearms after

### Speech Output (app.js lines ~175-230)
- **Browser TTS**: Uses `speechSynthesis.speak()` with selected voice
- **Kokoro TTS**: New optional engine via `/api/tts` proxy to local worker
- **Cancellation**: Stop Speaking cancels both engines; late audio discarded
- **Mute toggle**: Persisted preference, stops all output when enabled

### Inference (serve.ps1 + app.js)
- **Backend**: Strata at `http://127.0.0.1:47831/v1` (configurable via env var)
- **Proxy routes**: `/api/models` (GET), `/api/chat` (POST) in serve.ps1
- **Model discovery**: Fetches model IDs from `/v1/models`
- **Conversation history**: In-memory array, max 20 messages
- **API key**: Optional, server-side only, never exposed to browser

### UI Components
- **Status ring**: Central SVG visualization with state-driven animations (teal color scheme)
- **Captions**: Current utterance + latest reply below ring; preview mode for long replies
- **Transcript drawer**: Slide-out side panel, starts closed, preserves context when hidden
- **Voice settings panel**: Engine selection (Browser/Kokoro), voice list with preview/select buttons
- **Model selector**: Dropdown in header showing current Strata model
- **Chips**: Quick-action buttons for common commands

### Server Architecture (serve.ps1)
- **Static file server**: Serves index.html, styles.css, app.js on localhost:8123
- **API proxy**: Forwards `/api/*` requests to Strata backend
- **Path traversal guard**: Validates requested paths stay within root directory
- **Ctrl+C handler**: Clean shutdown via `CancelKeyPress` event registration

## Migration Strategy

### Phase 1: Electron Shell Setup
1. Initialize npm project with Electron + React dependencies
2. Create main process (Electron) with window management and tray icon
3. Configure preload bridge with context isolation enabled
4. Test basic window show/hide/quit behavior

### Phase 2: Service Layer Extraction
Move logic from app.js into desktop service layer:
- **Command dispatcher**: Extract regex matching and execution logic
- **Timer manager**: Handle timer creation, countdown, alerts
- **Notes manager**: CRUD operations for notes storage
- **Settings persistence**: Migrate localStorage to Electron's userData path (JSON files)
- **Inference client**: HTTP requests to Strata/oMLX endpoints

### Phase 3: React UI Migration
Convert HTML/CSS/JS to React components:
- **App component**: Root container with state management
- **StatusRing component**: SVG visualization with animation states
- **Captions component**: Current/reply text display with preview mode
- **TranscriptDrawer component**: Slide-out panel with message list
- **VoiceSettingsPanel component**: Engine/voice selection UI
- **ModelSelector component**: Strata model dropdown
- **CommandInput component**: Text input with chips

### Phase 4: Voice Pipeline Integration
- **Background listening**: Implement native speech recognition that works when window hidden
- **Platform-specific handling**: Windows vs macOS microphone permissions
- **Kokoro integration**: Preserve existing worker interface or add clean abstraction
- **Browser fallback**: Keep Web Speech API as fallback where supported

### Phase 5: Data Migration
- **Export/Import**: Provide mechanism to transfer notes from browser localStorage
- **Settings sync**: Map old localStorage keys to new file-based storage
- **Backward compatibility**: Document how to run both versions side-by-side

## Key Challenges

### 1. Background Voice Recognition
**Problem**: Browser SpeechRecognition stops when window is hidden/minimized.
**Solution options**:
- Use native Node.js speech-to-text library (e.g., `@alexander-nesterchuk/speech-recognition`)
- Implement platform-specific solutions (Windows Speech API, macOS NSSpeechRecognizer)
- Keep window technically "visible" but off-screen (hacky, not recommended)

**Decision**: Start with keeping window visible but minimized to tray. Document limitation. Evaluate native solution in future phase.

### 2. State Management Across Window Hide/Show
**Problem**: React component state lost when window hidden if using traditional approaches.
**Solution**: Use Electron's IPC for state synchronization; keep critical state in main process service layer.

### 3. Data Persistence Migration
**Problem**: Browser localStorage not directly accessible from Electron main process.
**Solution**: 
- New storage: JSON files in `app.getPath('userData')`
- Migration tool: Export button in browser app → import in desktop app
- Or: Read Chrome's LevelDB directly (complex, fragile)

**Decision**: Implement export/import mechanism. Document manual migration steps.

### 4. Kokoro Worker Integration
**Current state**: kokoro-worker.ps1 runs separately, proxied through serve.ps1.
**Desktop approach**: 
- Option A: Spawn kokoro-worker.ps1 as child process from Electron main
- Option B: Bundle ONNX runtime directly in Electron (requires native modules)
- Option C: Keep worker separate, document manual startup

**Decision**: Start with Option C (manual startup). Evaluate bundling in future phase.

## File Structure Plan

```
axiom-desktop/
├── electron/
│   ├── main.js              # Main process entry point
│   ├── preload.js           # Preload bridge script
│   ├── services/
│   │   ├── command-dispatcher.js
│   │   ├── timer-manager.js
│   │   ├── notes-manager.js
│   │   ├── settings-store.js
│   │   └── inference-client.js
│   └── tray.js              # Tray icon management
├── src/                     # React source
│   ├── App.jsx
│   ├── components/
│   │   ├── StatusRing.jsx
│   │   ├── Captions.jsx
│   │   ├── TranscriptDrawer.jsx
│   │   ├── VoiceSettingsPanel.jsx
│   │   ├── ModelSelector.jsx
│   │   └── CommandInput.jsx
│   ├── hooks/
│   │   ├── useVoiceRecognition.js
│   │   ├── useSpeechSynthesis.js
│   │   └── useInference.js
│   └── styles/
│       └── axiom.css        # Migrated from styles.css
├── package.json
├── webpack.config.js        # Or Vite config
└── README.md
```

## Next Steps

1. ✅ Document current architecture (this file)
2. Initialize Electron + React project structure
3. Create minimal working shell with tray icon
4. Extract command dispatcher to service layer
5. Migrate first React component (StatusRing)
6. Test IPC communication between main and renderer
7. Incrementally migrate remaining components
8. Implement voice pipeline for background operation
9. Test acceptance checks on Windows
10. Document macOS build instructions

## Risks & Mitigations

| Risk | Impact | Mitigation |
|------|--------|------------|
| Background voice recognition doesn't work | High | Document limitation; evaluate native solutions later |
| Data loss during migration | Medium | Provide export/import tools; keep browser version working |
| Build complexity increases | Medium | Use standard tooling (Webpack/Vite); document setup steps |
| Performance regression | Low | Profile early; optimize bundle size if needed |
| macOS compatibility issues | Medium | Test on Mac early; use cross-platform APIs where possible |

## Success Criteria

- [ ] Launches without requiring serve.ps1
- [ ] Connects to Strata at configured endpoint
- [ ] Tray icon shows/hides window correctly
- [ ] Wake-word works when window visible
- [ ] Notes/timers persist across restarts
- [ ] Typed commands work offline
- [ ] Transcript drawer opens with history preserved
- [ ] Voice settings panel functional
- [ ] Stop Speaking cancels all audio
- [ ] Quit releases microphone and shuts down workers