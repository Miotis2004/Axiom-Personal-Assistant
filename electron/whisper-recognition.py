"""Local AXIOM microphone worker. Emit one JSON line per final transcript."""

import json
import os
import queue
from collections import deque


def emit(kind, text=""):
    print(json.dumps({"kind": kind, "text": text}), flush=True)


def utterances(blocks, np, threshold):
    preroll = deque(maxlen=6)
    active = []
    voiced = 0
    quiet = 0
    while True:
        block = blocks.get()
        signal = np.frombuffer(block, dtype=np.int16).astype(np.float32) / 32768
        loud = float(np.sqrt(np.mean(signal * signal))) >= threshold
        if not active:
            preroll.append(signal)
            if loud:
                active = list(preroll)
                preroll.clear()
                voiced = 1
                quiet = 0
            continue
        active.append(signal)
        voiced += int(loud)
        quiet = 0 if loud else quiet + 1
        if quiet >= 12 or len(active) >= 240:
            if voiced >= 4:
                yield np.concatenate(active)
            active = []
            voiced = 0
            quiet = 0


def main():
    import numpy as np
    import sounddevice as sd
    from faster_whisper import WhisperModel

    model = WhisperModel(
        os.environ.get("AXIOM_WHISPER_MODEL", "base.en"),
        device="cpu",
        compute_type="int8",
    )
    threshold = float(os.environ.get("AXIOM_WHISPER_THRESHOLD", "0.008"))
    if not 0 < threshold < 1:
        raise ValueError("AXIOM_WHISPER_THRESHOLD must be between 0 and 1.")
    blocks = queue.Queue(maxsize=250)

    def capture(data, _frames, _time, _status):
        try:
            blocks.put_nowait(bytes(data))
        except queue.Full:
            pass

    with sd.RawInputStream(samplerate=16000, blocksize=800, channels=1,
                           dtype="int16", callback=capture):
        emit("ready")
        for audio in utterances(blocks, np, threshold):
            segments, _ = model.transcribe(
                audio, language="en", beam_size=3,
                condition_on_previous_text=False,
                hotwords="Axiom",
                vad_filter=True,
            )
            text = " ".join(segment.text.strip() for segment in segments).strip()
            if text:
                emit("result", text)


if __name__ == "__main__":
    try:
        main()
    except (ImportError, OSError, ValueError, RuntimeError) as error:
        emit("error", str(error))
        raise SystemExit(1)
