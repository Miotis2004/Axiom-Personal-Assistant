"""Transcribe a WAV with the same faster-whisper setup as the AXIOM worker.

VAD is disabled so a clipped tail is still transcribed if any of it exists.
"""
import sys
import wave

import numpy as np

wav = sys.argv[1]
with wave.open(wav, "rb") as w:
    rate = w.getframerate()
    pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32767.0

from faster_whisper import WhisperModel

model = WhisperModel("base.en", device="cpu", compute_type="int8")
segments, _info = model.transcribe(
    pcm, language="en", beam_size=3, condition_on_previous_text=False, vad_filter=False
)
print(" ".join(s.text.strip() for s in segments).strip())