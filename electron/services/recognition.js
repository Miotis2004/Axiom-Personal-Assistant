const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');

module.exports = function startRecognition(send, ended) {
  const executable = process.env.AXIOM_WHISPER_PYTHON || 'python.exe';
  const script = path.join(__dirname, '..', 'whisper-recognition.py')
    .replace(/app\.asar([/\\])/, 'app.asar.unpacked$1');
  const child = spawn(executable, ['-u', script], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
  });
  let stopped = false;
  let reportedError = false;
  let diagnostic = '';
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
  return () => {
    stopped = true;
    lines.close();
    child.kill();
  };
};
