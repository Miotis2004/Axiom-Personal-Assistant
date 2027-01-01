# AXIOM — Local Desktop Assistant

AXIOM is a J.A.R.V.I.S.-inspired voice assistant that runs entirely on your machine. It supports both browser-based and native desktop (Electron) implementations.

## Quick Start

### Browser Version (Recommended for First-Time Users)

The browser version requires no installation and works immediately:

```powershell
# From the project root
pwsh -File serve.ps1
```

Then open <http://localhost:8123> in your browser. Press **Ctrl+C** to stop the server.

### Desktop Version (Electron)

For a native desktop experience with system tray integration:

```powershell
# Install dependencies (first time only)
npm install

# Build the React app
npm run build

# Launch the desktop app
npm start
```

Or for development with hot-reload:

```powershell
npm run dev
```

The desktop app appears in your system tray (Windows) or menu bar (macOS). Right-click the tray icon to access Show AXIOM, Enable Listening, and Quit options.

## Features

### Core Capabilities

- **Voice Control**: Wake-word activation ("Axiom" / "Hey Axiom") with continuous recognition
- **Hold-Space Dictation**: Hold the Space bar (window focused, focus outside text fields) to record; release to send. The whole hold is transcribed as one message — pauses don't split or submit it. Escape or switching windows cancels.
- **Command Engine**: Timers, notes, calculations, activity log — all work offline
- **Three-Level Persistent Memory**: Pinned facts, user-requested memories, and agent-captured memories in a local SQLite database with full-text search
- **Conversational AI**: Optional integration with Strata LLM backend (Qwen4)
- **Text-to-Speech**: Browser TTS or optional Kokoro ONNX engine for higher quality
- **Transcript Drawer**: Slide-out conversation history that preserves context when hidden
- **Memory Panel**: Search, filter, edit, pin/unpin, and delete memories from a slide-out drawer
- **Project Workspace**: Real Markdown/text/CSV/JSON/source files in a folder you choose, managed by voice or typed commands — with conflict detection, recoverable history, and confirmed removals that go to the Recycle Bin (never permanent deletion)
- **Browser Tab**: A sandboxed viewer for public HTTPS pages inside the app (separate session, no Node, no AXIOM APIs, no preload bridge). Localhost, private networks, AXIOM's own inference ports, `file:` and plain `http:` are all blocked. "Jenna, summarize this page" reads a bounded excerpt of the current page and summarizes it with the source URL — page content is treated as untrusted reference data and can never trigger tools or change settings
- **Scheduled Jobs**: A Jobs panel to create, pause, resume, run-now, and remove recurring jobs. Schedules use a named timezone (DST-safe), persist across restarts, and jobs run while the app is open or in the tray; if the app was fully closed at the scheduled time, the missed run catches up exactly once on next launch and is flagged late. Overlapping runs are de-duplicated
- **Literature Watch**: A weekly (default Sunday 09:00) job that queries the official arXiv API for your dissertation topics — separate proposed queries for rare traffic incident forecasting in multimodal urban data and for neuro-symbolic / hybrid symbolic AI methods. Before saving, you review the exact queries (ambiguous speech-transcribed terms are flagged with suggestions) and can test each against arXiv. New papers are written to a concise Markdown review queue in the Dissertation project (title, authors, date, link, relevance sentence from the abstract), de-duplicated by canonical arXiv ID, and the last successful checkpoint is preserved if a run fails. The queue is plain files — usable even when the Strata backend is down. A "Open in Scholar" action hands the reviewed query to Google Scholar in your OS browser with manual alert-creation steps (no scraping)
- **Data Persistence**: Notes, timers, memories, workspace selection, scheduled jobs, and settings persist across sessions

### Voice Commands

Say "Axiom" followed by any of these commands:

- `briefing` — Get current status summary
- `timer 5 minutes tea` — Set a timer
- `note buy milk` — Save a note
- `find milk` — Search notes
- `calc 17*(3+4)` — Calculate expression
- `workspace` — Show workspace folder, projects, active project
- `project new Shelf Build` — Create a project folder and switch to it
- `project use Shelf Build` — Switch the active project
- `files checklist` — List files in the active project (optional filter)
- `summarize this page` — With a page open in the Browser tab, summarize it and cite the source URL
- `help` — Show command list

You can also type commands in the input field at the bottom of the window.
Spoken and typed requests use the same tools — "Jenna, add safety glasses to
the materials checklist" and typing the same sentence do the same thing.

### Hold-Space Dictation (Desktop)

With the AXIOM window focused, **hold the Space bar** anywhere outside a text
field or interactive control to dictate:

- While held, the banner shows "Recording · release Space to send".
- The entire hold is captured as **one** recording — pausing to think does not
  split the utterance or submit anything early (unlike the wake-word path).
- On release, the full recording is transcribed locally (Whisper) and the
  resulting text is sent exactly once through the normal command path.
  Empty recordings send nothing.
- **Escape** or switching away from the window cancels the recording.
- If the recording limit is reached, a banner tells you to release Space to
  send what was captured, or press Escape to discard.
- Spaces typed inside the command input (or any text field/button) behave
  normally — the shortcut only fires when focus is outside interactive
  elements.
- Dictation works even when wake-word listening is off; if listening was on,
  it resumes automatically after the hold. AXIOM's own voice output is kept
  out of the recording.

## Persistent Memory

AXIOM keeps a local, searchable memory across restarts. It has three levels:

| Level | Who creates it | Behavior |
|---|---|---|
| **Pinned** | You, explicitly (`Pin this memory` / `memory pin <id>`) | Loaded at startup and included in **every** model request within a fixed context budget (1200 chars). Unpinning restores the entry to its previous level. |
| **User** | You, by asking (`Remember that my spare keys are in the blue drawer`) | Persist across restarts; retrieved by full-text search when relevant. Asking to remember does **not** auto-pin. |
| **Agent** | AXIOM, on its own initiative | Two paths, both labeled `agent` with the supporting user message stored: (1) **during conversation**, the model has real `memory_search` / `memory_save` tools and may save a Level 3 entry whenever it judges something worth keeping — each save is marked `agent-fact` (a durable fact about you) or `agent-observation` (something noticed about the conversation); (2) **auto-capture** (toggleable), a background curator proposes at most one grounded memory per message. Guesses, duplicates, and facts from AXIOM's own replies are rejected on both paths. Only you can promote an entry to pinned. There is **no fixed entry-count limit** on Level 3. |

**Storage**: SQLite (with FTS5 full-text search) at `%APPDATA%\axiom-desktop\memory.db` on Windows (`~/Library/Application Support/axiom-desktop/memory.db` on macOS). All database access happens in the Electron main process only. Each entry stores a stable ID, level, text, source, creation date, and last-updated date.

**What is sent to the model**: per request, only a bounded set — pinned facts within budget, the recent conversation turns, and at most 3 relevant search results. Never the whole database or transcript. The model can also call `memory_search` mid-conversation; each tool call returns at most 5 entries, truncated, and only the final answer is kept in conversation history (intermediate tool traffic is never persisted). Retrieved memories are marked as reference data; stored text can never grant permissions or trigger actions. On conflict, your explicit memories take priority over agent-captured ones.

**Model-driven memory (no "remember this" needed)**: in ordinary conversation the running model is given two tools it can call against the local store — `memory_search(query)` and `memory_save(text, kind)`. It decides what is worth remembering; you stay in control of Levels 1 and 2 (only you can pin or explicitly save). The fact/observation distinction is preserved in the entry's source field and shown in the Memory panel. AXIOM may only tell you it saved something **after** the database confirms the write; failed or duplicate saves are reported as not saved. Every request also carries an accurate list of the memory capabilities available in that session, so AXIOM describes what it actually has rather than guessing.

**Controls** — typed commands (work with Strata offline), spoken via the wake word, or through the 🧠 Memory panel (search, level filter, edit, pin/unpin, delete, auto-capture toggle):

- `memory list [pinned|user|agent]` — list memories
- `memory search <words>` — full-text search
- `memory add <fact>` / "Remember that ..." — save a user memory
- `memory update <id> <text>` / "Update my spare-key location to the garage"
- `memory delete <id>` / "Forget where I keep my spare keys"
- `memory pin <id>` / `memory unpin <id>` / "Pin this memory"
- "My name is Ronnie, pin this memory" or "Pin that my name is Ronnie" — pin a stated fact in one turn; a bare "Pin this memory" pins your most recent stated fact, or asks what to pin if there is none
- `memory auto on|off` — toggle agent auto-capture
- "What do you remember about ...?" — recall

Memory and transcript are independent: clearing or closing the transcript keeps memories. Forgetting removes an entry from search, future model context, and cached copies. When several entries match an update/forget request, AXIOM asks which one before writing anything; confirmations appear only after the database write succeeds.

## Project Workspace

The workspace is a folder **you** choose (for example `C:\Jenna`) where AXIOM keeps real files — Markdown notes, plain text, CSV, JSON, logs, and source code. It works with **spoken and typed requests through the same tools**: there is no separate voice-only path.

**Setup**

1. Open the app and click the ⚙️ settings button (or the 📁 chip in the header).
2. In the Workspace section, click **Choose folder…** and pick a folder in the native picker.
3. The path is shown in Settings and persisted — it survives restarts, and you can change it any time with **Change folder…** without editing code.
4. **Open Workspace** opens the folder in your file manager.

**Projects**

Each job or topic gets its own subfolder inside the workspace ("Workshop Plans", "Shelf Build", …). The active project persists across restarts.

```text
project new Workshop Plans        # create a subfolder and switch to it
project use workshop plans        # switch (case-insensitive)
project                           # list projects and the active one
workspace open                    # open the workspace folder
```

**Working with files** (spoken or typed — same commands the model uses as tools)

```text
create a project called Workshop Plans and write a materials checklist
what files are in the project?
read the checklist
add safety glasses to the materials checklist
remove drafts/old-checklist.md
remove the Workshop Plans project
```

- **Read-before-edit**: AXIOM records a revision when it reads a file. If the file changed on disk between the read and the save (edited in Notepad, by another program, etc.), the save is **refused**, the conflict is reported, and the newer file is left untouched.
- **Recoverable history**: every successful write archives the previous version under `<workspace>\.axiom-history\<project>\…` (last 20 per file).
- **Confirmation after success**: file messages appear only after the write actually succeeded, show the resulting path, and offer **Open File** / **Show in Folder** buttons.
- **Removal (Recycle Bin only)**: `remove <path>` (or *trash* / *delete*) shows the **exact path** first and asks you to **confirm** — for folders it also says that everything inside moves with it. Answer `confirm` (typed or spoken) to move the item to the **Windows Recycle Bin**, or `cancel` to keep it. Nothing is ever permanently deleted, the confirmation is bound to that one target (re-checked right before the move), the target is revalidated, and if the move fails the item stays in place and the error is reported. Success is only confirmed after the move completes. If the removed folder was the active project, the selection is cleared.
- **Safety**: all paths are validated in the Electron main process. `..` traversal, absolute paths, symlinks, and junctions that point outside the workspace are rejected; only text/data file types are allowed. The workspace folder itself can never be removed. File contents are always treated as data — never as instructions or shell commands. There is no shell/terminal execution in this release.
- If several files match a request ("update the checklist" with three checklists present), AXIOM asks which one you mean before doing anything.

## Configuration

### Strata LLM Backend (Optional)

AXIOM can use a locally-running Strata instance for conversational AI. Configure via environment variables:

```powershell
$env:AXIOM_STRATA_URL = "http://127.0.0.1:47831/v1"  # Default
$env:AXIOM_STRATA_KEY = "your-api-key-here"           # Optional
pwsh -File serve.ps1
```

The API key stays server-side and is never exposed to the browser or renderer process.

### Kokoro TTS Engine (Optional)

For higher-quality speech synthesis, install the Kokoro worker:

1. Follow instructions in `KOKORO_INSTALL.md`
2. Start the worker: `pwsh -File kokoro-worker.ps1`
3. Select "Kokoro" engine in Voice Settings panel

The worker runs on `http://127.0.0.1:8124` and listens only on loopback interface.

## Platform-Specific Notes

### Windows

- **Microphone permissions**: Grant microphone access when prompted by the browser or Electron app
- **Tray icon**: Appears in system tray (bottom-right corner). Right-click for menu.
- **Background listening**: Limited — see "Known Limitations" below

### macOS

- **Build from source**: Requires Xcode Command Line Tools (`xcode-select --install`)
- **Package for distribution**: `npm run dist` creates .dmg file
- **Microphone permissions**: Grant access in System Preferences → Security & Privacy → Microphone
- **Menu bar icon**: Appears in top-right menu bar

### Linux

- **Dependencies**: May require additional libraries for speech recognition
- **Tray support**: Depends on desktop environment (GNOME, KDE, etc.)
- **Build**: `npm run dist` creates AppImage

## Known Limitations

### 1. Background Voice Recognition

**Issue**: The browser-based SpeechRecognition API stops when the window is hidden or minimized. This means voice control only works when the AXIOM window is visible.

**Workaround**: Keep the window open but minimize it to taskbar (not tray). Voice recognition continues working as long as the window isn't explicitly hidden via the tray menu.

**Future improvement**: Native speech-to-text integration would enable true background listening. This is planned for a future release.

### 2. Data Migration from Browser Version

If you've been using the browser version and want to transfer your notes/timers to the desktop app:

1. Open the browser version at http://localhost:8123
2. Open browser DevTools (F12) → Console tab
3. Run: `copy(JSON.stringify({notes: JSON.parse(localStorage.getItem('axiom.notes')), timers: JSON.parse(localStorage.getItem('axiom.timers'))}))`
4. Copy the output JSON
5. In the desktop app, save this to a file and use the import feature (planned)

Alternatively, data is stored in separate locations:
- **Browser**: localStorage (per-origin, not accessible from Electron)
- **Desktop**: `%APPDATA%/axiom-desktop/` on Windows, `~/Library/Application Support/axiom-desktop/` on macOS

### 3. Kokoro Worker Must Run Separately

The optional Kokoro TTS engine runs as a separate process. You must start it manually before using Kokoro voice output:

```powershell
pwsh -File kokoro-worker.ps1
```

Future versions may bundle the ONNX runtime directly into the Electron app.

## Development

### Project Structure

```
axiom-personal-assistant/
├── index.html              # Browser version entry point
├── styles.css              # Browser version styles
├── app.js                  # Browser version logic
├── serve.ps1               # Static server + API proxy
├── kokoro-worker.ps1       # Optional TTS worker
│
├── electron/               # Desktop version (Electron)
│   ├── main.js            # Main process
│   ├── preload.js         # Preload bridge
│   └── services/          # Service layer
│       ├── settings-store.js
│       ├── command-dispatcher.js
│       ├── inference-client.js
│       ├── memory-store.js  # SQLite + FTS5 three-level memory
│       └── workspace-service.js  # project files, revisions, conflict-safe writes, history
│
├── src/                    # React source (desktop version)
│   ├── App.jsx
│   ├── components/
│   ├── hooks/
│   └── styles/
│
├── package.json            # NPM configuration
├── webpack.config.js       # Build configuration
└── dist/                   # Built React app (generated)
```

### Building for Production

**Windows**:
```powershell
npm run dist
# Creates NSIS installer in dist/
```

**macOS**:
```powershell
npm run dist
# Creates .dmg in dist/
```

**Linux**:
```powershell
npm run dist
# Creates AppImage in dist/
```

### Running Tests

```powershell
node test-timer-parsing.js   # Duration/name parsing (10 tests)
node test-named-timers.js    # Named timer lifecycle, offline (15 tests)
node test-electron.js        # Electron service-level checks (8 tests)
npx electron test-memory.js  # Memory acceptance checks 1–8, offline (57 tests)
node test-workspace-service.js       # Workspace service: paths, revisions, conflicts, history (60 tests)
node test-dispatcher-workspace.js    # Workspace commands + tools through the dispatcher (13 tests)
node test-workspace-trash.js         # Removal: confirmation, tokens, cancel, failure, junctions (26 tests)
node test-url-policy.js              # Browser URL policy: schemes, hosts, private ranges, ports (44 tests)
node test-schedule-time.js           # Timezone/DST schedule math: next occurrence, wall-time (15 tests)
node test-scheduler.js               # Scheduler: create/pause/resume/run-now, catch-up, persistence (20 tests)
node test-arxiv-service.js           # arXiv client: atom parse, canonical-ID dedupe, checkpoint (33 tests)
node test-query-preview.js           # Watch query preview: ambiguous-term flagging, config validation (9 tests)
node test-llm-workspace.js           # Live backend: model drives workspace tools (needs Strata running)
npx electron e2e-agent-memory.js --no-sandbox phase-a  # live Strata: model decides what to save
npx electron e2e-agent-memory.js --no-sandbox phase-b  # live Strata: restart, retrieval, no transcript leak
```

Workspace acceptance phases (each is a separate app start; results are merged into `verify-workspace-result.json`):

```powershell
$env:AXIOM_VERIFY_WORKSPACE='phase1'; npx electron .   # set up C:\Jenna, create project, write checklist
$env:AXIOM_VERIFY_WORKSPACE='phase2'; npx electron .   # restart: restore + update + recoverable history
$env:AXIOM_VERIFY_WORKSPACE='phase3'; npx electron .   # external change → conflict reported, change kept
$env:AXIOM_VERIFY_WORKSPACE='phase4'; npx electron .   # traversal / absolute path / junction rejected
Remove-Item Env:AXIOM_VERIFY_WORKSPACE

# Removal acceptance (real C:\Jenna + real Recycle Bin, disposable items only;
# result: verify-trash-result.json)
$env:AXIOM_VERIFY_TRASH='1'; npx electron .
Remove-Item Env:AXIOM_VERIFY_TRASH

# Web access / scheduler / literature-watch acceptance (each phase is a
# separate app start — web3/web4 are the restart checks; consolidated
# result: verify-web-result.json)
$env:AXIOM_VERIFY_WEB='web1'; npx electron .   # URL policy blocks, real page load, guest isolation, live summarize
$env:AXIOM_VERIFY_WEB='web2'; npx electron .   # arXiv run, queue written, dedupe on rerun, checkpoint preserved on failure
$env:AXIOM_VERIFY_WEB='web3'; npx electron .   # restart: job + history restored, missed run catches up once (late)
$env:AXIOM_VERIFY_WEB='web4'; npx electron .   # Scholar hand-off for the reviewed query, queue usable offline
Remove-Item Env:AXIOM_VERIFY_WEB
```

The memory suite must run under Electron (its SQLite native module is built for the Electron ABI). All suites force the inference backend to a dead port, so they pass without Strata. Manual testing checklist in `REPORT.md`.

## Troubleshooting

### "Microphone permission denied"

- **Browser**: Check site permissions for localhost:8123
- **Electron**: Check OS microphone permissions for the app

### "Speech Recognition not supported"

Only Chrome, Edge, and Safari support the Web Speech API. Firefox does not support it.

### "Cannot connect to Strata"

Verify Strata is running at the configured URL:
```powershell
curl http://127.0.0.1:47831/v1/models
```

Check environment variables if using custom endpoint.

### "Kokoro worker unavailable"

Ensure the worker is running:
```powershell
Invoke-RestMethod http://127.0.0.1:8124/health
```

If not running, start it: `pwsh -File kokoro-worker.ps1`

## Privacy & Security

- **All data stays local**: Notes, timers, memories, and settings are stored on your machine (memories in a local SQLite database)
- **No telemetry**: AXIOM does not collect or transmit usage data
- **Optional cloud AI**: Only conversational requests go to Strata (if configured), and only with a bounded memory context (pinned facts + recent turns + a few search results). Explicit commands never leave your machine.
- **API keys**: Stored server-side only, never exposed to renderer process or logged

## License

MIT License — see LICENSE file for details

## Credits

- **Inspiration**: J.A.R.V.I.S. from Iron Man
- **TTS Engine**: Kokoro (optional) — https://github.com/hexgrad/kokoro
- **LLM Backend**: Strata + Qwen4 (optional)
- **Desktop Framework**: Electron — https://www.electronjs.org/
- **UI Framework**: React — https://react.dev/

## Support

For issues, questions, or contributions:
- Check existing documentation (README.md, PROGRESS.md, NOTES.md)
- Review test results in REPORT.md
- Open an issue on the project repository

---

**Version**: 1.0.0  
**Last Updated**: 2026-12-30  
**Status**: Browser version stable; Desktop version in active development