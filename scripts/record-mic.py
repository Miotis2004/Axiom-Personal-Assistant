"""Record the default input device for N seconds and save a 16 kHz mono WAV."""
import sys
import time
import wave

import numpy as np
import sounddevice as sd

out, secs = sys.argv[1], float(sys.argv[2])
rate = 16000
rec = []


def cb(indata, _frames, _time, _status):
    rec.append(indata.copy())


with sd.InputStream(samplerate=rate, channels=1, callback=cb):
    time.sleep(secs)

audio = np.concatenate(rec) if rec else np.zeros(0, np.float32)
pcm = (np.clip(audio, -1, 1) * 32767).astype(np.int16)
with wave.open(out, "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(rate)
    w.writeframes(pcm.tobytes())
print(f"recorded {len(audio) / rate:.2f}s -> {out}")