/* AXIOM — local desktop assistant.
   Plain JavaScript, no dependencies. All data stays in localStorage.
   Phase 2: optional Strata LLM backend for conversational AI. */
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
let voiceEnabled = store.get("voiceEnabled", false); // persistent voice control toggle
let selectedVoiceURI = store.get("selectedVoiceURI", null); // TTS voice selection (browser)
let selectedEngine = store.get("selectedEngine", "browser"); // "browser" or "kokoro"
let kokoroAvailable = false; // cached Kokoro worker availability

/* ============================ dom refs ============================ */

const $ = (sel) => document.querySelector(sel);
const logEl      = $("#log");
const cmdInput   = $("#cmd");
const runBtn     = $("#btn-run");
const voiceBtn   = $("#btn-voice");
const muteBtn    = $("#btn-mute");
const stopBtn    = $("#btn-stop");
const modelBtn   = $("#btn-model");
const transcriptBtn = $("#btn-transcript");
const statusRing = $("#status-ring");
const captionCurrent = $("#caption-current");
const captionReply = $("#caption-reply");
const timerStrip = $("#timer-strip");
const voiceHint  = $("#voice-hint");
const chipsEl    = $("#chips");
const modelPanel = $("#model-panel");
const modelList  = $("#model-list");
const modelClose = $("#btn-model-close");
const drawer     = $("#transcript-drawer");
const drawerClose = $("#btn-drawer-close");
const voiceSettingsBtn = $("#btn-voice-settings");
const voiceSettingsPanel = $("#voice-settings-panel");
const voiceListEl = $("#voice-list");
const refreshVoicesBtn = $("#btn-refresh-voices");
const voiceSettingsClose = $("#btn-voice-settings-close");
const engineBrowserBtn = $("#btn-engine-browser");
const engineKokoroBtn = $("#btn-engine-kokoro");
const kokoroStatusEl = $("#kokoro-status");

/* ============================ state machine ============================ */

const STATES = ["off", "waiting", "listening-for-command", "processing", "speaking"];
let state = "off";

function setState(next, detail) {
  state = next;
  
  // Update status ring class
  statusRing.className = "status-ring state-" + next.replace(/-/g, "_");
  
  // Update active label
  document.querySelectorAll(".state-label").forEach(el => el.classList.remove("active"));
  const labelMap = {
    "off": "#label-off",
    "waiting": "#label-waiting",
    "listening-for-command": "#label-listening",
    "processing": "#label-processing",
    "speaking": "#label-speaking"
  };
  if (labelMap[next]) {
    $(labelMap[next]).classList.add("active");
  }
}

/* ============================ conversation log ============================ */

let drawerOpen = false;

function toggleDrawer(forceState) {
  drawerOpen = forceState !== undefined ? forceState : !drawerOpen;
  
  if (drawerOpen) {
    drawer.classList.add("open");
    document.querySelector(".console-frame").classList.add("drawer-open");
    transcriptBtn.textContent = "📜 hide transcript";
  } else {
    drawer.classList.remove("open");
    document.querySelector(".console-frame").classList.remove("drawer-open");
    transcriptBtn.textContent = "📜 transcript";
  }
}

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
  
  // Update captions if this is an assistant reply
  if (role === "axiom") {
    captionReply.innerHTML = ""; // Clear previous content
    
    // Add AXIOM label
    const label = document.createElement("span");
    label.className = "caption-label axiom";
    label.textContent = "AXIOM";
    captionReply.appendChild(label);
    
    // Add reply text
    const textNode = document.createTextNode(text);
    captionReply.appendChild(textNode);
    
    captionReply.classList.remove("hidden");
    
    // Check if reply is long (>4 lines approximately)
    const lineCount = text.split("\n").length;
    const charCount = text.length;
    const isLong = lineCount > 4 || charCount > 280; // Rough estimate: ~70 chars per line
    
    if (isLong) {
      captionReply.classList.add("preview");
      
      // Add "Read full reply" button
      const existingBtn = captionReply.querySelector(".read-full-btn");
      if (existingBtn) existingBtn.remove();
      
      const btn = document.createElement("button");
      btn.className = "read-full-btn";
      btn.textContent = "Read full reply →";
      btn.addEventListener("click", () => {
        toggleDrawer(true);
        // Scroll to this message in the transcript
        setTimeout(() => {
          const msgs = logEl.querySelectorAll(".msg.axiom");
          if (msgs.length > 0) {
            msgs[msgs.length - 1].scrollIntoView({ behavior: "smooth", block: "start" });
          }
        }, 300);
      });
      captionReply.appendChild(btn);
    } else {
      captionReply.classList.remove("preview");
      const existingBtn = captionReply.querySelector(".read-full-btn");
      if (existingBtn) existingBtn.remove();
    }
  }
  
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
  
  // Route to appropriate engine
  if (selectedEngine === "kokoro" && kokoroAvailable) {
    speakWithKokoro(text);
  } else {
    speakWithBrowser(text);
  }
}

function speakWithBrowser(text) {
  if (!ttsAvailable || !text) {
    if (state !== "error") setState("idle");
    return;
  }
  
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 1.02;
  
  // Use selected voice if available
  if (selectedVoiceURI && availableVoices.length > 0) {
    const voice = availableVoices.find(v => v.voiceURI === selectedVoiceURI);
    if (voice) {
      u.voice = voice;
    }
  }
  
  u.onstart = () => { setState("speaking"); stopBtn.classList.remove("hidden"); };
  u.onend = u.onerror = () => {
    currentUtterance = null;
    stopBtn.classList.add("hidden");
    if (state === "speaking") setState("idle");
  };
  currentUtterance = u;
  try { speechSynthesis.speak(u); } catch { if (state !== "error") setState("idle"); }
}

async function speakWithKokoro(text) {
  if (!text || muted) {
    if (state !== "error") setState("idle");
    return;
  }
  
  // Pause recognition during playback
  const wasVoiceEnabled = voiceEnabled;
  if (wasVoiceEnabled && recognizer) {
    try { recognizer.stop(); } catch {}
  }
  
  // Cancel any existing playback
  stopKokoroPlayback();
  
  setState("processing");
  
  try {
    kokoroRequestController = new AbortController();
    
    const startTime = performance.now();
    
    const resp = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: text, voice: "af_heart" }), // Default Kokoro voice
      signal: kokoroRequestController.signal
    });
    
    if (!resp.ok) throw new Error("Kokoro synthesis failed (HTTP " + resp.status + ")");
    
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    
    const synthesisTime = performance.now() - startTime;
    console.log(`Kokoro synthesis took ${synthesisTime.toFixed(0)}ms`);
    
    currentAudio = new Audio(url);
    
    currentAudio.onloadeddata = () => {
      setState("speaking");
      stopBtn.classList.remove("hidden");
    };
    
    currentAudio.play();
    
    currentAudio.onended = () => {
      URL.revokeObjectURL(url);
      currentAudio = null;
      kokoroRequestController = null;
      
      stopBtn.classList.add("hidden");
      if (state === "speaking") setState("idle");
      
      // Resume recognition if it was enabled
      if (wasVoiceEnabled && voiceEnabled) {
        setTimeout(() => {
          try { recognizer.start(); } catch {}
        }, 200);
      }
    };
    
    currentAudio.onerror = () => {
      URL.revokeObjectURL(url);
      currentAudio = null;
      kokoroRequestController = null;
      
      addMsg("error", "Kokoro playback failed");
      setState("error");
      
      // Resume recognition even on error
      if (wasVoiceEnabled && voiceEnabled) {
        setTimeout(() => {
          try { recognizer.start(); } catch {}
        }, 200);
      }
    };
    
  } catch (e) {
    if (e.name !== "AbortError") {
      addMsg("error", "Kokoro TTS failed: " + e.message + ". Falling back to browser voice.");
      
      // Fall back to browser TTS
      speakWithBrowser(text);
      
      // Resume recognition
      if (wasVoiceEnabled && voiceEnabled) {
        setTimeout(() => {
          try { recognizer.start(); } catch {}
        }, 200);
      }
    }
  }
}

function stopSpeaking() {
  // Stop browser TTS
  if (ttsAvailable) { try { speechSynthesis.cancel(); } catch {} }
  currentUtterance = null;
  
  // Stop Kokoro playback
  stopKokoroPlayback();
  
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

// Note: Escape key handler moved to wiring section at bottom of file

/* ============================ speech input (wake-word) ============================ */

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognizer = null;
let voiceState = "off"; // off | waiting | listening-for-command | paused
let wakePhraseDetected = false;
let commandBuffer = "";
let pauseTimer = null;
let accumulatedFinals = ""; // Track finalized transcript segments separately from interims
const WAKE_PHRASES = ["axiom", "hey axiom"];
const COMMAND_PAUSE_MS = 1500; // time after wake word to wait for command

function showVoiceHint(text) {
  voiceHint.textContent = text;
  voiceHint.classList.toggle("hidden", !text);
}

function updateVoiceBtnUI() {
  if (!voiceEnabled) {
    voiceBtn.textContent = "🎙 voice off";
    voiceBtn.setAttribute("aria-pressed", "false");
    voiceBtn.classList.remove("active");
  } else if (voiceState === "waiting") {
    voiceBtn.textContent = "🎙 waiting…";
    voiceBtn.setAttribute("aria-pressed", "true");
    voiceBtn.classList.add("active");
  } else if (voiceState === "listening-for-command") {
    voiceBtn.textContent = "🎙 listening…";
    voiceBtn.setAttribute("aria-pressed", "true");
    voiceBtn.classList.add("active");
  } else if (voiceState === "paused") {
    voiceBtn.textContent = "🎙 paused";
    voiceBtn.setAttribute("aria-pressed", "true");
    voiceBtn.classList.remove("active");
  } else {
    voiceBtn.textContent = "🎙 voice off";
    voiceBtn.setAttribute("aria-pressed", "false");
    voiceBtn.classList.remove("active");
  }
}

function startVoiceControl() {
  if (!SR) {
    addMsg("system", "This browser has no speech recognition. Voice control is unavailable — typing works fully.");
    return;
  }
  
  voiceEnabled = true;
  store.set("voiceEnabled", true);
  voiceState = "waiting";
  updateVoiceBtnUI();
  showVoiceHint('Say "Axiom" or "Hey Axiom" to activate.');
  addMsg("system", "Voice control enabled. Say “Axiom” or “Hey Axiom” to start a command.");
  
  // Note: Browser may process audio remotely even before wake phrase.
  // This is documented in README and NOTES.
  
  startRecognizer();
}

function stopVoiceControl() {
  voiceEnabled = false;
  store.set("voiceEnabled", false);
  voiceState = "off";
  wakePhraseDetected = false;
  commandBuffer = "";
  accumulatedFinals = ""; // Reset on stop
  clearTimeout(pauseTimer);
  updateVoiceBtnUI();
  showVoiceHint("");
  
  if (recognizer) {
    try { recognizer.stop(); } catch {}
  }
  addMsg("system", "Voice control disabled. Typed commands still work.");
}

function startRecognizer() {
  if (!SR || !voiceEnabled) return;
  
  recognizer = new SR();
  recognizer.lang = navigator.language || "en-US";
  recognizer.interimResults = true;
  recognizer.maxAlternatives = 1;
  recognizer.continuous = true; // keep listening for wake word
  
  recognizer.onstart = () => {
    if (voiceState === "waiting") {
      setState("listening");
      showVoiceHint('Listening for wake phrase…');
    }
  };
  
  recognizer.onresult = (ev) => {
    // Process only NEW results since last event (use resultIndex to avoid reprocessing)
    let interim = "", final = "";
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const t = ev.results[i][0].transcript.toLowerCase().trim();
      if (ev.results[i].isFinal) {
        final += t + " ";
      } else {
        interim += t;
      }
    }
    
    // Build current hypothesis: all accumulated finals + latest interim preview
    // Interim is a replaceable preview, NOT additive — it gets replaced by better guesses
    accumulatedFinals += final;
    
    const combined = (accumulatedFinals + " " + interim).toLowerCase().trim();
    
    // Check for wake phrase in the combined text
    if (!wakePhraseDetected) {
      const hasWake = WAKE_PHRASES.some(phrase => combined.includes(phrase));
      if (hasWake) {
        wakePhraseDetected = true;
        voiceState = "listening-for-command";
        updateVoiceBtnUI();
        showVoiceHint("Wake phrase detected. Speak your command…");
        
        // Strip wake phrase from buffer and reset finals tracking
        let stripped = combined;
        WAKE_PHRASES.forEach(phrase => {
          stripped = stripped.replace(new RegExp("\\b" + phrase + "\\b", "gi"), "").trim();
        });
        commandBuffer = stripped;
        accumulatedFinals = ""; // Reset after stripping wake phrase
        
        // Start pause timer — if no speech follows, return to waiting
        clearTimeout(pauseTimer);
        pauseTimer = setTimeout(() => {
          if (wakePhraseDetected && !commandBuffer.trim()) {
            wakePhraseDetected = false;
            voiceState = "waiting";
            updateVoiceBtnUI();
            showVoiceHint('Listening for wake phrase…');
            accumulatedFinals = "";
          }
        }, COMMAND_PAUSE_MS);
      }
    } else {
      // We're in listening-for-command mode, accumulate ONLY final results
      // Interim is a replaceable preview, not additive — it gets replaced by better guesses
      commandBuffer = (accumulatedFinals + " " + interim).trim();
      
      // Reset pause timer on new speech
      clearTimeout(pauseTimer);
      pauseTimer = setTimeout(() => {
        submitVoiceCommand();
      }, COMMAND_PAUSE_MS);
    }
    
    // Show interim feedback
    if (interim && !wakePhraseDetected) {
      showVoiceHint('Hearing: "' + interim.trim() + '"');
    } else if (wakePhraseDetected && commandBuffer.trim()) {
      showVoiceHint("Command: " + commandBuffer.trim());
    }
  };
  
  recognizer.onerror = (ev) => {
    const reasons = {
      "not-allowed": "Microphone permission was denied.",
      "service-not-allowed": "Microphone access is blocked by the browser or system.",
      "no-speech": "",
      "audio-capture": "No microphone was found.",
      "network": "Speech recognition could not reach its service.",
      "aborted": ""
    };
    const msg = reasons[ev.error] !== undefined ? reasons[ev.error] : "Speech recognition failed (" + ev.error + ").";
    if (msg) {
      setState("error", "voice");
      addMsg("error", msg + " You can keep using AXIOM by typing — every feature works without a microphone.");
      setTimeout(() => { if (state === "error") setState("idle"); }, 4000);
      
      // Disable voice control on permission errors
      if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
        stopVoiceControl();
        addMsg("system", "Voice control has been disabled. Click the 🎙 button to try again after granting microphone access.");
      }
    }
  };
  
  recognizer.onend = () => {
    // If voice is still enabled and we're not paused, restart to keep listening
    if (voiceEnabled && voiceState !== "paused") {
      setTimeout(() => {
        try { recognizer.start(); } catch {}
      }, 100);
    } else if (voiceState === "paused") {
      // Will be restarted when speech finishes
    }
  };
  
  try {
    recognizer.start();
  } catch (e) {
    addMsg("error", "Could not start speech recognition: " + e.message);
    stopVoiceControl();
  }
}

function submitVoiceCommand() {
  clearTimeout(pauseTimer);
  
  const cmd = commandBuffer.trim();
  if (!cmd) {
    // No command detected, return to waiting
    wakePhraseDetected = false;
    voiceState = "waiting";
    updateVoiceBtnUI();
    showVoiceHint('Listening for wake phrase…');
    accumulatedFinals = ""; // Reset on empty submit
    return;
  }
  
  // Pause recognition while AXIOM speaks
  voiceState = "paused";
  updateVoiceBtnUI();
  
  if (recognizer) {
    try { recognizer.stop(); } catch {}
  }
  
  // Submit through the same path as typed input
  cmdInput.value = cmd;
  runCommand(cmd);
  
  // Reset buffers after submission
  commandBuffer = "";
  accumulatedFinals = "";
  
  // After speech finishes, rearm voice control
  const originalSpeak = speak;
  speak = function(text) {
    originalSpeak.call(this, text);
    
    // Monitor when speech ends
    if (ttsAvailable && currentUtterance) {
      const checkEnd = setInterval(() => {
        if (!currentUtterance && state !== "speaking") {
          clearInterval(checkEnd);
          
          // Rearm voice control
          if (voiceEnabled) {
            voiceState = "waiting";
            wakePhraseDetected = false;
            commandBuffer = "";
            updateVoiceBtnUI();
            showVoiceHint('Listening for wake phrase…');
            
            setTimeout(() => {
              try { recognizer.start(); } catch {}
            }, 200);
          }
        }
      }, 100);
    } else {
      // No TTS or muted, rearm immediately
      setTimeout(() => {
        if (voiceEnabled) {
          voiceState = "waiting";
          wakePhraseDetected = false;
          commandBuffer = "";
          updateVoiceBtnUI();
          showVoiceHint('Listening for wake phrase…');
          
          setTimeout(() => {
            try { recognizer.start(); } catch {}
          }, 200);
        }
      }, 500);
    }
  };
}

// Voice control toggle button
voiceBtn.addEventListener("click", () => {
  if (!SR) {
    addMsg("system", "This browser does not support speech recognition. Voice control is unavailable.");
    return;
  }
  
  if (voiceEnabled) {
    stopVoiceControl();
  } else {
    startVoiceControl();
  }
});

// Voice settings panel toggle
voiceSettingsBtn.addEventListener("click", () => {
  const isHidden = voiceSettingsPanel.classList.contains("hidden");
  if (isHidden) {
    voiceSettingsPanel.classList.remove("hidden");
    loadVoices(); // Refresh voices when opening
  } else {
    voiceSettingsPanel.classList.add("hidden");
  }
});

voiceSettingsClose.addEventListener("click", () => {
  voiceSettingsPanel.classList.add("hidden");
});

refreshVoicesBtn.addEventListener("click", () => {
  loadVoices();
});

// Initialize voice button UI on load
updateVoiceBtnUI();

// Auto-start voice control if it was previously enabled (but requires user gesture for mic permission)
// We'll show a hint instead of auto-starting to respect browser security requirements
if (voiceEnabled && SR) {
  setTimeout(() => {
    addMsg("system", "Voice control was enabled in your last session. Click the 🎙 button to activate it (browser requires a click for microphone access).");
    voiceBtn.classList.add("needs-click");
  }, 500);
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
show transcript        open the conversation transcript drawer
hide transcript        close the conversation transcript drawer
help                   show this list

Voice control: say "Axiom" or "Hey Axiom" to activate, then speak your command.`;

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
  
  // UI commands for transcript drawer (work offline, no Strata needed)
  { re: /^show(?: me)? (?:the )?conversation transcript$/i, run: () => { toggleDrawer(true); return { ok: true, text: "Transcript drawer opened." }; } },
  { re: /^hide(?: the)? conversation transcript$/i, run: () => { toggleDrawer(false); return { ok: true, text: "Transcript drawer closed." }; } },
  
  // Voice settings command
  { re: /^voice settings?$/i, run: () => { 
    voiceSettingsPanel.classList.remove("hidden");
    loadVoices();
    return { ok: true, text: "Voice settings panel opened." }; 
  } },
];

function runCommand(raw) {
  const text = raw.trim();
  if (!text) return;
  addMsg("user", text);
  
  // Update current utterance caption
  captionCurrent.textContent = text;
  captionCurrent.classList.remove("hidden");
  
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
      // No explicit command matched — try the LLM backend if available.
      handleLLMRequest(text);
      return;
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

/* ============================ LLM backend (Strata) ============================ */

let selectedModel = store.get("model", null);
let availableModels = [];
let conversationHistory = []; // [{role, content}, ...] — kept in memory for follow-ups
const MAX_HISTORY = 20; // limit context window

// Tool definitions for the model to call AXIOM actions
const AXIOM_TOOLS = [
  {
    type: "function",
    function: {
      name: "save_note",
      description: "Save a note that will persist across page reloads. Use when the user asks you to remember something.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "The note content to save" }
        },
        required: ["text"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "find_notes",
      description: "Search saved notes by keyword. Use when the user asks where something is or wants to recall a note.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keyword to search for in notes" }
        },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "set_timer",
      description: "Start a named timer. Use when the user asks to set a timer or reminder.",
      parameters: {
        type: "object",
        properties: {
          duration_seconds: { type: "integer", description: "Duration in seconds" },
          name: { type: "string", description: "Name for the timer" }
        },
        required: ["duration_seconds", "name"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_briefing",
      description: "Get a briefing with current time, active timers, and recent notes.",
      parameters: { type: "object", properties: {} }
    }
  },
  {
    type: "function",
    function: {
      name: "calculate",
      description: "Perform arithmetic calculation. Supports + - * / % ^ and parentheses.",
      parameters: {
        type: "object",
        properties: {
          expression: { type: "string", description: "The arithmetic expression to evaluate" }
        },
        required: ["expression"]
      }
    }
  }
];

const SYSTEM_PROMPT = `You are AXIOM, a local desktop assistant running in the user's browser. You have access to these capabilities through function calls:
- save_note: persist a note across reloads
- find_notes: search saved notes by keyword
- set_timer: start a named timer
- get_briefing: show current time, timers, and recent notes
- calculate: perform arithmetic

When the user asks you to do something that matches one of these capabilities, call the appropriate function. After receiving the result, confirm what you did in natural language.

If a request is missing required details (e.g., "set a timer" without specifying duration), ask a short clarifying question instead of guessing.

Keep responses concise and helpful. You are running locally on the user's machine — no network calls beyond this conversation.`;

async function fetchModels() {
  try {
    const resp = await fetch("/api/models");
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    const data = await resp.json();
    availableModels = (data.data || []).map(m => m.id);
    return availableModels;
  } catch (e) {
    console.error("Failed to fetch models:", e);
    return [];
  }
}

function showModelPanel() {
  modelList.innerHTML = "";
  if (!availableModels.length) {
    modelList.innerHTML = '<p style="color: var(--ink-dim); font-size: .8rem;">No models available. Check Strata connection.</p>';
  } else {
    availableModels.forEach(id => {
      const btn = document.createElement("button");
      btn.className = "model-item" + (id === selectedModel ? " selected" : "");
      btn.textContent = id;
      btn.addEventListener("click", () => selectModel(id));
      modelList.appendChild(btn);
    });
  }
  modelPanel.classList.remove("hidden");
}

function selectModel(id) {
  selectedModel = id;
  store.set("model", id);
  modelBtn.textContent = "🤖 " + id.split("-")[0]; // short label
  showModelPanel(); // refresh selection highlight
  addMsg("system", "Model set to: " + id);
}

modelBtn.addEventListener("click", async () => {
  if (!availableModels.length) {
    await fetchModels();
  }
  showModelPanel();
});

modelClose.addEventListener("click", () => {
  modelPanel.classList.add("hidden");
});

async function handleLLMRequest(userText) {
  if (!selectedModel) {
    addMsg("error", "No LLM model selected. Click the 🤖 button to choose one, or use explicit commands like 'help', 'timer 5 tea', etc.");
    setState("error", "no-model");
    setTimeout(() => { if (state === "error") setState("idle"); }, 4000);
    return;
  }

  // Build conversation history with system prompt
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    ...conversationHistory.slice(-MAX_HISTORY),
    { role: "user", content: userText }
  ];

  try {
    setState("processing");
    const resp = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: selectedModel,
        messages: messages,
        tools: AXIOM_TOOLS,
        tool_choice: "auto",
        max_tokens: 2048
      })
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({ error: "HTTP " + resp.status }));
      throw new Error(err.error || "Strata request failed");
    }

    const data = await resp.json();
    const choice = data.choices && data.choices[0];
    if (!choice) throw new Error("No response from model");

    const msg = choice.message;
    let finalText = "";

    // Handle tool calls if present
    if (msg.tool_calls && msg.tool_calls.length > 0) {
      // Add assistant message with tool calls to history
      conversationHistory.push({ role: "assistant", content: null, tool_calls: msg.tool_calls });

      // Execute each tool call and collect results
      const toolResults = [];
      for (const tc of msg.tool_calls) {
        const result = executeToolCall(tc.function.name, JSON.parse(tc.function.arguments));
        toolResults.push({
          tool_call_id: tc.id,
          role: "tool",
          name: tc.function.name,
          content: JSON.stringify(result)
        });
      }

      // Send tool results back to the model for a final response
      const followUpMessages = [
        ...messages,
        { role: "assistant", content: null, tool_calls: msg.tool_calls },
        ...toolResults
      ];

      const resp2 = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: selectedModel,
          messages: followUpMessages,
          max_tokens: 2048
        })
      });

      if (!resp2.ok) throw new Error("Follow-up request failed");
      const data2 = await resp2.json();
      finalText = data2.choices?.[0]?.message?.content || "Done.";
    } else {
      // Plain text response
      finalText = msg.content || "I'm not sure how to respond to that.";
    }

    // Update conversation history
    conversationHistory.push({ role: "user", content: userText });
    conversationHistory.push({ role: "assistant", content: finalText });
    if (conversationHistory.length > MAX_HISTORY * 2) {
      conversationHistory = conversationHistory.slice(-MAX_HISTORY * 2);
    }

    logActivity(userText, "ok");
    addMsg("axiom", finalText);
    speak(finalText.replace(/[─·✓✗]/g, ""));
    setState("idle");

  } catch (e) {
    console.error("LLM request failed:", e);
    logActivity(userText, "error");
    addMsg("error", "Could not reach the LLM backend: " + e.message + ". Explicit commands still work — try 'help'.");
    setState("error", "llm");
    setTimeout(() => { if (state === "error") setState("idle"); }, 6000);
  }
}

function executeToolCall(name, args) {
  switch (name) {
    case "save_note":
      return cmdNote(args.text || "");
    case "find_notes":
      return cmdFind(args.query || "");
    case "set_timer": {
      const secs = parseInt(args.duration_seconds, 10);
      if (!secs || secs <= 0) return { ok: false, text: "Invalid duration" };
      // Convert seconds to the format cmdTimer expects (e.g., "30s")
      const durStr = secs + "s";
      const nameArg = args.name ? durStr + " " + args.name : durStr;
      return cmdTimer(nameArg);
    }
    case "get_briefing":
      return cmdBriefing();
    case "calculate":
      return cmdCalc(args.expression || "");
    default:
      return { ok: false, text: "Unknown tool: " + name };
  }
}

/* ============================ voice settings (TTS) ============================ */

const SAMPLE_TEXT = "AXIOM online. Your briefing is ready. You have one active timer and two saved notes.";

let availableVoices = [];
let voicesLoaded = false;
let currentAudio = null; // For Kokoro audio playback
let kokoroRequestController = null; // For cancelling in-flight requests

// Engine selection handlers
engineBrowserBtn.addEventListener("click", () => selectEngine("browser"));
engineKokoroBtn.addEventListener("click", () => selectEngine("kokoro"));

function selectEngine(engine) {
  selectedEngine = engine;
  store.set("selectedEngine", engine);
  
  // Update UI
  engineBrowserBtn.classList.toggle("active", engine === "browser");
  engineKokoroBtn.classList.toggle("active", engine === "kokoro");
  
  if (engine === "kokoro") {
    checkKokoroStatus();
  } else {
    kokoroStatusEl.classList.add("hidden");
  }
  
  loadVoices(); // Refresh voice list for selected engine
}

async function checkKokoroStatus() {
  kokoroStatusEl.classList.remove("hidden");
  const indicator = kokoroStatusEl.querySelector(".status-indicator");
  const textEl = kokoroStatusEl.querySelector(".status-text");
  
  indicator.className = "status-indicator";
  textEl.textContent = "Checking Kokoro worker...";
  
  try {
    const resp = await fetch("/api/tts/health", { method: "GET" });
    if (resp.ok) {
      const data = await resp.json();
      if (data.status === "ok" && data.model_loaded) {
        kokoroAvailable = true;
        indicator.classList.add("ok");
        textEl.textContent = "Kokoro worker ready";
      } else {
        kokoroAvailable = false;
        indicator.classList.add("error");
        textEl.textContent = "Kokoro model not loaded";
      }
    } else {
      kokoroAvailable = false;
      indicator.classList.add("error");
      textEl.textContent = "Kokoro worker unavailable (HTTP " + resp.status + ")";
    }
  } catch (e) {
    kokoroAvailable = false;
    indicator.classList.add("error");
    textEl.textContent = "Cannot reach Kokoro worker";
  }
}

function loadVoices() {
  if (selectedEngine === "kokoro") {
    loadKokoroVoices();
    return;
  }
  
  // Browser voices
  if (!ttsAvailable) {
    voiceListEl.innerHTML = '<p style="color: var(--ink-dim);">Speech synthesis is not available in this browser.</p>';
    return;
  }
  
  const voices = speechSynthesis.getVoices();
  availableVoices = voices;
  voicesLoaded = true;
  
  if (voices.length === 0) {
    voiceListEl.innerHTML = '<p style="color: var(--ink-dim);">No voices available. Try refreshing or check your browser settings.</p>';
    return;
  }
  
  voiceListEl.innerHTML = "";
  
  voices.forEach((voice, index) => {
    const item = document.createElement("div");
    item.className = "voice-item" + (voice.voiceURI === selectedVoiceURI ? " selected" : "");
    
    const info = document.createElement("div");
    info.className = "voice-info";
    
    const nameSpan = document.createElement("span");
    nameSpan.className = "voice-name";
    nameSpan.textContent = voice.name;
    
    const langSpan = document.createElement("span");
    langSpan.className = "voice-lang";
    langSpan.textContent = voice.lang;
    
    const localBadge = document.createElement("span");
    localBadge.className = "voice-local" + (voice.localService ? "" : " remote");
    localBadge.textContent = voice.localService ? "local" : "remote";
    
    info.append(nameSpan, langSpan, localBadge);
    
    const previewBtn = document.createElement("button");
    previewBtn.className = "preview-btn";
    previewBtn.textContent = "▶ Preview";
    previewBtn.addEventListener("click", () => previewVoice(voice));
    
    const selectBtn = document.createElement("button");
    selectBtn.className = "select-btn";
    selectBtn.textContent = voice.voiceURI === selectedVoiceURI ? "✓ Selected" : "Select";
    selectBtn.disabled = voice.voiceURI === selectedVoiceURI;
    selectBtn.addEventListener("click", () => selectVoice(voice));
    
    item.append(info, previewBtn, selectBtn);
    voiceListEl.appendChild(item);
  });
}

// Placeholder for Kokoro voices (would be fetched from worker in real implementation)
function loadKokoroVoices() {
  voiceListEl.innerHTML = "";
  
  const kokoroVoices = [
    { id: "af_heart", name: "Heart (American Female)", lang: "en-US" },
    { id: "bf_emma", name: "Emma (British Female)", lang: "en-GB" },
    { id: "am_adam", name: "Adam (American Male)", lang: "en-US" },
  ];
  
  kokoroVoices.forEach(voice => {
    const item = document.createElement("div");
    item.className = "voice-item";
    
    const info = document.createElement("div");
    info.className = "voice-info";
    
    const nameSpan = document.createElement("span");
    nameSpan.className = "voice-name";
    nameSpan.textContent = voice.name;
    
    const langSpan = document.createElement("span");
    langSpan.className = "voice-lang";
    langSpan.textContent = voice.lang;
    
    info.append(nameSpan, langSpan);
    
    const previewBtn = document.createElement("button");
    previewBtn.className = "preview-btn";
    previewBtn.textContent = "▶ Preview";
    previewBtn.addEventListener("click", () => previewKokoroVoice(voice.id));
    
    item.append(info, previewBtn);
    voiceListEl.appendChild(item);
  });
}

async function previewKokoroVoice(voiceId) {
  if (muted || !kokoroAvailable) return;
  
  // Pause recognition during preview
  const wasVoiceEnabled = voiceEnabled;
  if (wasVoiceEnabled && recognizer) {
    try { recognizer.stop(); } catch {}
  }
  
  // Cancel any existing playback
  stopKokoroPlayback();
  
  try {
    kokoroRequestController = new AbortController();
    
    const resp = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: SAMPLE_TEXT, voice: voiceId }),
      signal: kokoroRequestController.signal
    });
    
    if (!resp.ok) throw new Error("Kokoro synthesis failed");
    
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    
    currentAudio = new Audio(url);
    currentAudio.play();
    
    currentAudio.onended = () => {
      URL.revokeObjectURL(url);
      currentAudio = null;
      
      // Resume recognition if it was enabled
      if (wasVoiceEnabled && voiceEnabled) {
        setTimeout(() => {
          try { recognizer.start(); } catch {}
        }, 200);
      }
    };
    
  } catch (e) {
    if (e.name !== "AbortError") {
      addMsg("error", "Kokoro preview failed: " + e.message);
      
      // Resume recognition even on error
      if (wasVoiceEnabled && voiceEnabled) {
        setTimeout(() => {
          try { recognizer.start(); } catch {}
        }, 200);
      }
    }
  }
}

function stopKokoroPlayback() {
  if (kokoroRequestController) {
    kokoroRequestController.abort();
    kokoroRequestController = null;
  }
  
  if (currentAudio) {
    currentAudio.pause();
    currentAudio.currentTime = 0;
    currentAudio = null;
  }
}

function previewVoice(voice) {
  if (!ttsAvailable || muted) return;
  
  // Pause recognition during preview (same as normal replies)
  const wasVoiceEnabled = voiceEnabled;
  if (wasVoiceEnabled && recognizer) {
    try { recognizer.stop(); } catch {}
  }
  
  speechSynthesis.cancel(); // Stop any ongoing speech
  
  const utterance = new SpeechSynthesisUtterance(SAMPLE_TEXT);
  utterance.voice = voice;
  utterance.rate = 1.0;
  utterance.pitch = 1.0;
  
  utterance.onend = () => {
    // Resume recognition if it was enabled
    if (wasVoiceEnabled && voiceEnabled) {
      setTimeout(() => {
        try { recognizer.start(); } catch {}
      }, 200);
    }
  };
  
  speechSynthesis.speak(utterance);
}

function selectVoice(voice) {
  selectedVoiceURI = voice.voiceURI;
  store.set("selectedVoiceURI", voice.voiceURI);
  
  // Update UI to show selection
  loadVoices(); // Refresh list to update selected state
  
  addMsg("system", "Voice set to: " + voice.name + " (" + voice.lang + ")");
}

// Listen for voiceschanged event to refresh list dynamically
if (ttsAvailable) {
  speechSynthesis.addEventListener("voiceschanged", () => {
    if (!voiceSettingsPanel.classList.contains("hidden")) {
      loadVoices();
    }
  });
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

// Transcript drawer controls
transcriptBtn.addEventListener("click", () => toggleDrawer());
drawerClose.addEventListener("click", () => toggleDrawer(false));

// Escape key closes drawer when focused, or stops speech
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (drawerOpen && drawer.contains(document.activeElement)) {
      toggleDrawer(false);
    } else if (state === "speaking" || currentUtterance) {
      stopSpeaking();
      setState("idle");
    }
  }
});

/* ============================ boot ============================ */

updateMuteUI();
renderTimers();
setState("off"); // Start in voice-off state

if (!ttsAvailable) {
  addMsg("system", "This browser has no speech synthesis. AXIOM will reply in the log only — all features still work.");
} else {
  // Load voices on boot (they may not be available immediately)
  setTimeout(() => {
    loadVoices();
  }, 500);
}

// Initialize model selection on boot
(async () => {
  const models = await fetchModels();
  if (models.length > 0) {
    if (!selectedModel || !models.includes(selectedModel)) {
      selectedModel = models[0]; // default to first available
      store.set("model", selectedModel);
    }
    modelBtn.textContent = "🤖 " + selectedModel.split("-")[0];
  } else {
    modelBtn.textContent = "🤖 no-model";
  }
})();

// Initialize engine selection UI on boot
engineBrowserBtn.classList.toggle("active", selectedEngine === "browser");
engineKokoroBtn.classList.toggle("active", selectedEngine === "kokoro");

if (selectedEngine === "kokoro") {
  checkKokoroStatus();
}

addMsg("axiom",
`AXIOM online. I run locally in your browser — nothing leaves this machine except optional LLM requests to Strata.

Start here: type help for the full command list, or tap one of the buttons below.
Quick starts:  help   ·   timer 5 tea   ·   note buy milk   ·   briefing`);

cmdInput.focus();
