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
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    if (stopped) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.kind === 'error') reportedError = true;
    send(event);
  });
  child.stderr.on('data', (chunk) => {
    diagnostic = (diagnostic + chunk.toString()).slice(-1200);
  });
  child.on('error', (error) => {
    if (!stopped) {
      reportedError = true;
      send({ kind: 'error', text: `Cannot start Whisper: ${error.message}. Set AXIOM_WHISPER_PYTHON to the speech virtual environment Python.` });
    }
  });
  child.on('close', () => {
    lines.close();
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
    lines.close();
    child.kill();
  };
  return { stop, command };
};
