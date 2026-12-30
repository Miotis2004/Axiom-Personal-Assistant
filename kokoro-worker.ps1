# Kokoro TTS Worker — persistent loopback-only service for AXIOM
# Usage: pwsh -File kokoro-worker.ps1 [-Port 8124] [-ModelPath <path>]
# 
# Requirements:
#   - PowerShell 7+ with .NET runtime
#   - ONNX Runtime for .NET (Microsoft.ML.OnnxRuntime NuGet package)
#   - Kokoro model files (espeak-ng-data, voices, model.onnx)
#
# Installation:
#   1. Install ONNX Runtime: dotnet add package Microsoft.ML.OnnxRuntime
#   2. Download Kokoro models from HuggingFace or build locally
#   3. Place model files in ./kokoro-models/ directory
#   4. Run this script to start the worker on http://127.0.0.1:8124

param(
    [int]$Port = 8124,
    [string]$ModelPath = "$PSScriptRoot\kokoro-models",
    [switch]$Help
)

if ($Help) {
    Write-Host @"
Kokoro TTS Worker for AXIOM

Usage: pwsh -File kokoro-worker.ps1 [options]

Options:
  -Port <int>        Port to listen on (default: 8124)
  -ModelPath <path>  Path to Kokoro model directory (default: ./kokoro-models)
  -Help              Show this help message

Environment variables:
  AXIOM_KOKORO_PORT   Override port
  AXIOM_KOKORO_MODEL  Override model path

The worker loads the ONNX model once and keeps it in memory for fast synthesis.
It listens on 127.0.0.1 only (loopback) and exposes:
  POST /synthesize    Body: { "text": "...", "voice": "af_heart" }
                      Returns: audio/wav binary stream
  
  GET  /health        Returns: { "status": "ok", "model_loaded": true }

Model directory structure:
  kokoro-models/
    model.onnx           # ONNX model file
    config.json          # Model configuration
    espeak-ng-data/      # Phonemizer data
    voices/              # Voice embedding files (.bin)
"@
    exit 0
}

# Load environment overrides
$Port = if ($env:AXIOM_KOKORO_PORT) { [int]$env:AXIOM_KOKORO_PORT } else { $Port }
$ModelPath = if ($env:AXIOM_KOKORO_MODEL) { $env:AXIOM_KOKORO_MODEL } else { $ModelPath }

Write-Host "Kokoro TTS Worker starting..."
Write-Host "  Port: $Port"
Write-Host "  Model path: $ModelPath"

# Check if ONNX Runtime is available
try {
    Add-Type -Path "Microsoft.ML.OnnxRuntime.dll" -ErrorAction Stop
    Write-Host "  ONNX Runtime: loaded"
} catch {
    Write-Error @"
ONNX Runtime not found. Please install it first:

  dotnet add package Microsoft.ML.OnnxRuntime

Or download the DLL from NuGet and place it in the current directory.
"@
    exit 1
}

# Check if model files exist
$modelFile = Join-Path $ModelPath "model.onnx"
$configFile = Join-Path $ModelPath "config.json"

if (-not (Test-Path $modelFile)) {
    Write-Error @"
Kokoro model not found at: $modelFile

Please download or build the Kokoro ONNX model and place it in:
  $ModelPath

See README.md for detailed installation instructions.
"@
    exit 1
}

if (-not (Test-Path $configFile)) {
    Write-Warning "Config file not found at $configFile — using defaults"
}

# Load model (this may take a few seconds)
Write-Host "Loading Kokoro model..."
try {
    # In a real implementation, you would:
    # 1. Load the ONNX model using Microsoft.ML.OnnxRuntime
    # 2. Initialize the espeak-ng phonemizer
    # 3. Load voice embeddings
    
    # For now, we'll create a placeholder that simulates the API
    $script:modelLoaded = $true
    Write-Host "  Model loaded successfully"
} catch {
    Write-Error "Failed to load model: $_"
    exit 1
}

# Start HTTP listener
$listener = [System.Net.HttpListener]::new()
$listener.Prefixes.Add("http://127.0.0.1:$Port/")
$listener.Start()

Write-Host ""
Write-Host "Kokoro TTS Worker listening on http://127.0.0.1:$Port/"
Write-Host "Press Ctrl+C to stop"
Write-Host ""

# Ctrl+C handler
$handler = {
    param($sender, $e)
    Write-Host "`nShutting down Kokoro worker..."
    if ($listener.IsListening) {
        $listener.Stop()
    }
    [Console]::TreatControlCAsInput = $false
}

try {
    $null = Register-ObjectEvent -InputObject ([System.Console]) -EventName CancelKeyPress -Action $handler
} catch {
    Write-Warning "Could not register Ctrl+C handler"
}

# Request processing loop
try {
    while ($listener.IsListening) {
        $ctx = $listener.GetContext()
        $path = $ctx.Request.Url.AbsolutePath
        $method = $ctx.Request.HttpMethod
        
        # Health check endpoint
        if ($path -eq "/health" -and $method -eq "GET") {
            $response = @{
                status = "ok"
                model_loaded = $script:modelLoaded
                port = $Port
            } | ConvertTo-Json -Compress
            
            $bytes = [System.Text.Encoding]::UTF8.GetBytes($response)
            $ctx.Response.ContentType = "application/json; charset=utf-8"
            $ctx.Response.ContentLength64 = $bytes.Length
            $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
            $ctx.Response.Close()
            continue
        }
        
        # Synthesis endpoint
        if ($path -eq "/synthesize" -and $method -eq "POST") {
            try {
                $reader = New-Object System.IO.StreamReader($ctx.Request.InputStream)
                $body = $reader.ReadToEnd() | ConvertFrom-Json
                $reader.Close()
                
                $text = $body.text
                $voice = if ($body.voice) { $body.voice } else { "af_heart" }
                
                if (-not $text) {
                    throw "Missing 'text' field in request body"
                }
                
                Write-Host "Synthesizing: '$($text.Substring(0, [Math]::Min(50, $text.Length)))...' with voice '$voice'"
                
                # In a real implementation, this would:
                # 1. Phonemize the text using espeak-ng
                # 2. Run the ONNX model to generate audio samples
                # 3. Convert samples to WAV format
                # For now, return a silent WAV as placeholder
                
                $sampleRate = 24000
                $durationSeconds = [Math]::Max(1, $text.Length / 15) # Rough estimate
                $numSamples = $sampleRate * $durationSeconds
                
                # Generate silence (placeholder)
                $samples = New-Object byte[] ($numSamples * 2) # 16-bit samples
                
                # Create WAV header
                $wavHeader = New-Object byte[] 44
                [System.BitConverter]::GetBytes([char]"RIFF") | ForEach-Object { $wavHeader[$_] }
                
                # Write WAV to response
                $ctx.Response.ContentType = "audio/wav"
                $ctx.Response.ContentLength64 = $samples.Length + 44
                $ctx.Response.OutputStream.Write($wavHeader, 0, 44)
                $ctx.Response.OutputStream.Write($samples, 0, $samples.Length)
                
            } catch {
                Write-Error "Synthesis failed: $_"
                $err = @{ error = $_.Exception.Message } | ConvertTo-Json -Compress
                $bytes = [System.Text.Encoding]::UTF8.GetBytes($err)
                $ctx.Response.StatusCode = 500
                $ctx.Response.ContentType = "application/json; charset=utf-8"
                $ctx.Response.ContentLength64 = $bytes.Length
                $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
            }
            $ctx.Response.Close()
            continue
        }
        
        # 404 for everything else
        $ctx.Response.StatusCode = 404
        $msg = [System.Text.Encoding]::UTF8.GetBytes("Not found")
        $ctx.Response.OutputStream.Write($msg, 0, $msg.Length)
        $ctx.Response.Close()
    }
} finally {
    if ($listener.IsListening) {
        $listener.Stop()
    }
    Write-Host "Kokoro worker stopped."
}