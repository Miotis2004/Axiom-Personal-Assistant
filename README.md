# AXIOM — local desktop assistant

AXIOM is a J.A.R.V.I.S.-inspired assistant that runs entirely in your browser on
your own machine. Plain HTML/CSS/JavaScript, no dependencies, no accounts, no
paid services, no external assets. All data lives in your browser's localStorage.

**Phase 2 addition:** Optional conversational AI via Strata LLM backend. When available, natural-language requests are handled by Qwen4; explicit commands (`help`, `timer 5 tea`, etc.) always work through the local command handlers.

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

## Voice

- **Speech output** uses the browser's built-in `speechSynthesis`. Mute with the
  "voice on/off" button; stop in-progress speech with the stop button or `Esc`.
- **Speech input** is push-to-talk (hold the 🎙 button) where
  `SpeechRecognition`/`webkitSpeechRecognition` exists (Chrome, Edge). The
  recognized text is placed in the input box for review/edit — it is never run
  automatically.
- **Fallback:** if the mic is denied, recognition fails, or the browser lacks
  support, everything remains fully usable by typing; AXIOM says so in the log.

## Does speech recognition use an online service?

**Possibly, yes.** This app makes no network requests itself, but Chrome and
Edge implement `SpeechRecognition` by routing audio to the vendor's cloud
recognition service (Google/Microsoft) unless an offline engine is configured.
Firefox does not implement it at all. Treat anything you say into the mic as
potentially leaving your machine. Speech *synthesis* is generally local to the
OS/browser voices. Notes, timers, and activity never leave localStorage.

## Scope

AXIOM never executes operating-system commands and needs no admin rights. It
only ever shows data it actually has (its own notes, timers, activity log, and
the system clock).