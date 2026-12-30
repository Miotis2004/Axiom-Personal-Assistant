# NOTES — decisions and rationale

## Visual identity
- Name: **AXIOM** (original; avoids trademark issues with "JARVIS").
- Look: graphite console with a signal-amber primary accent and phosphor-teal
  secondary, monospace HUD typography (Segoe UI + Cascadia Mono system fonts
  only — no external font/asset downloads), a pulsing "reactor core" brand
  mark, and a faint scanline texture on the conversation log. Everything is
  drawn with CSS; there are zero external assets.
- Status is communicated by a colored state pill (IDLE / LISTENING /
  PROCESSING / SPEAKING / ERROR) in the header.

## First-use affordance
- A welcome message plus one-tap chips (`help`, `briefing`, `note …`,
  `timers`, `calc`) sit directly above the input, and the input is focused on
  load, so the first useful action is obvious.

## Command phrasing
- Keyword-style commands (`timer 5 tea`, `note buy milk`, `find milk`) with
  case-insensitive regexes. Bare numbers on `timer` mean minutes; `30s`,
  `1h30m`, and written units also parse.

## Additional capability: `calc`
Chose a **safe arithmetic calculator** because:
1. It demonstrates a real, self-contained capability without network access.
2. It is implemented with a hand-written tokenizer + recursive-descent parser
   instead of `eval()`, so no arbitrary code can run — in keeping with the
   "no shell commands, keep everything inside the app" constraint.
3. It is instantly verifiable by eye, which suits the acceptance checks.
Supports `+ - * / % ^`/`**`, unary minus, parentheses, decimals; rejects
division by zero and malformed expressions with specific messages.

## Voice design
- Push-to-talk: hold the mic button (pointerdown/up), with keyboard
  Space/Enter support on the button for accessibility.
- Recognized transcript is loaded into the text input, selected, and **never
  auto-executed** — the user reviews/edits and presses Enter or RUN. This
  satisfies "show the recognized text before running the command".
- `speechSynthesis` output has a mute toggle (persisted) and a stop button;
  `Esc` also stops speech.
- All voice failures land in the log with an explicit "you can keep typing"
  message; the state pill returns to IDLE after 4 s.

## Persistence
- Notes, timers (as absolute `endAt` timestamps, so they survive reload and
  clock drift), the activity log (last 50), and the mute flag are stored in
  `localStorage` under `axiom.*` keys. Conversation log itself is ephemeral.

## Server
- `serve.ps1` uses `System.Net.HttpListener` on `http://localhost:8123` with a
  path-traversal guard; no installs needed. Any static server also works.
- **Ctrl+C handling:** the script registers a `CancelKeyPress` event handler that stops the listener cleanly before exit. Without this, Ctrl+C would terminate the process but leave the port bound until garbage collection ran (or fail entirely if the main thread was blocked in `GetContext()`). The handler ensures deterministic shutdown.

## Speech recognition and the network
- Documented in README: the app itself makes no network calls, but Chrome/Edge
  `SpeechRecognition` typically streams audio to the vendor's cloud service,
  so it may be online. Firefox lacks the API; the typed path covers it.

## Processing state
- Command execution has an intentional ~220 ms delay so the PROCESSING state
  is genuinely observable rather than decorative.