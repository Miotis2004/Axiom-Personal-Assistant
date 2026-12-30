# PROGRESS

## Status: PHASE 3 COMPLETE — Wake-word voice control implemented, documentation updated 2026-12-30

### Phase 1 (original)
- [x] Scaffolded index.html / styles.css / app.js (AXIOM identity, no external assets)
- [x] Command engine: help, timer(s)/cancel, note/notes/find, briefing, activity, calc, clear
- [x] State machine: idle / listening / processing / speaking / error (colored pill)
- [x] Timers: named, persisted as endAt timestamps, live countdown strip, spoken + logged completion
- [x] Notes: persisted in localStorage; list & find
- [x] Activity log: last 50 commands with ok/error outcome
- [x] calc: safe recursive-descent parser (extra capability, see NOTES.md)
- [x] Voice input: push-to-talk (pointer + keyboard), transcript review before run, graceful failure messages
- [x] Voice output: speechSynthesis, mute toggle (persisted), stop button + Esc
- [x] serve.ps1 static server (localhost:8123, traversal guard)
- [x] README.md (incl. online-recognition disclosure), NOTES.md
- [x] Acceptance checks in browser → REPORT.md
- [x] Fixed two bugs found during testing: calc tokenizer (RegExp lastIndex
      reset on null exec) and log flex min-height (page grew instead of
      scrolling internally)

### Phase 2 (Strata LLM integration)
- [x] Added /api/models and /api/chat proxy routes to serve.ps1 (loopback-only, env-var API key)
- [x] Model discovery via GET /v1/models; selection UI with 🤖 button in header
- [x] Conversational path: explicit commands first, else send to Qwen4 with conversation history
- [x] Structured tool-calling: save_note, find_notes, set_timer, get_briefing, calculate
- [x] Tool results fed back to model for natural-language confirmation
- [x] Clarifying-question handling for missing details (tested: "Set a timer" → asks for duration/name)
- [x] Error resilience: 502 responses when Strata unreachable; explicit commands still work
- [x] Increased max_tokens to 2048 to accommodate Qwen4's reasoning tokens
- [x] All six acceptance checks verified against real Strata endpoint → REPORT.md updated

### Phase 3 (wake-word voice control)
- [x] Removed push-to-talk mic button from command bar
- [x] Added persistent 🎙 voice control toggle in header (localStorage: axiom.voiceEnabled)
- [x] Implemented wake-word detection: "Axiom" and "Hey Axiom" (case-insensitive)
- [x] Support for single utterance ("Axiom, briefing") and two-part activation with pause
- [x] Wake phrase stripped before command submission
- [x] State machine: off → waiting → listening-for-command → paused (during speech) → back to waiting
- [x] Self-trigger prevention: recognition pauses during spoken replies, rearms after
- [x] Auto-submit through same path as typed input (no Enter/RUN needed for voice)
- [x] Visual feedback: button text shows state, voice hint area displays status
- [x] Browser limitations documented in README (remote processing, no on-device detection, opt-in required)
- [x] Permission error handling: disables voice control but keeps typing functional
- [x] Updated README.md with comprehensive voice control section and troubleshooting
- [x] Updated NOTES.md with wake-word design decisions and browser constraints
- [x] **Fixed transcript duplication bug:** Interim results now treated as replaceable previews using `event.resultIndex` and separate `accumulatedFinals` tracking. Each finalized command submitted exactly once. Verified "Hey Axiom, what time is it?" produces clean single submission.
- [x] Verified all 6 acceptance checks against real Strata endpoint → REPORT.md

## Resume hint
- Files: index.html, styles.css, app.js, serve.ps1. Data keys: axiom.notes,
  axiom.timers, axiom.activity, axiom.muted, axiom.model. Test server: `pwsh -File serve.ps1`
  then http://localhost:8123. Press Ctrl+C to stop the server cleanly. REPORT.md must distinguish real mic/speaker
  tests from test-double checks.

## Known issues fixed
- **Ctrl+C not stopping server** (fixed 2026-12-30): Added `CancelKeyPress` event handler in serve.ps1 to ensure deterministic shutdown when user presses Ctrl+C. Previously the listener could remain bound or the process would hang.
- **Empty LLM responses with low max_tokens** (fixed 2026-12-30): Qwen4 uses internal reasoning tokens that count toward the limit. With max_tokens=50–100, responses were empty with finish_reason="length". Increased to 2048 for reliable complete responses.