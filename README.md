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
- **Command Engine**: Timers, notes, calculations, activity log — all work offline
- **Conversational AI**: Optional integration with Strata LLM backend (Qwen4)
- **Text-to-Speech**: Browser TTS or optional Kokoro ONNX engine for higher quality
- **Transcript Drawer**: Slide-out conversation history that preserves context when hidden
- **Data Persistence**: Notes, timers, and settings persist across sessions

### Voice Commands

Say "Axiom" followed by any of these commands:

- `briefing` — Get current status summary
- `timer 5 minutes tea` — Set a timer
- `note buy milk` — Save a note
- `find milk` — Search notes
- `calc 17*(3+4)` — Calculate expression
- `help` — Show command list

You can also type commands in the input field at the bottom of the window.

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
│       └── inference-client.js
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

No automated test suite yet. Manual testing checklist in `REPORT.md`.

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

- **All data stays local**: Notes, timers, and settings are stored on your machine
- **No telemetry**: AXIOM does not collect or transmit usage data
- **Optional cloud AI**: Only conversational requests go to Strata (if configured). Explicit commands never leave your machine.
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