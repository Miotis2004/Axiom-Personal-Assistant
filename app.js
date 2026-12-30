/* AXIOM — local desktop assistant.
   Plain JavaScript, no dependencies, no network. All data stays in localStorage. */
"use strict";

/* ============================ storage ============================ */

const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem("axiom." + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem("axiom." + key, JSON.stringify(value)); } catch { /* quota etc. */ }
  }
};

let notes    = store.get("notes", []);      // [{id, text, at}]
let timers   = store.get("timers", []);     // [{id, name, endAt}]
let activity = store.get("activity", []);   // [{at, cmd, outcome}]
let muted    = store.get("muted", false);

/* ============================ dom refs ============================ */

const $ = (sel) => document.querySelector(sel);
const logEl      = $("#log");
const cmdInput   = $("#cmd");
const runBtn     = $("#btn-run");
const micBtn     = $("#btn-mic");
const muteBtn    = $("#btn-mute");
const stopBtn    = $("#btn-stop");
const statusPill = $("#status-pill");
const statusText = $("#status-text");
const timerStrip = $("#timer-strip");
const voiceHint  = $("#voice-hint");
const chipsEl    = $("#chips");

/* ============================ state machine ============================ */

const STATES = ["idle", "listening", "processing", "speaking", "error"];
let state = "idle";

function setState(next, detail) {
  state = next;
  statusPill.className = "status state-" + next;
  statusText.textContent = next.toUpperCase() + (detail ? " — " + detail : "");
}

/* ============================ conversation log ============================ */

function addMsg(role, text) {
  const wrap = document.createElement("div");
  wrap.className = "msg " + role;
  const tag = document.createElement("div");
  tag.className = "tag";
  tag.textContent = role === "user" ? "you" : role === "axiom" ? "axiom" : role === "error" ? "error" : "system";
  const body = document.createElement("div");
  body.className = "body";
  body.textContent = text;
  wrap.append(tag, body);
  logEl.appendChild(wrap);
  logEl.scrollTop = logEl.scrollHeight;
  return body;
}

/* ============================ speech output ============================ */

const ttsAvailable = "speechSynthesis" in window;
let currentUtterance = null;

function updateMuteUI() {
  muteBtn.textContent = muted ? "🔇 voice off" : "🔊 voice on";
  muteBtn.classList.toggle("muted", muted);
  muteBtn.setAttribute("aria-pressed", String(muted));
}

function speak(text) {
  stopSpeaking();
  if (muted || !ttsAvailable || !text) {
    if (state !== "error") setState("idle");
    return;
  }
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 1.02;
  u.onstart = () => { setState("speaking"); stopBtn.classList.remove("hidden"); };
  u.onend = u.onerror = () => {
    currentUtterance = null;
    stopBtn.classList.add("hidden");
    if (state === "speaking") setState("idle");
  };
  currentUtterance = u;
  try { speechSynthesis.speak(u); } catch { if (state !== "error") setState("idle"); }
}

function stopSpeaking() {
  if (ttsAvailable) { try { speechSynthesis.cancel(); } catch {} }
  currentUtterance = null;
  stopBtn.classList.add("hidden");
}

muteBtn.addEventListener("click", () => {
  muted = !muted;
  store.set("muted", muted);
  updateMuteUI();
  if (muted) { stopSpeaking(); addMsg("system", "Speech output muted."); }
  else addMsg("system", "Speech output on.");
});

stopBtn.addEventListener("click", () => {
  stopSpeaking();
  setState("idle");
  addMsg("system", "Speech stopped.");
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && (state === "speaking" || currentUtterance)) {
    stopSpeaking(); setState("idle");
  }
});

/* ============================ speech input ============================ */

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognizer = null;
let micHeld = false;

function showVoiceHint(text) {
  voiceHint.textContent = text;
  voiceHint.classList.toggle("hidden", !text);
}

if (!SR) {
  micBtn.classList.add("unsupported");
  micBtn.title = "Speech recognition is not supported in this browser — typing works fully.";
  micBtn.addEventListener("click", () =>
    addMsg("system", "This browser has no speech recognition. Everything still works by typing — try the help command."));
} else {
  recognizer = new SR();
  recognizer.lang = navigator.language || "en-US";
  recognizer.interimResults = true;
  recognizer.maxAlternatives = 1;
  recognizer.continuous = false;

  recognizer.onstart = () => {
    setState("listening");
    micBtn.classList.add("live");
    showVoiceHint("Listening… release the mic button when done. You can review the text before running it.");
  };

  recognizer.onresult = (ev) => {
    let interim = "", final = "";
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const t = ev.results[i][0].transcript;
      if (ev.results[i].isFinal) final += t; else interim += t;
    }
    if (final) {
      cmdInput.value = final.trim();
      cmdInput.focus();
      cmdInput.select();
      showVoiceHint("Transcript ready — edit it if needed, then press Enter or RUN.");
    } else if (interim) {
      showVoiceHint("Hearing: “" + interim.trim() + "”");
    }
  };

  recognizer.onerror = (ev) => {
    const reasons = {
      "not-allowed": "Microphone permission was denied.",
      "service-not-allowed": "Microphone access is blocked by the browser or system.",
      "no-speech": "No speech was detected.",
      "audio-capture": "No microphone was found.",
      "network": "Speech recognition could not reach its service.",
      "aborted": ""
    };
    const msg = reasons[ev.error] !== undefined ? reasons[ev.error] : "Speech recognition failed (" + ev.error + ").";
    if (msg) {
      setState("error", "voice");
      addMsg("error", msg + " You can keep using AXIOM by typing — every feature works without a microphone.");
      setTimeout(() => { if (state === "error") setState("idle"); }, 4000);
    }
    micBtn.classList.remove("live");
    showVoiceHint("");
  };

  recognizer.onend = () => {
    micBtn.classList.remove("live");
    if (state === "listening") setState("idle");
    if (!cmdInput.value) showVoiceHint("");
  };

  // Push-to-talk: hold with mouse/touch. Click (press+release quickly) also works as toggle.
  micBtn.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    micHeld = true;
    try { recognizer.start(); } catch { /* already started */ }
  });
  const release = () => {
    if (!micHeld) return;
    micHeld = false;
    try { recognizer.stop(); } catch {}
  };
  micBtn.addEventListener("pointerup", release);
  micBtn.addEventListener("pointerleave", release);
  micBtn.addEventListener("keydown", (e) => {
    if ((e.key === " " || e.key === "Enter") && !e.repeat) {
      e.preventDefault();
      try { recognizer.start(); } catch {}
    }
  });
  micBtn.addEventListener("keyup", (e) => {
    if (e.key === " " || e.key === "Enter") { try { recognizer.stop(); } catch {} }
  });
}

/* ============================ helpers ============================ */

function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (h) return h + "h " + String(m).padStart(2, "0") + "m";
  if (m) return m + "m " + String(sec).padStart(2, "0") + "s";
  return sec + "s";
}

function fmtClock(d) {
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function logActivity(cmd, outcome) {
  activity.push({ at: Date.now(), cmd, outcome });
  if (activity.length > 50) activity = activity.slice(-50);
  store.set("activity", activity);
}

/* ============================ commands ============================ */

const HELP_TEXT =
`AXIOM command reference
────────────────────────────
timer 5 tea            start a 5-minute timer named "tea"
timer 30s break        seconds with an s suffix; bare numbers are minutes
timer 1h30m deep work  combine units
timers                 list active timers with countdowns
cancel tea              cancel a timer by name (or "all")
note buy milk           save a note (saved in this browser, survives reload)
notes                  list saved notes
find milk              search notes by keyword
briefing               time + notes + active timers at a glance
activity               recent commands and their outcomes
calc 17*(3+4)          arithmetic: + - * / % ^, parentheses, decimals
clear                  wipe the conversation log (saved data is untouched)
help                   show this list

Anything you say by microphone is shown as text first — review it, then run it.`;

function cmdHelp() { return HELP_TEXT; }

/* ---- timers ---- */

function parseDuration(str) {
  // "90", "90s", "5m", "1h", "1h30m", "45 seconds"
  let total = 0, matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(h|hr|hours?|m|min|mins?|minutes?|s|sec|secs|seconds?)?/gi;
  let m;
  while ((m = re.exec(str)) !== null) {
    const n = parseFloat(m[1]);
    const unit = (m[2] || "m").toLowerCase();
    matched = true;
    if (unit.startsWith("h")) total += n * 3600;
    else if (unit.startsWith("s")) total += n;
    else total += n * 60;
  }
  if (!matched || total <= 0) return null;
  return Math.round(total);
}

function cmdTimer(rest) {
  const parsed = parseDuration(rest);
  if (!parsed) return { ok: false, text: 'Timer usage: timer <duration> [name], e.g. "timer 5 tea" or "timer 30s break". Bare numbers mean minutes.' };
  const name = rest.replace(/\d+(?:\.\d+)?\s*(?:h|hr|hours?|m|min|mins?|minutes?|s|sec|secs|seconds?)?/gi, "").trim() || "timer";
  const id = "t" + Date.now() + Math.floor(Math.random() * 1e4);
  timers.push({ id, name, endAt: Date.now() + parsed * 1000 });
  store.set("timers", timers);
  renderTimers();
  return { ok: true, text: "Timer “" + name + "” started — " + fmtDuration(parsed * 1000) + " on the clock. I will announce it when it fires." };
}

function cmdTimers() {
  if (!timers.length) return { ok: true, text: "No active timers. Start one with: timer 5 tea" };
  const now = Date.now();
  const lines = timers.map((t, i) => "  " + (i + 1) + ". " + t.name + " — " + fmtDuration(t.endAt - now) + " remaining");
  return { ok: true, text: "Active timers:\n" + lines.join("\n") };
}

function cmdCancel(rest) {
  const q = rest.trim().toLowerCase();
  if (!q) return { ok: false, text: "Cancel which timer? Usage: cancel <name>  or  cancel all" };
  if (q === "all") {
    const n = timers.length;
    timers = []; store.set("timers", timers); renderTimers();
    return { ok: true, text: n ? "All " + n + " timer(s) cancelled." : "There were no timers to cancel." };
  }
  const hit = timers.find(t => t.name.toLowerCase().includes(q));
  if (!hit) return { ok: false, text: "No timer matching “" + rest.trim() + "”. See active ones with: timers" };
  timers = timers.filter(t => t.id !== hit.id);
  store.set("timers", timers); renderTimers();
  return { ok: true, text: "Timer “" + hit.name + "” cancelled." };
}

/* ---- notes ---- */

function cmdNote(rest) {
  const text = rest.trim();
  if (!text) return { ok: false, text: "Nothing to save. Usage: note <text>, e.g. note buy milk" };
  const note = { id: "n" + Date.now(), text, at: Date.now() };
  notes.push(note);
  store.set("notes", notes);
  return { ok: true, text: "Note saved (“" + text + "”). It will survive a reload." };
}

function cmdNotes() {
  if (!notes.length) return { ok: true, text: "No notes saved yet. Add one with: note <text>" };
  const lines = notes.map((n, i) => "  " + (i + 1) + ". [" + new Date(n.at).toLocaleDateString() + "] " + n.text);
  return { ok: true, text: notes.length + " note(s):\n" + lines.join("\n") };
}

function cmdFind(rest) {
  const q = rest.trim().toLowerCase();
  if (!q) return { ok: false, text: "Search for what? Usage: find <keyword>" };
  const hits = notes.filter(n => n.text.toLowerCase().includes(q));
  if (!hits.length) return { ok: true, text: "No notes matching “" + rest.trim() + "”." };
  const lines = hits.map((n, i) => "  " + (i + 1) + ". [" + new Date(n.at).toLocaleDateString() + "] " + n.text);
  return { ok: true, text: hits.length + " note(s) matching “" + rest.trim() + "”:\n" + lines.join("\n") };
}

/* ---- briefing ---- */

function cmdBriefing() {
  const now = new Date();
  const parts = ["Briefing for " + now.toLocaleDateString([], { weekday: "long", year: "numeric", month: "long", day: "numeric" }) +
                 ", " + fmtClock(now) + "."];
  if (timers.length) {
    parts.push("Active timers:");
    timers.forEach(t => parts.push("  • " + t.name + " — " + fmtDuration(t.endAt - Date.now()) + " remaining"));
  } else {
    parts.push("No active timers.");
  }
  if (notes.length) {
    const recent = notes.slice(-5).reverse();
    parts.push("Recent notes (" + notes.length + " saved):");
    recent.forEach(n => parts.push("  • " + n.text));
  } else {
    parts.push("No notes saved yet. Try: note <text>");
  }
  return { ok: true, text: parts.join("\n") };
}

/* ---- activity ---- */

function cmdActivity() {
  if (!activity.length) return { ok: true, text: "No activity recorded yet." };
  const recent = activity.slice(-10).reverse();
  const lines = recent.map(a =>
    "  " + fmtClock(new Date(a.at)) + "  " + (a.outcome === "ok" ? "✓" : "✗") + "  " + a.cmd);
  return { ok: true, text: "Recent commands (latest first):\n" + lines.join("\n") };
}

/* ---- calc (extra capability): safe recursive-descent arithmetic ---- */

function tokenize(src) {
  const toks = [];
  const re = /\s*(?:(\d+\.?\d*|\.\d+)|(\+\+|\*\*|[-+*/%^()]))/g;
  let m, i = 0, covered = 0; // NB: exec() resets lastIndex to 0 on null, so track coverage manually
  while ((m = re.exec(src)) !== null) {
    if (m.index > covered) {
      throw new Error("unexpected character near: “" + src.slice(covered, m.index).trim() + "”");
    }
    covered = m.index + m[0].length;
    if (m[1]) toks.push({ t: "num", v: parseFloat(m[1]) });
    else toks.push({ t: m[2] });
    i++;
    if (i > 500) throw new Error("expression too long");
  }
  if (covered < src.trim().length) {
    throw new Error("unexpected character near: “" + src.slice(covered).trim() + "”");
  }
  if (!toks.length) throw new Error("nothing to compute");
  return toks;
}

function evalExpr(src) {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const eat = (t) => { if (!peek() || peek().t !== t) throw new Error("expected " + t); return toks[p++]; };

  function parseExpr() {
    let v = parseTerm();
    while (peek() && (peek().t === "+" || peek().t === "-")) {
      const op = toks[p++].t;
      const r = parseTerm();
      v = op === "+" ? v + r : v - r;
    }
    return v;
  }
  function parseTerm() {
    let v = parseUnary();
    while (peek() && ["*", "/", "%"].includes(peek().t)) {
      const op = toks[p++].t;
      const r = parseUnary();
      if ((op === "/" || op === "%") && r === 0) throw new Error("division by zero");
      if (op === "*") v *= r; else if (op === "/") v /= r; else v %= r;
    }
    return v;
  }
  function parseUnary() {
    if (peek() && peek().t === "-") { p++; return -parseUnary(); }
    if (peek() && peek().t === "+") { p++; return parseUnary(); }
    return parsePow();
  }
  function parsePow() {
    const base = parseAtom();
    if (peek() && (peek().t === "^" || peek().t === "**")) { p++; return Math.pow(base, parseUnary()); }
    return base;
  }
  function parseAtom() {
    const tk = peek();
    if (!tk) throw new Error("expression ended unexpectedly");
    if (tk.t === "num") { p++; return tk.v; }
    if (tk.t === "(") { p++; const v = parseExpr(); eat(")"); return v; }
    throw new Error("unexpected token “" + tk.t + "”");
  }

  const result = parseExpr();
  if (p < toks.length) throw new Error("unexpected trailing input");
  if (!isFinite(result)) throw new Error("result is not a finite number");
  return Math.round(result * 1e10) / 1e10;
}

function cmdCalc(rest) {
  const src = rest.trim();
  if (!src) return { ok: false, text: "Usage: calc <expression>, e.g. calc 17*(3+4). Supports + - * / % ^ and parentheses." };
  try {
    const v = evalExpr(src);
    return { ok: true, text: src + " = " + v };
  } catch (e) {
    return { ok: false, text: "I could not compute that: " + e.message };
  }
}

/* ---- dispatcher ---- */

const COMMANDS = [
  { re: /^help$|^commands?$/,            run: () => ({ ok: true, text: cmdHelp() }) },
  { re: /^timer\b(?:\s+(.*))?$/i,        run: (m) => cmdTimer(m[1] || "") },
  { re: /^timers?$|^list timers$/i,      run: () => cmdTimers() },
  { re: /^cancel\b(?:\s+(.*))?$/i,       run: (m) => cmdCancel(m[1] || "") },
  { re: /^note\b(?:\s+(.*))?$/i,         run: (m) => cmdNote(m[1] || "") },
  { re: /^notes?$/i,                     run: () => cmdNotes() },
  { re: /^find\b(?:\s+(.*))?$/i,         run: (m) => cmdFind(m[1] || "") },
  { re: /^briefing$|^status report$/i,   run: () => cmdBriefing() },
  { re: /^activity$|^history$/i,         run: () => cmdActivity() },
  { re: /^calc\b(?:\s+(.*))?$/i,         run: (m) => cmdCalc(m[1] || "") },
  { re: /^clear$/,                       run: () => { logEl.innerHTML = ""; addMsg("system", "Log cleared. Saved notes and timers are untouched."); return { ok: true, text: "" }; } },
  { re: /^(?:what can you do|commands list)$/i, run: () => ({ ok: true, text: cmdHelp() }) },
];

function runCommand(raw) {
  const text = raw.trim();
  if (!text) return;
  addMsg("user", text);
  cmdInput.value = "";
  setState("processing");
  showVoiceHint("");

  // Small deliberate delay so the PROCESSING state is genuinely visible.
  setTimeout(() => {
    let result = null;
    for (const c of COMMANDS) {
      const m = text.match(c.re);
      if (m) { result = c.run(m); break; }
    }
    if (!result) {
      result = {
        ok: false,
        text: "I don't know “" + text + "”. Try: help — I can run timers, notes, briefings, activity, and calc."
      };
    }
    logActivity(text, result.ok ? "ok" : "error");
    if (result.ok && result.text) {
      addMsg("axiom", result.text);
      speak(result.text.replace(/[─·✓✗]/g, ""));
      setState("idle");
    } else if (result.ok) {
      setState("idle");
    } else {
      addMsg("error", result.text);
      speak(result.text);
      setState("error", "command");
      setTimeout(() => { if (state === "error") setState("idle"); }, 4000);
    }
  }, 220);
}

/* ============================ timer ticking ============================ */

function renderTimers() {
  timers = timers.filter(t => t.endAt > Date.now() - 5000); // prune stale
  if (!timers.length) {
    timerStrip.classList.add("hidden");
    timerStrip.innerHTML = "";
    return;
  }
  timerStrip.classList.remove("hidden");
  timerStrip.innerHTML = "";
  timers.forEach(t => {
    const chip = document.createElement("span");
    chip.className = "timer-chip";
    const left = Math.max(0, t.endAt - Date.now());
    chip.innerHTML = "⏱ <b></b> <span></span>";
    chip.querySelector("b").textContent = t.name;
    chip.querySelector("span").textContent = fmtDuration(left);
    timerStrip.appendChild(chip);
  });
}

setInterval(() => {
  const now = Date.now();
  const fired = timers.filter(t => t.endAt <= now);
  if (fired.length) {
    timers = timers.filter(t => t.endAt > now);
    store.set("timers", timers);
    fired.forEach(t => {
      addMsg("axiom", "⏱ Timer “" + t.name + "” is up.");
      speak("Timer " + t.name + " is up.");
    });
  }
  renderTimers();
}, 500);

/* ============================ wiring ============================ */

runBtn.addEventListener("click", () => runCommand(cmdInput.value));
cmdInput.addEventListener("keydown", (e) => { if (e.key === "Enter") runCommand(cmdInput.value); });

chipsEl.addEventListener("click", (e) => {
  const btn = e.target.closest(".chip");
  if (btn) runCommand(btn.dataset.cmd);
});

/* ============================ boot ============================ */

updateMuteUI();
renderTimers();
setState(ttsAvailable || SR ? "idle" : "idle");

if (!ttsAvailable) {
  addMsg("system", "This browser has no speech synthesis. AXIOM will reply in the log only — all features still work.");
}

addMsg("axiom",
`AXIOM online. I run locally in your browser — nothing leaves this machine.

Start here: type help for the full command list, or tap one of the buttons below.
Quick starts:  help   ·   timer 5 tea   ·   note buy milk   ·   briefing`);

cmdInput.focus();