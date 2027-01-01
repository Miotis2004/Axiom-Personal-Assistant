"""Analyze a recorded WAV: RMS envelope, loud segments, slice export.

Usage: python analyze-rec.py <in.wav> [slice_spec ...]
  slice_spec: start-end seconds, e.g. 0-11
Prints JSON with per-250ms RMS, segments above threshold, and writes
slice WAVs next to the input for transcription.
"""
import sys
import wave
import json
import numpy as np

def read_wav(path):
    with wave.open(path, 'rb') as w:
        sr = w.getframerate()
        n = w.getnframes()
        ch = w.getnchannels()
        data = np.frombuffer(w.readframes(n), dtype=np.int16).astype(np.float32) / 32768.0
    if ch == 2:
        data = data.reshape(-1, 2).mean(axis=1)
    return sr, data

def main():
    src = sys.argv[1]
    sr, x = read_wav(src)
    dur = len(x) / sr
    frame = int(sr * 0.25)
    n_frames = len(x) // frame
    rms = np.sqrt((x[:n_frames * frame] ** 2).reshape(n_frames, frame).mean(axis=1))
    env = [{"t": round(i * 0.25, 2), "rms": round(float(r), 5)} for i, r in enumerate(rms)]

    thr = 0.008
    loud = rms > thr
    # group into segments (allow 1s gaps)
    segs = []
    i = 0
    gap = 4  # 4 frames = 1s
    while i < n_frames:
        if loud[i]:
            j = i
            last_loud = i
            while j < n_frames:
                if loud[j]:
                    last_loud = j
                elif j - last_loud > gap:
                    break
                j += 1
            segs.append({"start": round(i * 0.25, 2), "end": round((last_loud + 1) * 0.25, 2),
                         "peak": round(float(rms[i:last_loud + 1].max()), 4)})
            i = last_loud + 1
        else:
            i += 1

    out = {"file": src, "duration_s": round(dur, 2), "sample_rate": sr,
           "segments": segs, "envelope": env}

    # export slices
    for spec in sys.argv[2:]:
        a, b = spec.split('-')
        a, b = float(a), float(b)
        ia, ib = int(a * sr), int(b * sr)
        dst = src.rsplit('.', 1)[0] + f"-slice-{spec.replace('.', 'p')}.wav"
        with wave.open(dst, 'wb') as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
            w.writeframes((x[ia:ib] * 32767).astype(np.int16).tobytes())
        out.setdefault("slices", []).append(dst)

    print(json.dumps(out))

if __name__ == '__main__':
    main()