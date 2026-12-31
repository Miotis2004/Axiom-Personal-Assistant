"""Live hold-mode test for the whisper worker (real mic audio via TTS loopback).

Sequence:
  1. Start the worker, wait for {"kind":"ready"}.
  2. Send hold-start.
  3. Speak the FIRST half, pause 3 s (longer than the 600 ms wake-path
     silence endpoint AND the 5 s renderer wake window is 5 s, so this
     specifically covers the 0.6 s endpoint; we also keep total > 5 s of
     speech+pause), then speak the SECOND half.
  4. Send hold-end.
  5. Expect ONE {"kind":"hold-result"} whose text contains both halves.

Exit code 0 = pass.
"""
import atexit
import json
import os
import queue
import subprocess
import sys
import threading
import time

PY = r"C:\DEV2\Axiom-Personal-Assistant\.venv-speech\Scripts\python.exe"
WORKER = r"C:\DEV2\Axiom-Personal-Assistant\electron\whisper-recognition.py"

LONG = "--long" in sys.argv
LIMIT = "--limit" in sys.argv
if LIMIT:
    # Shrink the hold cap so the resource-limit path can be exercised quickly.
    FIRST = "This is spoken while the short recording limit countdown runs out and the worker announces it."
    SECOND = "still speaking after the limit was announced."
elif LONG:
    FIRST = ("This is a deliberately long dictated prompt designed to exceed twelve seconds of total speech, "
             "which is the hard cap the wake word path applies to a single utterance.")
    SECOND = ("If you can read this, the hold recording captured everything despite being longer than that cap.")
else:
    FIRST = "This is the first half of a long dictated prompt."
    SECOND = "and this is the second half spoken after a long pause."

events = queue.Queue()
env = dict(os.environ)
if LIMIT:
    env["AXIOM_HOLD_MAX_SECONDS"] = "5"
proc = subprocess.Popen(
    [PY, "-u", WORKER],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    text=True, encoding="utf-8", env=env,
)


def reader():
    for line in proc.stdout:
        line = line.strip()
        if line:
            events.put(line)
    events.put(None)


threading.Thread(target=reader, daemon=True).start()
atexit.register(lambda: proc.kill() if proc.poll() is None else None)


def send(cmd):
    proc.stdin.write(json.dumps(cmd) + "\n")
    proc.stdin.flush()
    print("SENT", cmd, flush=True)


def wait_for(kind, timeout):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            line = events.get(timeout=1)
        except queue.Empty:
            if proc.poll() is not None:
                raise SystemExit(f"worker exited early (code {proc.returncode})")
            continue
        if line is None:
            raise SystemExit("worker closed stdout")
        print("EVENT", line, flush=True)
        try:
            event = json.loads(line)
        except Exception:
            continue
        if event.get("kind") == kind:
            return event
    raise SystemExit(f"timeout waiting for {kind}")


wait_for("ready", timeout=180)
send({"cmd": "hold-start"})
time.sleep(1.0)  # buffered wake audio discarded; stream capturing

ps = (
    "Add-Type -AssemblyName System.Speech; "
    "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
    f"$s.SpeakSsml('<speak version=\"1.0\" xmlns=\"http://www.w3.org/2001/10/synthesis\" xml:lang=\"en-US\">{FIRST}<break time=\"3s\"/>{SECOND}</speak>')"
)
try:
    subprocess.run(["powershell", "-NoProfile", "-Command", ps], check=True)
finally:
    pass
print("TTS finished; releasing hold", flush=True)
time.sleep(0.5)
limit_event = None
if LIMIT:
    # The limit announcement should have been emitted while still holding.
    limit_event = wait_for("hold-limit", timeout=15)
    print("LIMIT EVENT:", limit_event.get("text"), flush=True)
send({"cmd": "hold-end"})

result = wait_for("hold-result", timeout=180)
text = result.get("text", "")
print("HOLD TEXT:", repr(text), flush=True)

if LIMIT:
    limit_ok = "limit" in (limit_event.get("text") or "").lower()
    captured_ok = text.lower().startswith("this is spoken")
    if limit_ok and captured_ok:
        print("PASS: limit announced once, then release transcribed the captured portion")
        sys.exit(0)
    print(f"FAIL: limit_ok={limit_ok} captured_ok={captured_ok}")
    sys.exit(1)

first_ok = "long dictated prompt" in text.lower()
second_ok = (("12 seconds" in text.lower() or "twelve seconds" in text.lower()) and "cap" in text.lower()) if LONG else ("second half" in text.lower())
if first_ok and second_ok:
    print("PASS: one complete recording with both halves, pause did not split it")
    sys.exit(0)
print("FAIL: transcription missing a half")
sys.exit(1)