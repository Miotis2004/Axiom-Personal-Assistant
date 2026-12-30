# PROGRESS

## Status: COMPLETE — all checks exercised, REPORT.md written 2026-12-30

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

## Resume hint
- Files: index.html, styles.css, app.js, serve.ps1. Data keys: axiom.notes,
  axiom.timers, axiom.activity, axiom.muted. Test server: `pwsh -File serve.ps1`
  then http://localhost:8123. Press Ctrl+C to stop the server cleanly. REPORT.md must distinguish real mic/speaker
  tests from test-double checks.

## Known issues fixed
- **Ctrl+C not stopping server** (fixed 2026-12-30): Added `CancelKeyPress` event handler in serve.ps1 to ensure deterministic shutdown when user presses Ctrl+C. Previously the listener could remain bound or the process would hang.