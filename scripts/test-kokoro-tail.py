"""Reproduce/measure the speech-output tail clipping in AXIOM Desktop.

Modes:
  synth  <text> <voice> <out.wav>   synthesize with Kokoro, save WAV, analyze tail
  play   <wav>                      play with sd.play(blocking=True) like
                                    kokoro-speak.py does; measure wall time vs
                                    expected duration (drain loss = expected - actual)
  playrec <wav> <out.wav>           play while loopback-recording the speakers
                                    with the default input; save the recording
"""
import json
import sys
import time
import wave
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
MODEL_DIR = ROOT / "kokoro-models"


def synthesize(text, voice):
    from kokoro_onnx import Kokoro
    synth = Kokoro(
        str(MODEL_DIR / "kokoro-v1.0.onnx"),
        str(MODEL_DIR / "voices-v1.0.bin"),
    )
    language = "en-gb" if voice.startswith("b") else "en-us"
    samples, rate = synth.create(text, voice=voice, speed=1.0, lang=language)
    return np.asarray(samples, dtype=np.float32), rate


def save_wav(path, samples, rate):
    pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype(np.int16)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm.tobytes())


def load_wav(path):
    with wave.open(str(path), "rb") as w:
        rate = w.getframerate()
        pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)
    return pcm.astype(np.float32) / 32767.0, rate


def analyze(samples, rate, label):
    """Frame-RMS tail analysis: where does audible sound stop?"""
    frame = max(1, rate // 100)  # 10 ms frames
    n = (len(samples) // frame) * frame
    frames = samples[:n].reshape(-1, frame)
    rms = np.sqrt((frames.astype(np.float64) ** 2).mean(axis=1))
    peak = float(np.max(np.abs(samples))) if len(samples) else 0.0
    loud_thr = max(0.004, 0.02 * float(rms.max()) if len(rms) else 0.004)
    loud = np.where(rms > loud_thr)[0]
    duration = len(samples) / rate
    last_loud_s = (loud[-1] + 1) * frame / rate if len(loud) else 0.0
    tail = {
        "label": label,
        "duration_s": round(duration, 3),
        "peak": round(peak, 4),
        "last_loud_s": round(last_loud_s, 3),
        "tail_silence_s": round(duration - last_loud_s, 3),
        "rms_last_200ms": round(float(rms[-20:].mean()) if len(rms) else 0.0, 5),
        "rms_last_50ms": round(float(rms[-5:].mean()) if len(rms) else 0.0, 5),
    }
    return tail


def main():
    mode = sys.argv[1]
    if mode == "synth":
        text, voice, out = sys.argv[2], sys.argv[3], sys.argv[4]
        t0 = time.perf_counter()
        samples, rate = synthesize(text, voice)
        synth_s = time.perf_counter() - t0
        save_wav(out, samples, rate)
        info = analyze(samples, rate, "synth-wav")
        info["synth_time_s"] = round(synth_s, 2)
        info["text"] = text
        info["voice"] = voice
        info["wav"] = str(out)
        print(json.dumps(info))
    elif mode == "play":
        wav_path = sys.argv[2]
        samples, rate = load_wav(wav_path)
        expected = len(samples) / rate
        import sounddevice as sd
        t0 = time.perf_counter()
        sd.play(samples, rate, blocking=True)
        wall = time.perf_counter() - t0
        info = {
            "label": "play-blocking",
            "expected_s": round(expected, 3),
            "play_wall_s": round(wall, 3),
            "drain_loss_s": round(expected - wall, 3),
        }
        print(json.dumps(info))
    elif mode == "playrec":
        wav_path, out = sys.argv[2], sys.argv[3]
        samples, rate = load_wav(wav_path)
        import sounddevice as sd
        expected = len(samples) / rate
        rec = []
        rate_in = 16000

        def cb(indata, frames, time_info, status):
            rec.append(indata.copy())

        with sd.InputStream(samplerate=rate_in, channels=1, callback=cb):
            t0 = time.perf_counter()
            sd.play(samples, rate, blocking=True)
            wall = time.perf_counter() - t0
            time.sleep(0.3)  # let the last speaker/driver audio settle
        audio = np.concatenate(rec).flatten() if rec else np.zeros(0, np.float32)
        save_wav(out, audio, rate_in)
        info = {
            "label": "playrec-loopback",
            "expected_s": round(expected, 3),
            "play_wall_s": round(wall, 3),
            "recorded_s": round(len(audio) / rate_in, 3),
        }
        info.update(analyze(audio, rate_in, "loopback-recording"))
        print(json.dumps(info))
    else:
        raise SystemExit(f"unknown mode {mode}")


if __name__ == "__main__":
    main()