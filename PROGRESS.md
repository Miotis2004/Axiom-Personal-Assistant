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

### Phase 4 (sci-fi voice console redesign)
- [x] Redesigned interface as central status ring with state-driven visuals (off/waiting/listening/processing/speaking)
- [x] Added captions below ring showing current utterance and latest reply
- [x] Moved conversation transcript to slide-out side drawer (starts closed, preserves context when hidden)
- [x] Added "show transcript" / "hide transcript" UI commands (work offline via regex dispatcher)
- [x] Transcript button in header + close control + Esc key support
- [x] Responsive layout: full-width panel on narrow screens (<900px), side drawer on wide screens
- [x] Preserved all existing functionality: Strata integration, wake-word recognition, speech output, Ctrl+C server fix
- [x] Updated README.md with voice console interface documentation and keyboard shortcuts
- [x] Verified keyboard navigation works throughout new layout

### Phase 5 (caption layout polish)
- [x] Fixed status ring overlap with captions by changing justify-content from center to flex-start
- [x] Added gap between ring container and captions section for proper spacing
- [x] Made caption area wider (700px max-width) and left-aligned multi-line text
- [x] Implemented preview mode for long replies (>4 lines or >280 chars): max-height with gradient fade-out
- [x] Added "Read full reply →" button that opens transcript drawer and scrolls to the message
- [x] Short replies display in full without truncation
- [x] Responsive: captions go full-width on narrow screens (<900px)
- [x] Ring, preview, and input remain visible without overlapping at all viewport widths

### Phase 6 (visual reference match - teal ring + waveform)
- [x] Updated status ring to teal color scheme matching visual reference
- [x] Added SVG audio waveform visualization inside ring (decorative, animated during listening/speaking)
- [x] Moved state label below ring (was positioned around it) for cleaner layout
- [x] Enlarged ring container (360px) and ring (280px) for better visual presence
- [x] Added caption labels (YOU / AXIOM) with proper styling in reply preview
- [x] Improved spacing: 50px top padding, 40px gap between ring and captions
- [x] Responsive adjustments for narrow screens maintain proportions

### Phase 7 (voice settings - TTS voice selection)
- [x] Added Voice Settings button to header controls (⚙️ voice settings)
- [x] Created voice settings panel with list of available TTS voices from speechSynthesis.getVoices()
- [x] Each voice shows: name, language, local/remote badge
- [x] Preview button reads sample text: "AXIOM online. Your briefing is ready. You have one active timer and two saved notes."
- [x] Select button saves chosen voice to localStorage (axiom.selectedVoiceURI)
- [x] Selected voice used for all spoken replies and timer announcements
- [x] Voices refresh dynamically on voiceschanged event when panel is open
- [x] Refresh voices button to manually reload voice list
- [x] Recognition paused during voice previews (same as normal replies) to prevent self-triggering
- [x] Voice settings accessible via "voice settings" command (works offline)
- [x] Selection persists across page reloads
- [x] Responsive panel design: fixed position, scrollable voice list

## Resume hint
- Files: index.html, styles.css, app.js, serve.ps1. Data keys: axiom.notes,
  axiom.timers, axiom.activity, axiom.muted, axiom.model. Test server: `pwsh -File serve.ps1`
  then http://localhost:8123. Press Ctrl+C to stop the server cleanly. REPORT.md must distinguish real mic/speaker
  tests from test-double checks.

## Known issues fixed
- **Ctrl+C not stopping server** (fixed 2026-12-30): Added `CancelKeyPress` event handler in serve.ps1 to ensure deterministic shutdown when user presses Ctrl+C. Previously the listener could remain bound or the process would hang.
- **Empty LLM responses with low max_tokens** (fixed 2026-12-30): Qwen4 uses internal reasoning tokens that count toward the limit. With max_tokens=50–100, responses were empty with finish_reason="length". Increased to 2048 for reliable complete responses.