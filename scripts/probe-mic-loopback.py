"""Probe: does audio played on the default output reach the default microphone?

Plays a TTS phrase via System.Speech while recording 7 s from the default
input, then reports captured energy. Exit code 0 = mic picked up audio.
"""
import subprocess
import sys
import time

import numpy as np
import sounddevice as sd

rec = []


def cb(ind, _f, _t, _s):
    rec.append(ind.copy())


ps = (
    "Add-Type -AssemblyName System.Speech; "
    "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
    "$s.Speak('This is a microphone loopback probe. The quick brown fox jumps over the lazy dog.')"
)
proc = subprocess.Popen(['powershell', '-NoProfile', '-Command', ps])
time.sleep(0.3)
with sd.InputStream(samplerate=16000, channels=1, dtype='float32', callback=cb):
    time.sleep(7)
proc.wait()

audio = np.concatenate(rec) if rec else np.zeros(0, dtype=np.float32)
peak = float(np.abs(audio).max()) if audio.size else 0.0
rms = float(np.sqrt((audio.astype(np.float64) ** 2).mean())) if audio.size else 0.0
print(f"captured {audio.size / 16000:.1f}s peak={peak:.4f} rms={rms:.5f}")
if peak > 0.01:
    print("MIC PICKED UP PLAYBACK AUDIO")
    sys.exit(0)
print("NO PLAYBACK AUDIO CAPTURED")
sys.exit(1)