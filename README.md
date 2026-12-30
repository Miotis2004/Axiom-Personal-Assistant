# AXIOM — local desktop assistant

AXIOM is a J.A.R.V.I.S.-inspired assistant that runs entirely in your browser on
your own machine. Plain HTML/CSS/JavaScript, no dependencies, no accounts, no
paid services, no external assets. All data lives in your browser's localStorage.

**Phase 2 addition:** Optional conversational AI via Strata LLM backend. When available, natural-language requests are handled by Qwen4; explicit commands (`help`, `timer 5 tea`, etc.) always work through the local command handlers.

**Phase 3 redesign:** Sci-fi voice console interface with central status ring, wake-word activation ("Axiom" / "Hey Axiom"), and slide-out transcript drawer. The voice console is now the default screen; conversation history lives in a collapsible side panel that preserves context when hidden.

## Run it

From this folder:

```powershell
pwsh -File serve.ps1
```

Then open <http://localhost:8123>. Press **Ctrl+C** in the terminal to stop the server. (PowerShell's built-in web server also works:
`pwsh -Command "python -m http.server"` if you have Python — the script above
needs nothing installed.)

Any static file server works too; the app is three files: `index.html`,
`styles.css`, `app.js`.

## Strata LLM backend (optional)

AXIOM can use a locally-running Strata instance for conversational AI. The server proxies requests to Strata at `http://127.0.0.1:47831/v1` by default.

### Configuration

Set environment variables before starting the server:

```powershell
$env:AXIOM_STRATA_URL = "http://127.0.0.1:47831/v1"  # optional, this is the default
$env:AXIOM_STRATA_KEY = "your-api-key-here"           # optional, only if Strata requires auth
pwsh -File serve.ps1
```

The API key stays server-side and is never sent to the browser or logged.

### How it works

- On startup, AXIOM fetches available models from `GET /v1/models` through the proxy at `/api/models`.
- Click the 🤖 button in the header to select a model (defaults to the first available).
- Explicit commands (`help`, `timer`, `note`, etc.) are handled locally without any network call.
- Natural-language requests are sent to the selected model via `POST /v1/chat/completions` through `/api/chat`.
- The model can request AXIOM actions (save notes, set timers, search notes, get briefing, calculate) through structured tool calls. Results are fed back to the model for a natural-language confirmation.
- Conversation history is kept in memory for follow-up questions within the session.

### Checking connection status

When Strata is connected and a model is selected, the 🤖 button shows the model name (e.g., "🤖 qwen4"). If no models are available or the connection fails, it shows "🤖 no-model" and explicit commands still work fully.

## Voice control (wake-word activation)

AXIOM supports hands-free voice control using wake-word detection. Click the 🎙 button in the header to enable or disable voice control. Your preference is saved across sessions.

### How it works

- **Wake phrases:** Say "Axiom" or "Hey Axiom" to activate voice control.
- **Single utterance:** You can say the wake phrase and command together: "Axiom, briefing" or "Hey Axiom, set a 5 minute timer for tea."
- **Two-part activation:** Say "Axiom", pause briefly (up to 1.5 seconds), then speak your command: "briefing" or "what's the weather?"
- **Auto-submit:** Once your command is recognized, it's automatically submitted through the same path as typed input — no need to press Enter or RUN.
- **Spoken replies:** While AXIOM is speaking a reply, voice recognition pauses so it doesn't trigger itself. After the reply finishes, recognition rearms automatically.

### Browser limitations and privacy

**Important:** This implementation uses the browser's built-in `SpeechRecognition` API (Web Speech API). Here are the limitations:

1. **Browser support:** Only works in browsers that support the Web Speech API (Chrome, Edge, Safari). Firefox does not support it.
2. **Microphone permission required:** The browser will prompt for microphone access when you first enable voice control. You must grant permission for it to work.
3. **Remote processing:** Depending on your browser and OS configuration, speech recognition may process audio remotely (e.g., Chrome sends audio to Google's servers) even before hearing the wake phrase. This is outside AXIOM's control — it's how the Web Speech API works. Only the captured command text is sent to Strata; raw audio never leaves the browser.
4. **No on-device wake-word detection:** True on-device wake-word detection (like Porcupine or Snowboy) would require additional libraries or native code. This implementation uses continuous browser speech recognition with text-based wake-word matching, which means the browser is always listening once voice control is enabled.
5. **Opt-in by design:** Voice control is off by default. You must explicitly click the 🎙 button to enable it. Your preference persists across sessions, but the browser requires a user gesture (click) to start microphone access after page reload.

### Troubleshooting

- **"Microphone permission was denied":** Check your browser's site permissions for localhost:8123 and allow microphone access.
- **Voice control not starting:** Some browsers require a fresh user interaction each time the page loads. Click the 🎙 button again if it shows "needs-click" styling.
- **Wake word not detected:** Speak clearly and ensure your microphone is working. The wake phrases are case-insensitive: "axiom", "Axiom", "hey axiom", "Hey Axiom" all work.
- **Typed commands still work:** Even if voice control fails or is disabled, you can always type commands normally. All features remain accessible via keyboard.

## Commands

| Command | What it does |
|---|---|
| `help` | Full command reference |
| `timer 5 tea` | Start a timer (bare number = minutes; `30s`, `1h30m` also work) |
| `timers` | List active timers with live countdowns |
| `cancel tea` / `cancel all` | Cancel a timer by name |
| `note buy milk` | Save a note (survives reload) |
| `notes` | List notes |
| `find milk` | Search notes |
| `briefing` | Time + notes + timers summary |
| `activity` | Recent commands and outcomes |
| `calc 17*(3+4)` | Arithmetic (`+ - * / % ^`, parentheses, decimals) |
| `clear` | Clear the conversation log only |
| `show transcript` | Open the conversation transcript drawer |
| `hide transcript` | Close the conversation transcript drawer |

## Voice console interface

The main screen is a sci-fi voice console with:

- **Central status ring:** Visual indicator showing current state (VOICE OFF, AWAITING WAKE PHRASE, LISTENING FOR COMMAND, PROCESSING, SPEAKING). Ring color and animation change based on real app state.
- **Captions:** Current utterance and latest reply displayed below the ring for quick reference.
- **Transcript drawer:** Slide-out panel on the right containing full conversation history. Starts closed; opens via 📜 button or "show transcript" command. Preserves all messages even when hidden — opening/closing doesn't lose context.
- **Voice control toggle:** Clearly labeled Enable Listening / Disable Listening button in header. Persistent preference saved across sessions.
- **Compact input:** Typed command input with RUN button remains at bottom for keyboard users.

### Keyboard shortcuts

- `Enter` — run typed command
- `Esc` — stop speech or close transcript drawer (when focused)
- Tab navigation works throughout the interface

## Voice

- **Speech output** uses the browser's built-in `speechSynthesis`. Mute with the
  "voice on/off" button; stop in-progress speech with the stop button or `Esc`.
- **Voice settings:** Click the ⚙️ voice settings button (or type "voice settings") to audition and select from available text-to-speech voices. Each voice shows its name, language, and whether it's local or remote. Preview any voice with the ▶ Preview button before selecting. Your choice is saved and used for all spoken replies and timer announcements.
- **Wake-word activation:** Say "Axiom" or "Hey Axiom" to activate voice control (requires clicking Enable Listening first). Support for single utterance ("Axiom, briefing") or two-part activation with pause. See Voice Control section above for details.
- **Fallback:** if the mic is denied, recognition fails, or the browser lacks
  support, everything remains fully usable by typing; AXIOM says so in the log.

## Does speech recognition use an online service?

**Possibly, yes.** This app makes no network requests itself, but Chrome and
Edge implement `SpeechRecognition` by routing audio to the vendor's cloud
recognition service (Google/Microsoft) unless an offline engine is configured.
Firefox does not implement it at all. Treat anything you say into the mic as
potentially leaving your machine. Speech *synthesis* is generally local to the
OS/browser voices. Notes, timers, and activity never leave localStorage.

**Important for wake-word mode:** Continuous speech recognition means the browser may process audio remotely even before hearing the wake phrase. This is outside AXIOM's control — it's how the Web Speech API works. Only captured command text is sent to Strata; raw audio never leaves the browser. Voice control is opt-in by design (off by default).

## Scope

AXIOM never executes operating-system commands and needs no admin rights. It
only ever shows data it actually has (its own notes, timers, activity log, and
the system clock).