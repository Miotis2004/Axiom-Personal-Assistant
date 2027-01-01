"""Local AXIOM microphone worker. Emit one JSON line per final transcript.

Two modes, controlled by JSON commands on stdin (one per line):

  {"cmd": "hold-start"}   begin hold-to-dictate: discard queued audio, then
                          capture ALL microphone audio as ONE recording.
                          No silence endpoint, no short-utterance limit, no
                          12-second cap (up to HOLD_MAX_SECONDS).
  {"cmd": "hold-end"}     finish the hold: transcribe the entire recording in
                          one pass and emit {"kind": "hold-result", "text": ...}
                          (text may be empty; the caller decides what to do).
  {"cmd": "hold-cancel"}  discard the recording; wake mode resumes.

In the default wake mode the behaviour is unchanged: voice-activity-split
utterances are transcribed and emitted as {"kind": "result", ...} lines for
the wake-word flow.
"""

import json
import os
import queue
import sys
import threading
from collections import deque

HOLD_MAX_SECONDS = int(os.environ.get("AXIOM_HOLD_MAX_SECONDS", "120"))
BLOCK_SECONDS = 0.05  # blocksize 800 samples @ 16 kHz


def emit(kind, text=""):
    print(json.dumps({"kind": kind, "text": text}), flush=True)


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
    commands = queue.Queue()

    def capture(data, _frames, _time, _status):
        try:
            blocks.put_nowait(bytes(data))
        except queue.Full:
            pass

    def command_reader():
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                commands.put(json.loads(line))
            except Exception:
                pass

    threading.Thread(target=command_reader, daemon=True).start()

    def flush_blocks():
        while True:
            try:
                blocks.get_nowait()
            except queue.Empty:
                return

    def transcribe(audio, vad_filter):
        segments, _ = model.transcribe(
            audio, language="en", beam_size=3,
            condition_on_previous_text=False,
            # Hotword order matters. faster-whisper feeds these to the decoder as
            # "previous text" conditioning, and the literal string "Axiom, Jenna"
            # makes base.en mishear a leading "Jenna" as "Genna" — or drop it
            # entirely ("Jenna, what time is it" -> "What time is it?"). Putting
            # "Jenna" FIRST avoids the artifact (verified 9/9 on clean audio);
            # do not reorder to "Axiom, Jenna".
            hotwords="Jenna, Axiom",
            vad_filter=vad_filter,
        )
        return " ".join(segment.text.strip() for segment in segments).strip()

    mode = "wake"  # wake | hold
    hold = []
    hold_limited = False
    hold_discard = False
    hold_max_blocks = int(HOLD_MAX_SECONDS / BLOCK_SECONDS)

    # Wake-mode voice-activity state (same behaviour as before).
    preroll = deque(maxlen=6)
    active = []
    voiced = 0
    quiet = 0

    with sd.RawInputStream(samplerate=16000, blocksize=800, channels=1,
                           dtype="int16", callback=capture):
        emit("ready")
        while True:
            try:
                cmd = commands.get(timeout=0.02)
            except queue.Empty:
                cmd = None

            if cmd is not None:
                name = cmd.get("cmd")
                if name == "hold-start" and mode == "wake":
                    # Discard partial wake-word audio buffered before the hold.
                    flush_blocks()
                    mode = "hold"
                    hold = []
                    hold_limited = False
                    hold_discard = False
                    preroll.clear()
                    active = []
                    voiced = 0
                    quiet = 0
                elif name == "hold-end" and mode == "hold":
                    mode = "transcribe"
                    # Include audio still queued when the release command was
                    # processed (captured up to — and right around — key-up).
                    while True:
                        try:
                            hold.append(blocks.get_nowait())
                        except queue.Empty:
                            break
                    audio = (
                        np.frombuffer(b"".join(hold), dtype=np.int16).astype(np.float32) / 32768
                        if hold else None
                    )
                    hold = []
                    text = ""
                    if audio is not None and audio.size:
                        try:
                            text = transcribe(audio, vad_filter=False)
                        except Exception as error:
                            # A transcription failure must not kill the worker:
                            # report it and return to wake mode.
                            emit("error", f"Dictation transcription failed: {error}")
                    mode = "wake"
                    # Discard anything spoken after release.
                    flush_blocks()
                    if not hold_discard:
                        emit("hold-result", text)
                elif name == "hold-cancel":
                    # Escape mid-hold (or mid-transcription) discards the
                    # recording; wake mode resumes either way.
                    hold_discard = True
                    mode = "wake"
                    hold = []
                    flush_blocks()
                    emit("hold-cancelled")
                continue

            try:
                block = blocks.get(timeout=0.02)
            except queue.Empty:
                continue

            if mode == "hold":
                if len(hold) < hold_max_blocks:
                    hold.append(block)
                elif not hold_limited:
                    hold_limited = True
                    emit("hold-limit",
                         f"Recording limit of {HOLD_MAX_SECONDS} seconds reached. "
                         "Release Space to send what was captured, or press Escape to discard.")
                continue

            if mode != "wake":
                continue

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
                    try:
                        text = transcribe(np.concatenate(active), vad_filter=True)
                    except Exception as error:
                        # Keep the worker alive: report and resume listening.
                        text = ""
                        emit("error", f"Speech recognition failed: {error}")
                    if text:
                        emit("result", text)
                active = []
                voiced = 0
                quiet = 0


if __name__ == "__main__":
    try:
        main()
    except (ImportError, OSError, ValueError, RuntimeError) as error:
        emit("error", str(error))
        raise SystemExit(1)