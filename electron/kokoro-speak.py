"""Play a Kokoro voice locally. AXIOM owns and can cancel this process."""

import os
import threading
from pathlib import Path
import sys

import numpy as np
import sounddevice as sd
from kokoro_onnx import Kokoro


def play_drained(samples, sample_rate):
    """Play *samples* and let every pending buffer drain before returning.

    sd.play(blocking=True) ends its callback with PortAudio's paAbort, which
    discards buffers the driver has queued but not yet rendered -- under load
    or with a larger driver lead time that clips the tail of the reply.
    Raising CallbackStop instead maps to paComplete: PortAudio keeps playing
    all pending data and only then calls the finished callback (sounddevice
    docs: the callback "will not be called until all generated sample data
    has been played"), so the last word is always heard before the stream --
    and this process -- closes. Stopping the process still kills playback
    immediately (AXIOM's Stop Speaking), because the wait below never
    returns once the process is terminated.
    """
    mono = np.asarray(samples).reshape(-1)
    total = len(mono)
    done = threading.Event()
    state = {"frame": 0}

    def callback(outdata, nframes, time_info, status):
        start = state["frame"]
        count = min(nframes, total - start)
        outdata[:count, 0] = mono[start:start + count]
        if count < nframes:
            outdata[count:, 0] = 0
        state["frame"] += count
        if state["frame"] >= total:
            raise sd.CallbackStop  # paComplete: drain everything, then finish

    def on_finished():
        done.set()

    stream = sd.OutputStream(
        samplerate=sample_rate, channels=1, dtype=str(mono.dtype),
        callback=callback, finished_callback=on_finished,
    )
    stream.start()
    # The finished callback fires only after all sample data has been
    # played. The timeout is a safety net for a driver that never calls it;
    # in that (pathological) case we abort instead of hanging the reply.
    finished = done.wait(timeout=total / max(int(sample_rate), 1) + 10)
    if finished:
        stream.close()  # already drained and inactive: nothing to discard
    else:
        stream.abort()  # discard pending buffers, do not hang
        stream.close()


def main():
    text = sys.stdin.read().strip()
    if not text:
        return
    default_dir = Path(__file__).resolve().parent.parent / "kokoro-models"
    models = Path(os.environ.get("AXIOM_KOKORO_MODEL_DIR", str(default_dir)))
    synthesizer = Kokoro(
        str(models / "kokoro-v1.0.onnx"),
        str(models / "voices-v1.0.bin"),
    )
    voice = sys.argv[1]
    language = "en-gb" if voice.startswith("b") else "en-us"
    samples, sample_rate = synthesizer.create(text, voice=voice, speed=1.0, lang=language)
    play_drained(samples, sample_rate)


if __name__ == "__main__":
    main()