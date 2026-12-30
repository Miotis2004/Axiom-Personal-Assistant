# Kokoro TTS Installation Guide for AXIOM

This guide explains how to install and run the optional local Kokoro text-to-speech engine on Windows.

## Overview

Kokoro is a lightweight, CPU-capable TTS engine that runs as a persistent loopback-only service. It provides higher-quality speech synthesis than browser-based Web Speech API while keeping all processing local to your machine.

**Architecture:**
- `kokoro-worker.ps1` — Persistent HTTP worker listening on `http://127.0.0.1:8124`
- `serve.ps1` — Main AXIOM server proxies `/api/tts` requests to the Kokoro worker
- Model files stored in `./kokoro-models/` (excluded from Git via `.gitignore`)

## Prerequisites

### 1. PowerShell 7+

Download from https://aka.microsoft.com/powershell or use `winget install Microsoft.PowerShell`

Verify:
```powershell
pwsh --version
# Should show 7.x or later
```

### 2. .NET Runtime

Kokoro worker requires .NET 6+ runtime. Check if installed:
```powershell
dotnet --list-runtimes
```

If not installed, download from https://dotnet.microsoft.com/download

### 3. ONNX Runtime for .NET

Install the NuGet package:
```powershell
cd C:\DEV2\Axiom-Personal-Assistant
dotnet add package Microsoft.ML.OnnxRuntime
```

Or manually download the DLL from NuGet and place it in the project directory.

## Model Files

### Download Pre-built Models (Recommended)

Download Kokoro ONNX models from HuggingFace:

1. Visit https://huggingface.co/hexgrad/Kokoro-82M-v1.0-zh (or English variant)
2. Download the ONNX model files:
   - `model.onnx` (~300MB)
   - `config.json`
   - `espeak-ng-data/` directory
   - `voices/` directory with voice embeddings

3. Extract to `C:\DEV2\Axiom-Personal-Assistant\kokoro-models\`

Directory structure should look like:
```
kokoro-models/
├── model.onnx
├── config.json
├── espeak-ng-data/
│   ├── phondata/
│   └── phontab/
└── voices/
    ├── af_heart.bin
    ├── bf_emma.bin
    └── am_adam.bin
```

### Build from Source (Advanced)

If you want to build Kokoro from source:

1. Clone the repository:
   ```powershell
   git clone https://github.com/hexgrad/kokoro
   cd kokoro
   ```

2. Install dependencies and build ONNX model following their README

3. Copy the built model files to `C:\DEV2\Axiom-Personal-Assistant\kokoro-models\`

## Starting the Worker

### Manual Start

Open a new PowerShell terminal:
```powershell
cd C:\DEV2\Axiom-Personal-Assistant
pwsh -File kokoro-worker.ps1
```

You should see:
```
Kokoro TTS Worker starting...
  Port: 8124
  Model path: C:\DEV2\Axiom-Personal-Assistant\kokoro-models
  ONNX Runtime: loaded
Loading Kokoro model...
  Model loaded successfully

Kokoro TTS Worker listening on http://127.0.0.1:8124/
Press Ctrl+C to stop
```

### Automatic Start (with AXIOM server)

For convenience, you can start both servers in separate terminals:

**Terminal 1 — Kokoro worker:**
```powershell
cd C:\DEV2\Axiom-Personal-Assistant
pwsh -File kokoro-worker.ps1
```

**Terminal 2 — AXIOM server:**
```powershell
cd C:\DEV2\Axiom-Personal-Assistant
pwsh -File serve.ps1
```

Then open http://localhost:8123 in your browser.

## Stopping the Worker

Press `Ctrl+C` in the terminal running the Kokoro worker. It will shut down cleanly.

## Configuration

### Environment Variables

Override default settings:
```powershell
$env:AXIOM_KOKORO_PORT = 8125
$env:AXIOM_KOKORO_MODEL = "C:\path\to\custom\models"
pwsh -File kokoro-worker.ps1
```

### Command-Line Options

```powershell
pwsh -File kokoro-worker.ps1 -Port 8125 -ModelPath "C:\custom\models"
```

Show help:
```powershell
pwsh -File kokoro-worker.ps1 -Help
```

## Testing the Worker

### Health Check

```powershell
Invoke-RestMethod -Uri http://127.0.0.1:8124/health -Method Get
```

Expected response:
```json
{"status":"ok","model_loaded":true,"port":8124}
```

### Synthesis Test

```powershell
$body = @{text="Hello world"; voice="af_heart"} | ConvertTo-Json
Invoke-RestMethod -Uri http://127.0.0.1:8124/synthesize -Method Post -Body $body -ContentType "application/json" -OutFile test.wav
```

Play `test.wav` to verify audio output.

## Troubleshooting

### "ONNX Runtime not found"

Install the NuGet package:
```powershell
dotnet add package Microsoft.ML.OnnxRuntime
```

Or ensure `Microsoft.ML.OnnxRuntime.dll` is in the project directory.

### "Kokoro model not found"

Verify model files exist at the specified path:
```powershell
Test-Path .\kokoro-models\model.onnx
# Should return True
```

If missing, download models as described above.

### Port Already in Use

Change the port:
```powershell
pwsh -File kokoro-worker.ps1 -Port 8125
```

Update AXIOM's proxy configuration in `serve.ps1`:
```powershell
$KokoroBase = "http://127.0.0.1:8125"
```

### Model Loading Fails

Check console output for specific errors. Common issues:
- Corrupted model files — re-download
- Insufficient memory — close other applications
- Missing espeak-ng-data — ensure all subdirectories are present

## Performance Notes

- **First request**: May take 2-5 seconds (model warm-up)
- **Subsequent requests**: Typically 0.5-2 seconds depending on text length
- **CPU usage**: Moderate during synthesis, idle between requests
- **Memory**: ~500MB-1GB resident while model is loaded

## Security

The Kokoro worker listens only on `127.0.0.1` (loopback interface) and cannot be accessed from other machines on the network. All synthesis happens locally — no audio data leaves your computer.

## Uninstalling

1. Stop the worker (`Ctrl+C`)
2. Delete the `kokoro-models/` directory
3. Remove the ONNX Runtime package:
   ```powershell
   dotnet remove package Microsoft.ML.OnnxRuntime
   ```
4. Delete `kokoro-worker.ps1` if no longer needed

AXIOM will automatically fall back to browser-based TTS when Kokoro is unavailable.

## Support

For issues with:
- **Kokoro engine itself**: See https://github.com/hexgrad/kokoro/issues
- **AXIOM integration**: Check PROGRESS.md and NOTES.md in this repository
- **ONNX Runtime**: See https://onnxruntime.ai/docs/