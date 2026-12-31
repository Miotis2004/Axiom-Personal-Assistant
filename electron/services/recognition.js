const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');

module.exports = function startRecognition(send, ended) {
  const executable = process.env.AXIOM_WHISPER_PYTHON || 'python.exe';
  const script = path.join(__dirname, '..', 'whisper-recognition.py')
    .replace(/app\.asar([/\\])/, 'app.asar.unpacked$1');
  const child = spawn(executable, ['-u', script], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
  });
  let stopped = false;
  let reportedError = false;
  let diagnostic = '';
  // Resolves once the worker has opened the microphone stream and emitted
  // 'ready' — until then it captures nothing, so hold-to-dictate must wait.
  let ready = false;
  const readyWaiters = [];
  const setReady = () => {
    ready = true;
    while (readyWaiters.length) readyWaiters.shift()(true);
  };
  const whenReady = (timeoutMs) =>
    new Promise((resolve) => {
      if (ready || stopped) return resolve(ready);
      const timer = setTimeout(() => {
        const i = readyWaiters.indexOf(done);
        if (i >= 0) readyWaiters.splice(i, 1);
        resolve(false);
      }, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve(ready);
      };
      readyWaiters.push(done);
    });
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    if (stopped) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.kind === 'error') reportedError = true;
    if (event.kind === 'ready') setReady();
    send(event);
  });
  child.stderr.on('data', (chunk) => {
    diagnostic = (diagnostic + chunk.toString()).slice(-1200);
    // Keep the tail of the worker's stderr in the app console for diagnostics.
    console.error('[whisper-worker]', chunk.toString().trim());
  });
  child.on('error', (error) => {
    if (!stopped) {
      reportedError = true;
      send({ kind: 'error', text: `Cannot start Whisper: ${error.message}. Set AXIOM_WHISPER_PYTHON to the speech virtual environment Python.` });
    }
  });
  child.on('close', () => {
    lines.close();
    ready = false;
    while (readyWaiters.length) readyWaiters.shift()(false);
    if (!stopped && !reportedError) {
      send({ kind: 'error', text: diagnostic.trim() || 'Whisper recognition stopped.' });
    }
    ended();
  });
  /**
   * Send a control command to the worker (e.g. {cmd:'hold-start'}).
   * Returns false when the worker is gone or stdin is not writable.
   */
  const command = (cmd) => {
    if (stopped || !child.stdin.writable) return false;
    try {
      child.stdin.write(`${JSON.stringify(cmd)}\n`);
      return true;
    } catch {
      return false;
    }
  };
  const stop = () => {
    stopped = true;
    ready = false;
    lines.close();
    child.kill();
  };
  return { stop, command, whenReady, isReady: () => ready };
};
