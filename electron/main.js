const { app, BrowserWindow, Tray, Menu, ipcMain } = require('electron');
const path = require('path');
const { spawn } = require('node:child_process');
const startRecognition = require('./services/recognition');

// Service layer imports
const SettingsStore = require('./services/settings-store');
const CommandDispatcher = require('./services/command-dispatcher');
const InferenceClient = require('./services/inference-client');
const MemoryStore = require('./services/memory-store');

let mainWindow = null;
let tray = null;
let trayMenu = null;
let settingsStore = null;
let commandDispatcher = null;
let inferenceClient = null;
let memoryStore = null;
let timerInterval = null;
let stopRecognition = null;
let speechProcess = null;

function stopSpeech() {
  if (speechProcess) speechProcess.kill();
  speechProcess = null;
}

ipcMain.handle('speak-text', (event, text, voice = 'windows') => {
  if (event.sender !== mainWindow?.webContents || process.platform !== 'win32') return false;
  if (typeof text !== 'string' || !text.trim() || text.length > 32000) return false;
  if (!['windows', 'af_heart', 'af_bella', 'am_michael', 'bf_emma', 'bm_george'].includes(voice)) return false;
  stopSpeech();
  const useKokoro = voice !== 'windows';
  const executable = useKokoro
    ? (process.env.AXIOM_WHISPER_PYTHON || 'python.exe')
    : path.join(process.env.SystemRoot || 'C:\\Windows',
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = path.join(__dirname, useKokoro ? 'kokoro-speak.py' : 'speak.ps1')
    .replace(/app\.asar([/\\])/, 'app.asar.unpacked$1');
  const args = useKokoro ? ['-u', script, voice] : ['-NoProfile', '-NonInteractive', '-File', script];
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'inherit'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    });
    speechProcess = child;
    child.stdin.on('error', () => {});
    child.on('error', () => resolve(false));
    child.on('close', (code) => {
      if (speechProcess === child) speechProcess = null;
      resolve(code === 0);
    });
    child.stdin.end(text, 'utf8');
  });
});

ipcMain.handle('stop-speech', (event) => {
  if (event.sender === mainWindow?.webContents) stopSpeech();
});

ipcMain.handle('show-console', (event) => {
  if (event.sender === mainWindow?.webContents) {
    mainWindow.show();
    mainWindow.focus();
  }
});

function disableRecognition() {
  const handle = stopRecognition;
  stopRecognition = null;
  if (handle) handle.stop();
}

// True when the recognition worker was started by hold-to-dictate rather
// than by the user enabling wake-word listening. The tray/wake state is not
// changed by it, and the worker is stopped again when the hold finishes.
let holdOwnsWorker = false;
// True while the user has wake-word listening enabled. If the worker dies
// (e.g. a crashed transcription in an older build), listening is restored
// automatically instead of silently switching off.
let listeningUserEnabled = false;
let workerRestarts = 0;

function startListeningWorker() {
  listeningUserEnabled = true;
  holdOwnsWorker = false; // the user took ownership by enabling listening
  const handle = startRecognition(sendVoiceEvent, () => {
    if (stopRecognition === handle) stopRecognition = null;
    if (!listeningUserEnabled || holdOwnsWorker || stopRecognition !== null) return;
    // The user's listening worker died: bring it back, bounded to avoid a
    // crash loop, so wake-word listening survives worker failures.
    if (workerRestarts < 3) {
      workerRestarts += 1;
      sendVoiceEvent({ kind: 'restart', text: 'Recognition worker stopped unexpectedly. Restoring listening…' });
      setTimeout(() => {
        if (listeningUserEnabled && !holdOwnsWorker && !stopRecognition) startListeningWorker();
      }, 1000);
    } else {
      listeningUserEnabled = false;
      sendVoiceEvent({
        kind: 'listening-lost',
        text: 'Listening stopped after repeated recognition worker failures. Enable listening again to retry.'
      });
    }
  });
  stopRecognition = handle;
  return handle;
}

function ensureRecognitionWorker() {
  if (stopRecognition) return true;
  holdOwnsWorker = true;
  const handle = startRecognition(sendVoiceEvent, () => {
    if (stopRecognition === handle) {
      stopRecognition = null;
      holdOwnsWorker = false;
    }
  });
  stopRecognition = handle;
  return true;
}

function syncTrayListening(enabled) {
  const item = trayMenu?.getMenuItemById('listen');
  if (item) item.checked = enabled;
}

// Timestamped log of recognition-worker events (used by the dictation
// verification hook; negligible overhead in normal use).
const voiceEventLog = [];

function sendVoiceEvent(event) {
  voiceEventLog.push({ at: Date.now(), kind: event.kind, text: event.text || '' });
  // A worker started only for hold-to-dictate must not flip the tray's
  // listening state as if the user had enabled wake-word detection.
  if (event.kind === 'ready') {
    workerRestarts = 0;
    if (!holdOwnsWorker) syncTrayListening(true);
  }
  if (event.kind === 'error') syncTrayListening(false);
  if (event.kind === 'listening-lost') syncTrayListening(false);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('speech-recognition', event);
  }
}

ipcMain.handle('set-speech-recognition', (event, enabled) => {
  if (event.sender !== mainWindow?.webContents) return false;
  if (!enabled) {
    listeningUserEnabled = false;
    disableRecognition();
    holdOwnsWorker = false;
    syncTrayListening(false);
    return true;
  }
  if (process.platform !== 'win32') {
    sendVoiceEvent({ kind: 'error', text: 'Desktop microphone input currently requires Windows.' });
    return false;
  }
  if (!stopRecognition) startListeningWorker();
  else listeningUserEnabled = true;
  return true;
});

// ---------------------------------------------------------------------------
// Hold-to-dictate (push-to-talk). The renderer decides WHEN to call these
// (window focused, focus outside text fields/controls); the worker captures
// the whole hold as one recording, bypassing the wake-word path's silence
// endpoint and short-utterance limit.
// ---------------------------------------------------------------------------

ipcMain.handle('dictate-start', async (event) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: 'Unauthorized.' };
  if (process.platform !== 'win32') {
    return { success: false, error: 'Desktop microphone input currently requires Windows.' };
  }
  ensureRecognitionWorker();
  const handle = stopRecognition;
  // The worker only captures audio once its microphone stream is live.
  // Waiting for 'ready' here means "Recording" always reflects real capture
  // (a hold started during worker startup would otherwise record nothing).
  if (!handle.isReady()) {
    const ready = await handle.whenReady(120000);
    if (!ready || stopRecognition !== handle) {
      return {
        success: false,
        error: 'The recognition worker did not start capturing (microphone not ready).'
      };
    }
  }
  const ok = stopRecognition.command({ cmd: 'hold-start' });
  return ok
    ? { success: true }
    : { success: false, error: 'The recognition worker is not accepting commands.' };
});

ipcMain.handle('dictate-end', (event) => {
  if (event.sender !== mainWindow?.webContents) return { ok: false, error: 'Unauthorized.' };
  if (!stopRecognition) {
    return { ok: false, error: 'The recognition worker stopped before the recording could be finalized.' };
  }
  const ok = stopRecognition.command({ cmd: 'hold-end' });
  return ok
    ? { ok: true }
    : { ok: false, error: 'The recognition worker is not accepting commands.' };
});

ipcMain.handle('dictate-cancel', (event) => {
  if (event.sender !== mainWindow?.webContents) return { ok: false, error: 'Unauthorized.' };
  if (!stopRecognition) return { ok: true }; // nothing left to cancel
  const ok = stopRecognition.command({ cmd: 'hold-cancel' });
  return ok ? { ok: true } : { ok: false, error: 'The recognition worker is not accepting commands.' };
});

// Renderer signal that the hold interaction is fully over (result delivered
// or cancelled). If the worker exists only for this hold, stop it so the
// microphone is not left open and wake-word listening returns to its prior state.
ipcMain.on('dictate-finished', (event) => {
  if (event.sender !== mainWindow?.webContents) return;
  if (holdOwnsWorker) {
    disableRecognition();
    holdOwnsWorker = false;
    syncTrayListening(false);
  }
});

function initServices() {
  settingsStore = new SettingsStore();
  inferenceClient = new InferenceClient(settingsStore);

  // Persistent memory: SQLite + FTS5 in the app data directory.
  // Pinned facts are loaded at startup and injected into model requests.
  memoryStore = new MemoryStore({
    dbPath: path.join(app.getPath('userData'), 'memory.db')
  });
  try {
    memoryStore.init();
    console.log(`Memory store ready (${memoryStore.count()} entries) at ${memoryStore.dbPath}`);
  } catch (e) {
    console.error('Memory store failed to initialize:', e.message);
    memoryStore = null; // app keeps working without memory features
  }

  commandDispatcher = new CommandDispatcher(settingsStore, inferenceClient, memoryStore);
  
  // Auto-discover models on startup (non-blocking)
  inferenceClient.discoverModels().then(models => {
    if (models.length > 0 && !inferenceClient.getModel()) {
      inferenceClient.setModel(models[0]);
      console.log('Auto-selected model:', models[0]);
    }
  }).catch(() => {});
}

function startTimerLoop() {
  // Check timers every second, fire alerts when expired
  timerInterval = setInterval(() => {
    const now = Date.now();
    const timers = settingsStore.getTimers();
    const expired = timers.filter(t => t.endAt <= now && !t.fired);
    
    for (const timer of expired) {
      timer.fired = true;
      settingsStore.saveJSON(settingsStore.timersFile, timers);
      
      // Notify renderer about timer completion
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('timer-complete', {
          id: timer.id,
          name: timer.name
        });
      }
    }
  }, 1000);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // Load the built React app or dev server
  if (process.env.NODE_ENV === 'development') {
    mainWindow.loadURL('http://localhost:3000');
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // Dev verification hook: with AXIOM_VERIFY_MEMORY=1 the app opens the
  // Memory drawer automatically, captures its DOM state and a screenshot,
  // and writes them to verify-memory-result.json / verify-memory-drawer.png
  // in the project directory. Used for acceptance checks of the drawer UI.
  if (process.env.AXIOM_VERIFY_MEMORY === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const fs = require('fs');
      const resultPath = path.join(__dirname, '..', 'verify-memory-result.json');
      const pngPath = path.join(__dirname, '..', 'verify-memory-drawer.png');
      try {
        await new Promise(r => setTimeout(r, 3000)); // let React mount
        await mainWindow.webContents.executeJavaScript(`(() => {
          const btn = [...document.querySelectorAll('button')].find(b => /memory/i.test(b.textContent || ''));
          if (btn) btn.click();
          return !!btn;
        })()`);
        await new Promise(r => setTimeout(r, 2000)); // drawer slide-in + list fetch
        const state = await mainWindow.webContents.executeJavaScript(`(() => {
          const drawer = document.querySelector('.memory-drawer');
          const rect = drawer ? drawer.getBoundingClientRect() : null;
          const entries = [...document.querySelectorAll('.memory-entry')].map(e => (e.textContent || '').replace(/\\s+/g, ' ').trim());
          return {
            drawerPresent: !!drawer,
            drawerOnScreen: !!rect && rect.left < window.innerWidth && rect.right > 0,
            entryCount: entries.length,
            pinnedCount: document.querySelectorAll('.memory-entry--pinned').length,
            entries: entries.slice(0, 12)
          };
        })()`);
        const img = await mainWindow.webContents.capturePage();
        fs.writeFileSync(pngPath, img.toPNG());
        fs.writeFileSync(resultPath, JSON.stringify({ at: new Date().toISOString(), ...state }, null, 2));
        console.log('VERIFY_MEMORY:', JSON.stringify(state));
      } catch (e) {
        try { fs.writeFileSync(resultPath, JSON.stringify({ error: String(e) }, null, 2)); } catch (_) {}
        console.error('VERIFY_MEMORY error:', e);
      }
    });
  }

  // Dev verification hook: with AXIOM_VERIFY_DICTATION=1 the app exercises
  // hold-to-dictate end-to-end with REAL microphone audio (TTS played through
  // the default output device, picked up by the default microphone):
  //   A. hold Space, speak two halves separated by a 3 s pause, release
  //      -> exactly one dispatch containing the full text, nothing before release
  //   B. Escape mid-hold -> cancelled, nothing dispatched
  //   C. window focus loss mid-hold -> cancelled, nothing dispatched
  //   D. Space while the command input is focused -> no dictation
  //   E. "Hey Axiom ..." wake-word command still works afterwards
  // Results: verify-dictation-result.json / verify-dictation.png
  if (process.env.AXIOM_VERIFY_DICTATION === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const fs = require('fs');
      const { spawn } = require('child_process');
      const resultPath = path.join(__dirname, '..', 'verify-dictation-result.json');
      const pngPath = path.join(__dirname, '..', 'verify-dictation.png');
      const wc = mainWindow.webContents;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const dispatches = dispatchLog; // captured inside the dispatch-command handler
      const banner = () => wc.executeJavaScript(
        `(() => { const b = document.querySelector('.dictation-banner'); return b ? (b.textContent || '').trim() : null; })()`
      );
      const key = (type, keyCode) => wc.sendInputEvent({ type, keyCode });
      const speakTts = (ssmlBody) => new Promise((resolve, reject) => {
        const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ` +
          `$s.SpeakSsml('<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">${ssmlBody}</speak>')`;
        const child = spawn('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true });
        child.on('exit', resolve);
        child.on('error', reject);
      });
      const waitFor = async (fn, timeoutMs, what) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await fn()) return true;
          await sleep(300);
        }
        throw new Error(`timeout waiting for ${what}`);
      };
      const out = { at: new Date().toISOString(), scenarios: {} };
      try {
        await sleep(2500); // let React mount
        await wc.executeJavaScript(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);

        // Warm the recognition worker and wait until the mic stream is live.
        voiceEventLog.length = 0;
        ensureRecognitionWorker();
        await waitFor(() => voiceEventLog.some((e) => e.kind === 'ready'), 240000, 'worker ready');
        await sleep(300);

        // --- Scenario A: hold with a 3 s pause, one message after release
        const ttsA = speakTts(
          'This is the first half of a long dictated prompt.<break time="3s"/>and this is the second half after a long pause.'
        );
        await sleep(600); // TTS warm-up (PowerShell + voice init)
        key('keyDown', 'space');
        await sleep(400);
        out.scenarios.A = { bannerWhileHeld: await banner() };
        await ttsA; // audio fully played
        const releaseAt = Date.now();
        key('keyUp', 'space');
        await sleep(300);
        out.scenarios.A.bannerAfterRelease = await banner();
        await waitFor(() => dispatches.length >= 1, 180000, 'dictation dispatch');
        out.scenarios.A.dispatchedInput = dispatches[0].input;
        out.scenarios.A.dispatchedAfterRelease = dispatches[0].at >= releaseAt - 500;
        await sleep(1500);
        out.scenarios.A.dispatchCount = dispatches.length; // must stay 1

        // --- Scenario B: Escape cancels
        key('keyDown', 'space');
        await sleep(1200);
        out.scenarios.B = { bannerWhileHeld: await banner() };
        key('keyDown', 'escape');
        await sleep(400);
        out.scenarios.B.bannerAfterEscape = await banner();
        key('keyUp', 'space');
        await sleep(2500);
        out.scenarios.B.dispatchCount = dispatches.length; // still 1

        // --- Scenario C: focus loss cancels
        mainWindow.focus();
        await sleep(500);
        key('keyDown', 'space');
        await sleep(800);
        mainWindow.blur();
        await sleep(700);
        out.scenarios.C = { bannerAfterBlur: await banner() };
        key('keyUp', 'space');
        await sleep(2500);
        out.scenarios.C.dispatchCount = dispatches.length; // still 1

        // --- Scenario D: Space in the command input is a normal space
        const focused = await wc.executeJavaScript(`(() => {
          const i = document.querySelector('.command-input');
          if (!i) return 'no-input';
          i.focus();
          return document.activeElement === i ? 'input' : 'not-focused';
        })()`);
        key('keyDown', 'space');
        await sleep(600);
        key('keyUp', 'space');
        await sleep(400);
        out.scenarios.D = { focus: focused, banner: await banner() }; // banner must be null
        await wc.executeJavaScript(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);
        await sleep(1500);
        out.scenarios.D.dispatchCount = dispatches.length; // still 1

        // --- Scenario E: wake-word flow still works after dictation
        // (stop any reply speech from scenario A first: results are ignored
        // while AXIOM is speaking)
        await wc.executeJavaScript(`(() => {
          const btn = [...document.querySelectorAll('button')].find(b => /stop speaking/i.test(b.textContent || ''));
          if (btn) btn.click();
          return !!btn;
        })()`);
        await sleep(500);
        voiceEventLog.length = 0;
        await wc.executeJavaScript(`(() => {
          const btn = [...document.querySelectorAll('button')].find(b => /enable listening/i.test(b.textContent || ''));
          if (btn) btn.click();
          return !!btn;
        })()`);
        await waitFor(() => voiceEventLog.some((e) => e.kind === 'ready'), 240000, 'wake worker ready');
        await sleep(500);
        // The TTS voice may pause mid-phrase, letting the worker's VAD split
        // the wake phrase into two utterances with a gap longer than the
        // 5 s wake window. Retry a few times; one clean utterance suffices.
        // Whisper may render "two plus two" as "2 plus 2".
        const wakeRe = /what is (?:two plus two|2 plus 2)/i;
        let wakeDispatch = null;
        let attempts = 0;
        for (attempts = 1; attempts <= 3 && !wakeDispatch; attempts++) {
          await speakTts('Hey Axiom what is two plus two');
          try {
            await waitFor(
              () => dispatchLog.some((d) => wakeRe.test(d.input)),
              20000,
              `wake-word dispatch (attempt ${attempts})`
            );
            wakeDispatch = dispatchLog.find((d) => wakeRe.test(d.input));
          } catch (_) {
            await sleep(1000);
          }
        }
        out.scenarios.E = {
          dispatchedInput: wakeDispatch ? wakeDispatch.input : null,
          attempts: wakeDispatch ? attempts : 4,
          dispatchCount: dispatchLog.length,
          voiceEvents: voiceEventLog.slice(-10)
        };

        const img = await wc.capturePage();
        fs.writeFileSync(pngPath, img.toPNG());
        out.pass =
          out.scenarios.A.dispatchCount === 1 && out.scenarios.A.dispatchedAfterRelease &&
          /first half/i.test(out.scenarios.A.dispatchedInput || '') &&
          /second half/i.test(out.scenarios.A.dispatchedInput || '') &&
          out.scenarios.B.dispatchCount === 1 && out.scenarios.B.bannerAfterEscape === null &&
          out.scenarios.C.dispatchCount === 1 && out.scenarios.C.bannerAfterBlur === null &&
          out.scenarios.D.banner === null && out.scenarios.D.dispatchCount === 1 &&
          /what is (?:two plus two|2 plus 2)/i.test(out.scenarios.E.dispatchedInput || '');
        out.voiceEvents = voiceEventLog.slice(-20);
        fs.writeFileSync(resultPath, JSON.stringify(out, null, 2));
        console.log('VERIFY_DICTATION:', JSON.stringify(out, null, 2));
      } catch (e) {
        out.error = String(e && e.stack || e);
        out.voiceEvents = voiceEventLog.slice(-20);
        try { fs.writeFileSync(resultPath, JSON.stringify(out, null, 2)); } catch (_) {}
        console.error('VERIFY_DICTATION error:', e);
      } finally {
        app.isQuitting = true;
        app.quit();
      }
    });
  }

  // Repro/verification hook for the "release submits nothing and listening
  // turns off" bug: AXIOM_VERIFY_HOLD=1 enables wake listening FIRST (through
  // the real UI control, like the user does), then holds Space with speech and
  // a pause, releases, and records every worker event, dispatch, banner and
  // listening-state change. Then verifies wake "briefing" and Escape cancel.
  // Results: verify-hold-result.json
  if (process.env.AXIOM_VERIFY_HOLD === '1') {
    mainWindow.webContents.once('did-finish-load', async () => {
      const fs = require('fs');
      const { spawn } = require('child_process');
      const resultPath = path.join(__dirname, '..', 'verify-hold-result.json');
      const wc = mainWindow.webContents;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const key = (type, keyCode) => wc.sendInputEvent({ type, keyCode });
      const speakTts = (ssmlBody) => new Promise((resolve, reject) => {
        const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ` +
          `$s.SpeakSsml('<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">${ssmlBody}</speak>')`;
        const child = spawn('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true });
        child.on('exit', resolve);
        child.on('error', reject);
      });
      const waitFor = async (fn, timeoutMs, what) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await fn()) return true;
          await sleep(250);
        }
        throw new Error(`timeout waiting for ${what}`);
      };
      const uiState = () => wc.executeJavaScript(`(() => {
        const btn = document.querySelector('.dictation-banner');
        const err = document.querySelector('.error-banner');
        const listening = [...document.querySelectorAll('button')].some(b => /disable listening/i.test(b.textContent || ''));
        return {
          banner: btn ? (btn.textContent || '').trim() : null,
          error: err ? (err.textContent || '').trim() : null,
          listening
        };
      })()`);
      const clickButton = (re) => wc.executeJavaScript(`(() => {
        const btn = [...document.querySelectorAll('button')].find(b => new RegExp(${JSON.stringify(re.source)}, 'i').test(b.textContent || ''));
        if (btn) { btn.click(); return true; }
        return false;
      })()`);
      const out = { at: new Date().toISOString(), steps: {} };
      try {
        await sleep(2500);
        await wc.executeJavaScript(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);

        // --- Enable wake listening through the real UI control (user flow)
        out.steps.enableClick = await clickButton(/enable listening/);
        voiceEventLog.length = 0;
        await waitFor(() => voiceEventLog.some((e) => e.kind === 'ready'), 240000, 'wake worker ready');
        await sleep(500);
        out.steps.beforeHold = await uiState();

        // --- Hold Space, speak with a deliberate pause, release
        const tts = speakTts(
          'This is the first half of a dictated message with wake listening on.<break time="3s"/>and this is the second half after a pause.'
        );
        await sleep(600);
        const releaseAt = Date.now();
        key('keyDown', 'space');
        await sleep(400);
        out.steps.duringHold = await uiState();
        await tts;
        out.steps.justBeforeRelease = await uiState();
        key('keyUp', 'space');
        // Give the hold up to 90 s to produce a dispatch or an error.
        const t0 = Date.now();
        while (Date.now() - t0 < 90000) {
          const s = await uiState();
          if (dispatchLog.length > 0 || (s.error && !/listening/i.test(s.error))) break;
          if (s.banner === null && s.listening && Date.now() - t0 > 20000) break;
          await sleep(500);
        }
        out.steps.afterRelease = await uiState();
        out.steps.afterReleaseVoiceEvents = voiceEventLog.slice(-12);
        out.steps.dispatchCount = dispatchLog.length;
        out.steps.dispatchedInput = dispatchLog.length ? dispatchLog[dispatchLog.length - 1].input : null;

        // --- The dispatched message appears in the transcript drawer
        await clickButton(/transcript/);
        await sleep(600);
        out.steps.transcriptUserText = await wc.executeJavaScript(
          `(() => { const els = document.querySelectorAll('.transcript-drawer .message-user .message-text');
             return els.length ? (els[els.length - 1].textContent || '').trim() : null; })()`
        );
        await clickButton(/transcript/); // close again

        // --- Wake-word "briefing" works without touching controls.
        // Mute AXIOM first: its reply to the dictated message must not be
        // spoken into the mic (and would suppress wake results while playing).
        await clickButton(/stop speaking/);
        out.steps.muteClicked = await clickButton(/mute/);
        await sleep(1200);
        const wakeBefore = dispatchLog.length;
        await speakTts('Hey Axiom, briefing');
        let wakeOk = true;
        try {
          await waitFor(() => dispatchLog.length > wakeBefore, 20000, 'wake briefing dispatch');
        } catch (_) { wakeOk = false; }
        out.steps.wakeBriefing = {
          ok: wakeOk,
          input: dispatchLog.length > wakeBefore ? dispatchLog[dispatchLog.length - 1].input : null,
          voiceEvents: voiceEventLog.slice(-8)
        };
        await clickButton(/mute/); // unmute

        // --- Worker death mid-hold: error is surfaced and listening restored.
        const readyCount = () => voiceEventLog.filter((e) => e.kind === 'ready').length;
        const readyBeforeKill = readyCount();
        key('keyDown', 'space');
        await sleep(800);
        await new Promise((resolve) => {
          const ps = "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | " +
            "Where-Object { $_.CommandLine -match 'whisper-recognition' } | " +
            "ForEach-Object { Stop-Process -Id $_.ProcessId -Force }";
          const child = spawn('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true });
          child.on('exit', resolve);
          child.on('error', resolve);
        });
        key('keyUp', 'space');
        let workerDeath = { errorShown: null, listeningRestored: false };
        try {
          await waitFor(async () => (await uiState()).error !== null, 15000, 'worker-death error banner');
          workerDeath.errorShown = (await uiState()).error;
        } catch (_) { workerDeath.errorShown = null; }
        try {
          await waitFor(() => readyCount() > readyBeforeKill, 120000, 'listening restored (worker restarted)');
          workerDeath.listeningRestored = true;
        } catch (_) { workerDeath.listeningRestored = false; }
        await sleep(500);
        workerDeath.state = await uiState();
        out.steps.workerDeath = workerDeath;

        // --- Escape cancels a hold without sending
        await sleep(1200); // let ignore-after-speech window pass
        const preEscape = dispatchLog.length;
        key('keyDown', 'space');
        await sleep(1000);
        const escDuring = await uiState();
        key('keyDown', 'escape');
        await sleep(400);
        const escAfter = await uiState();
        key('keyUp', 'space');
        await sleep(2500);
        out.steps.escape = {
          bannerDuring: escDuring.banner,
          bannerAfter: escAfter.banner,
          dispatched: dispatchLog.length > preEscape,
          state: await uiState()
        };

        out.pass =
          out.steps.dispatchCount === 1 &&
          /first half/i.test(out.steps.dispatchedInput || '') &&
          /second half/i.test(out.steps.dispatchedInput || '') &&
          out.steps.afterRelease.listening === true &&
          out.steps.transcriptUserText === out.steps.dispatchedInput &&
          out.steps.wakeBriefing.ok && /briefing/i.test(out.steps.wakeBriefing.input || '') &&
          out.steps.workerDeath.errorShown !== null && out.steps.workerDeath.listeningRestored &&
          out.steps.workerDeath.state.listening === true &&
          out.steps.escape.bannerDuring !== null && out.steps.escape.bannerAfter === null &&
          out.steps.escape.dispatched === false;
        fs.writeFileSync(resultPath, JSON.stringify(out, null, 2));
        console.log('VERIFY_HOLD:', JSON.stringify(out, null, 2));
      } catch (e) {
        out.error = String(e && e.stack || e);
        out.voiceEvents = voiceEventLog.slice(-20);
        try { fs.writeFileSync(resultPath, JSON.stringify(out, null, 2)); } catch (_) {}
        console.error('VERIFY_HOLD error:', e);
      } finally {
        app.isQuitting = true;
        app.quit();
      }
    });
  }

  // Hide window instead of closing
  mainWindow.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
    return false;
  });
}

function createTray() {
  const iconPath = path.join(__dirname, '../build/icon.png');
  
  try {
    tray = new Tray(iconPath);
    
    trayMenu = Menu.buildFromTemplate([
      {
        label: 'Show AXIOM',
        click: () => {
          mainWindow.show();
        }
      },
      {
        id: 'listen',
        label: 'Enable Listening',
        type: 'checkbox',
        checked: false,
        click: (menuItem) => {
          if (mainWindow) {
            mainWindow.webContents.send('toggle-listening', menuItem.checked);
          }
        }
      },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          app.isQuitting = true;
          app.quit();
        }
      }
    ]);
    
    tray.setContextMenu(trayMenu);
    tray.setToolTip('AXIOM Desktop Assistant');
    
    // Double-click tray to show window
    tray.on('double-click', () => {
      mainWindow.show();
    });
  } catch (e) {
    console.error('Failed to create tray icon:', e.message);
    // Continue without tray — not critical for functionality
  }
}

app.whenReady().then(() => {
  initServices();
  createWindow();
  createTray();
  startTimerLoop();
});

app.on('window-all-closed', (e) => {
  // Prevent quit on Windows/macOS when window closed
  if (process.platform !== 'darwin') {
    e.preventDefault();
  }
});

app.on('activate', () => {
  if (mainWindow === null) {
    createWindow();
  } else {
    mainWindow.show();
  }
});

app.on('before-quit', () => {
  disableRecognition();
  stopSpeech();
  app.isQuitting = true;
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
  if (memoryStore) memoryStore.close();
});

// ==================== IPC Handlers ====================

ipcMain.handle('get-app-version', () => {
  return app.getVersion();
});

// Command dispatch — the main entry point for all user input.
// dispatchLog records what the renderer submitted (used by the dictation
// verification hook; negligible overhead in normal use).
const dispatchLog = [];
ipcMain.handle('dispatch-command', async (event, input) => {
  dispatchLog.push({ at: Date.now(), input: String(input) });
  try {
    const result = await commandDispatcher.dispatch(input);
    return { success: true, result };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Get initial state (notes, timers, activity) for UI hydration
ipcMain.handle('get-initial-state', async () => {
  return {
    notes: settingsStore.getNotes(),
    timers: settingsStore.getActiveTimers(),
    activity: settingsStore.getActivity(10),
    model: inferenceClient.getModel(),
    muted: settingsStore.getSetting('muted', false),
    voiceEnabled: settingsStore.getSetting('voiceEnabled', false)
  };
});

// Notes operations
ipcMain.handle('save-note', async (event, text) => {
  const note = settingsStore.addNote(text);
  return { success: true, note };
});

ipcMain.handle('find-notes', async (event, query) => {
  const results = settingsStore.findNotes(query);
  return { success: true, results };
});

// Timer operations
ipcMain.handle('set-timer', async (event, name, durationMs) => {
  const timer = settingsStore.addTimer(name, durationMs);
  return { success: true, timer };
});

ipcMain.handle('get-timers', async () => {
  return { success: true, timers: settingsStore.getActiveTimers() };
});

// Model operations
ipcMain.handle('discover-models', async () => {
  const models = await inferenceClient.discoverModels();
  return { success: true, models };
});

ipcMain.handle('set-model', async (event, modelId) => {
  inferenceClient.setModel(modelId);
  return { success: true };
});

ipcMain.on('set-listening-state', (event, enabled) => {
  settingsStore.setSetting('voiceEnabled', enabled);
});

// ==================== Memory IPC (main-process-only database access) ====================

function memoryGuard() {
  return memoryStore;
}

ipcMain.handle('memory-list', async (event, opts = {}) => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    return { success: true, memories: mem.list({ level: opts.level || null, limit: opts.limit || 200 }) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('memory-search', async (event, query, opts = {}) => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    return { success: true, memories: mem.search(query, { levels: opts.levels || null, limit: opts.limit || 20 }) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('memory-add', async (event, text, level = 'user') => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    return { success: true, memory: mem.add({ level, text, source: 'panel' }) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('memory-update', async (event, id, text) => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    const row = mem.update(id, text);
    return row ? { success: true, memory: row } : { success: false, error: `No memory with id ${id}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('memory-delete', async (event, id) => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    const ok = mem.delete(id);
    return ok ? { success: true } : { success: false, error: `No memory with id ${id}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('memory-pin', async (event, id) => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    const row = mem.pin(id);
    return row ? { success: true, memory: row } : { success: false, error: `No memory with id ${id}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('memory-unpin', async (event, id) => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    const row = mem.unpin(id);
    return row ? { success: true, memory: row } : { success: false, error: `No memory with id ${id}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('memory-get-auto-capture', async () => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  return { success: true, enabled: mem.getAutoCapture() };
});

ipcMain.handle('memory-set-auto-capture', async (event, enabled) => {
  const mem = memoryGuard();
  if (!mem) return { success: false, error: 'Memory store unavailable' };
  try {
    return { success: true, enabled: mem.setAutoCapture(Boolean(enabled)) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});