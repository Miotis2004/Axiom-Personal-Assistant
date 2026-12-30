# NOTES — decisions and rationale

## Visual identity (Phase 4 redesign)
- Name: **AXIOM** (original; avoids trademark issues with "JARVIS").
- Look: Sci-fi voice console with central status ring, graphite base (#0a0e12), signal-amber primary accent (#ffb454), phosphor-teal secondary (#5fd3c4). Monospace HUD typography using system fonts only (Cascadia Mono / Segoe UI) — zero external assets.
- **Status ring:** Central circular indicator driven by real app state. Colors and animations change per state: off (gray, static), waiting (amber glow), listening (teal pulse animation), processing (amber spin), speaking (green pulse). Respects `prefers-reduced-motion` by disabling animations.
- **Captions:** Current utterance and latest reply displayed below ring for quick reference without opening transcript.
- **Transcript drawer:** Slide-out panel on right side (420px wide on desktop, full-width on mobile <900px). Starts closed; preserves all messages when hidden — opening/closing doesn't lose conversation context. Accessible via 📜 button, "show/hide transcript" commands, or Esc key when focused.

## First-use affordance
- Welcome message appears in transcript drawer (hidden by default but accessible via button or command). One-tap chips (`help`, `briefing`, `note …`, `timers`, `calc`) sit above input row. Input is focused on load so first useful action is obvious.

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

## Voice design (wake-word activation)
- **Wake-word based:** Replaced push-to-talk with continuous speech recognition and text-based wake-word matching. Default wake phrases are "Axiom" and "Hey Axiom" (case-insensitive).
- **Two modes supported:** Single utterance ("Axiom, briefing") or two-part activation ("Axiom" → pause up to 1.5s → "briefing"). Wake phrase is stripped before command submission.
- **Transcript handling fix:** Interim results are replaceable previews, NOT additive. We track `accumulatedFinals` separately from interims using `event.resultIndex` to avoid reprocessing. The combined hypothesis = accumulated finals + latest interim preview. This prevents successive partial versions of the same phrase from being concatenated into a long string. Each finalized command is submitted exactly once.
- **Persistent toggle:** 🎙 button in header enables/disables voice control; preference saved in localStorage under `axiom.voiceEnabled`. Browser requires user gesture (click) for mic permission after page reload, so we show a hint instead of auto-starting.
- **State machine:** off → waiting (for wake phrase) → listening-for-command (after wake detected) → paused (during spoken replies) → back to waiting. Visual feedback via button text and voice hint area.
- **Self-trigger prevention:** Recognition pauses while AXIOM speaks; rearms after speech ends by monitoring `currentUtterance` and state transitions.
- **Browser limitations documented:** Web Speech API may process audio remotely even before wake phrase (browser/OS dependent). Only captured command text sent to Strata, never raw audio. No true on-device wake-word detection without additional libraries. Opt-in by design — voice control off by default.
- **Typed commands unaffected:** All features work via keyboard regardless of voice status. Permission errors disable voice control but leave typing fully functional.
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
- **Phase 2: Strata proxy routes.** Added `/api/models` and `/api/chat` endpoints that proxy to the Strata LLM backend at `http://127.0.0.1:47831/v1` (configurable via `AXIOM_STRATA_URL` env var). Optional API key via `AXIOM_STRATA_KEY` stays server-side only. Both routes return JSON errors with 502 status when Strata is unreachable, so the frontend can explain the problem and fall back to explicit commands.

## Phase 2: Conversational AI design
- **Explicit commands first.** The regex dispatcher runs before any LLM call. Commands like `help`, `timer 5 tea`, `note buy milk` never touch the network — they're instant and work offline.
- **LLM fallback for natural language.** When no explicit command matches, the request goes to Qwen4 through the proxy. This preserves the original behavior while adding conversational capability.
- **Tool calling for actions.** The model can request five operations: `save_note`, `find_notes`, `set_timer`, `get_briefing`, `calculate`. Each maps directly to an existing command handler. Results are fed back to the model so it can confirm what actually happened (e.g., "I saved your note about the spare keys" rather than guessing).
- **Clarifying questions.** The system prompt instructs the model to ask for missing details instead of guessing. Tested: "Set a timer" → "How long should the timer be, and what would you like to name it?"
- **Conversation history.** Kept in memory (not localStorage) with a 20-message limit. Follow-up questions work within a session but don't persist across reloads — this keeps the privacy story simple ("nothing leaves this machine except optional LLM requests") while still supporting multi-turn dialogue.
- **Model selection UI.** A 🤖 button in the header opens a panel listing available models from `GET /v1/models`. Selection persists in localStorage under `axiom.model`. Default is the first available model.
- **Error resilience.** If Strata is down or no model is selected, the error message explains the problem and points users to explicit commands. The app remains fully functional for timers, notes, briefing, calc, and activity log without any LLM dependency.

## Why max_tokens = 2048?
Qwen4 uses reasoning tokens internally (visible in `usage.completion_tokens_details.reasoning_tokens`). With low limits like 50–100, the model exhausts its budget on reasoning and returns empty content with `finish_reason: "length"`. At 2048, there's enough room for both reasoning (~50–100 tokens typical) and a substantive response. Tested across simple greetings, tool calls, and follow-up questions — all produce complete responses.

## Speech recognition and the network
- Documented in README: the app itself makes no network calls, but Chrome/Edge
  `SpeechRecognition` typically streams audio to the vendor's cloud service,
  so it may be online. Firefox lacks the API; the typed path covers it.

## Processing state
- Command execution has an intentional ~220 ms delay so the PROCESSING state
  is genuinely observable rather than decorative.