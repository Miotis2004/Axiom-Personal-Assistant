# REPORT — AXIOM acceptance checks

Environment: Windows, app served by `serve.ps1` at http://localhost:8123,
tested in the harness's live Chromium-based browser (sidebar browser) at
1280x800 and 390x844 viewports. All interaction below was done through real
DOM events (typing, clicks, viewport switches) against the running app —
nothing was mocked.

## 1. Note survives reload (typed path, mic denied) — PASS
- Typed `note acceptance test milk` → "Note saved".
- Fully reloaded the page (`?v=2`), then typed `find milk` →
  "1 note(s) matching 'milk': 1. [12/30/2026] acceptance test milk".
- Mic-denied condition: in this test browser, microphone access was actually
  denied (see check 4), and the typed path worked throughout with no voice
  dependency.

## 2. Two timers, cancel one, only the other fires — PASS
- Started `timer 6s ping` and `timer 60s pong`; both appeared as live
  countdown chips in the timer strip (⏱ ping 3s / ⏱ pong 1m 00s).
- Typed `cancel pong` → "Timer 'pong' cancelled."
- `ping` fired on its own without intervention: log shows
  "⏱ Timer 'ping' is up." `pong` never fired; subsequent `timers` reported
  "No active timers."

## 3. Unknown command → useful response, then valid command — PASS
- Typed `do the flibberfiggly` → ERROR pill + "I don't know 'do the
  flibberfiggly'. Try: help — I can run timers, notes, briefings, activity,
  and calc."
- Immediately typed a valid command afterwards; the app stayed fully usable
  (the ERROR pill auto-cleared to IDLE after 4 s, and `help`/`briefing`/
  `activity` all ran normally afterwards).
- Honesty note: during this check, `calc 17*(3+4)` initially failed due to a
  tokenizer bug (RegExp lastIndex reset after a null exec). I reproduced it
  in Node, fixed `tokenize()` with manual coverage tracking, re-ran a 10-case
  parser test suite in Node (all correct: precedence, unary minus, `**`,
  parens, division-by-zero, malformed input), and re-verified in the browser:
  `calc 17*(3+4) = 119`.

## 4. Voice input: speak, review transcript, submit — UNVERIFIED (real mic)
- The `SpeechRecognition` API exists in the test browser. I pressed the mic
  button; the browser **actually denied microphone permission** (this is a
  real denial, not a simulation).
- The denial path was exercised for real: ERROR — voice pill, "Microphone
  permission was denied. You can keep using AXIOM by typing — every feature
  works without a microphone." then automatic return to IDLE, and typed
  commands continued to work. This satisfies the brief's fallback requirement
  with a genuine permission denial.
- The **success** path (speech → transcript in the input box for review →
  submit) could not be exercised: no real microphone was available to speak
  into, and I did not run a test double for the recognizer either. The
  code path is implemented (transcript is placed in the input, selected, and
  never auto-run) but is marked unverified rather than passed.

## 5. Stopping spoken response returns to usable state — PASS (real TTS start; no speaker audited)
- After a command, the status pill genuinely showed **SPEAKING** and the ⏹
  stop button appeared — i.e. `speechSynthesis` actually started an utterance
  in the test browser (`onstart` fired). I clicked ⏹: the pill returned to
  IDLE, the stop button disappeared, and the log recorded "Speech stopped."
  A following typed command ran normally.
- Caveat: I verified the speech *session* state machine live; I did not
  verify audible output through physical speakers, and audio was muted for
  most of the test run.

## 6. Narrow and wide window sizes — PASS
- Desktop 1280x800: single-screen layout, header + log + dock all visible.
  Found and fixed a real layout bug here: the conversation log grew the page
  instead of scrolling internally (missing `min-height: 0` on the flex
  child), which pushed the input off-screen. After the fix, document height
  equals viewport height.
- Mobile 390x844: input row wraps (full-width input, mic and RUN side by
  below), header stacks; a command was typed and executed successfully at
  this size; input and replies remained easy to find.
- Automated design audit at 1280x800: 0 contrast, overflow, clipping, or
  broken-image issues.

## Other observations
- Mute toggle works (🔊 voice on ↔ 🔇 voice off, persisted via localStorage).
- `briefing` shows date/time + notes + timers; `activity` shows the last 10
  commands with ✓/✗ outcomes, including the failed calc during check 3.
- `help` renders the full command reference; quick-start chips run commands.
- No console errors observed in snapshots; the app makes no network requests
  beyond fetching its own three static files from localhost.