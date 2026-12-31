"""Play a Kokoro voice locally. AXIOM owns and can cancel this process."""

import os
from pathlib import Path
import sys

import sounddevice as sd
from kokoro_onnx import Kokoro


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
    sd.play(samples, sample_rate, blocking=True)


if __name__ == "__main__":
    main()
