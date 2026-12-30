# AXIOM static server — serves this folder on http://localhost:8123
# Usage:  pwsh -File serve.ps1   (then open http://localhost:8123)
param([int]$Port = 8123)

$root = $PSScriptRoot

# Strata LLM backend configuration (loopback-only proxy)
$StrataBase = if ($env:AXIOM_STRATA_URL) { $env:AXIOM_STRATA_URL } else { "http://127.0.0.1:47831/v1" }
$StrataKey  = $env:AXIOM_STRATA_KEY   # optional; never logged

# Kokoro TTS worker configuration (loopback-only)
$KokoroBase = if ($env:AXIOM_KOKORO_URL) { $env:AXIOM_KOKORO_URL } else { "http://127.0.0.1:8124" }

# Ctrl+C handler: stop the listener and exit cleanly.
$script:listener = $null
$handler = {
    param($sender, $e)
    if ($script:listener -and $script:listener.IsListening) {
        Write-Host "`nShutting down AXIOM server..."
        $script:listener.Stop()
        [Console]::TreatControlCAsInput = $false  # reset before exit
    }
}

try {
    $null = Register-ObjectEvent -InputObject ([System.Console]) -EventName CancelKeyPress -Action $handler -MessageData "AXIOM"
} catch {
    Write-Warning "Could not register Ctrl+C handler; the server may need manual termination."
}

$script:listener = [System.Net.HttpListener]::new()
$script:listener.Prefixes.Add("http://localhost:$Port/")
$script:listener.Start()
Write-Host "AXIOM serving $root at http://localhost:$Port/  (Ctrl+C to stop)"
Write-Host "Strata backend: $StrataBase"

$mime = @{
  ".html" = "text/html; charset=utf-8"
  ".css"  = "text/css; charset=utf-8"
  ".js"   = "text/javascript; charset=utf-8"
  ".png"  = "image/png"
  ".svg"  = "image/svg+xml"
  ".ico"  = "image/x-icon"
}

try {
  while ($script:listener.IsListening) {
    $ctx = $script:listener.GetContext()
    $path = $ctx.Request.Url.AbsolutePath

    # --- API routes (loopback-only proxy to Strata) ---
    if ($path -eq "/api/models") {
      # Proxy GET /v1/models
      try {
        $headers = @{ "User-Agent" = "AXIOM/1.0" }
        if ($StrataKey) { $headers["Authorization"] = "Bearer $StrataKey" }
        $resp = Invoke-RestMethod -Uri "$StrataBase/models" -Headers $headers -TimeoutSec 10
        $json = $resp | ConvertTo-Json -Depth 10 -Compress
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
        $ctx.Response.ContentType = "application/json; charset=utf-8"
        $ctx.Response.ContentLength64 = $bytes.Length
        $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
      } catch {
        $err = @{ error = "Could not reach Strata: $($_.Exception.Message)" } | ConvertTo-Json -Compress
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($err)
        $ctx.Response.StatusCode = 502
        $ctx.Response.ContentType = "application/json; charset=utf-8"
        $ctx.Response.ContentLength64 = $bytes.Length
        $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
      }
      $ctx.Response.Close(); continue
    }

    if ($path -eq "/api/chat" -and $ctx.Request.HttpMethod -eq "POST") {
      # Proxy POST /v1/chat/completions
      try {
        $reader = New-Object System.IO.StreamReader($ctx.Request.InputStream)
        $body = $reader.ReadToEnd()
        $reader.Close()

        $headers = @{ "Content-Type" = "application/json"; "User-Agent" = "AXIOM/1.0" }
        if ($StrataKey) { $headers["Authorization"] = "Bearer $StrataKey" }
        $resp = Invoke-RestMethod -Uri "$StrataBase/chat/completions" -Method Post -Body $body -Headers $headers -TimeoutSec 60
        $json = $resp | ConvertTo-Json -Depth 10 -Compress
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
        $ctx.Response.ContentType = "application/json; charset=utf-8"
        $ctx.Response.ContentLength64 = $bytes.Length
        $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
      } catch {
        $err = @{ error = "Strata request failed: $($_.Exception.Message)" } | ConvertTo-Json -Compress
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($err)
        $ctx.Response.StatusCode = 502
        $ctx.Response.ContentType = "application/json; charset=utf-8"
        $ctx.Response.ContentLength64 = $bytes.Length
        $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
      }
      $ctx.Response.Close(); continue
    }

    # --- Kokoro TTS proxy (loopback-only to kokoro-worker) ---
    if ($path -eq "/api/tts" -and $ctx.Request.HttpMethod -eq "POST") {
      try {
        $reader = New-Object System.IO.StreamReader($ctx.Request.InputStream)
        $body = $reader.ReadToEnd() | ConvertFrom-Json
        $reader.Close()

        $text = $body.text
        $voice = if ($body.voice) { $body.voice } else { "af_heart" }

        if (-not $text) {
          throw "Missing 'text' field in request body"
        }

        # Forward to Kokoro worker
        $headers = @{ "Content-Type" = "application/json"; "User-Agent" = "AXIOM/1.0" }
        $payload = @{ text = $text; voice = $voice } | ConvertTo-Json -Compress

        $resp = Invoke-RestMethod -Uri "$KokoroBase/synthesize" -Method Post -Body $payload -Headers $headers -TimeoutSec 30 -ContentType "application/json"
        
        # Return audio stream directly from Kokoro
        $ctx.Response.ContentType = "audio/wav"
        $ctx.Response.ContentLength64 = $resp.Length
        $ctx.Response.OutputStream.Write($resp, 0, $resp.Length)

      } catch {
        $err = @{ error = "Kokoro TTS failed: $($_.Exception.Message)" } | ConvertTo-Json -Compress
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($err)
        $ctx.Response.StatusCode = 502
        $ctx.Response.ContentType = "application/json; charset=utf-8"
        $ctx.Response.ContentLength64 = $bytes.Length
        $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
      }
      $ctx.Response.Close(); continue
    }

    # --- Kokoro health check ---
    if ($path -eq "/api/tts/health" -and $ctx.Request.HttpMethod -eq "GET") {
      try {
        $resp = Invoke-RestMethod -Uri "$KokoroBase/health" -Method Get -TimeoutSec 5
        $json = $resp | ConvertTo-Json -Compress
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
        $ctx.Response.ContentType = "application/json; charset=utf-8"
        $ctx.Response.ContentLength64 = $bytes.Length
        $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
      } catch {
        $err = @{ status = "unavailable"; error = $_.Exception.Message } | ConvertTo-Json -Compress
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($err)
        $ctx.Response.StatusCode = 503
        $ctx.Response.ContentType = "application/json; charset=utf-8"
        $ctx.Response.ContentLength64 = $bytes.Length
        $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
      }
      $ctx.Response.Close(); continue
    }

    # --- Static file serving ---
    if ($path -eq "/") { $path = "/index.html" }
    $file = Join-Path $root ($path -replace "[/\\]", "\").TrimStart("\")

    # Path traversal guard: resolved file must stay inside $root.
    $full = [System.IO.Path]::GetFullPath($file)
    if (-not $full.StartsWith([System.IO.Path]::GetFullPath($root))) {
      $ctx.Response.StatusCode = 403; $ctx.Response.Close(); continue
    }

    if (Test-Path $full -PathType Leaf) {
      $ext = [System.IO.Path]::GetExtension($full).ToLower()
      $ctx.Response.ContentType = if ($mime.ContainsKey($ext)) { $mime[$ext] } else { "application/octet-stream" }
      $bytes = [System.IO.File]::ReadAllBytes($full)
      $ctx.Response.ContentLength64 = $bytes.Length
      $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
    } else {
      $ctx.Response.StatusCode = 404
      $msg = [System.Text.Encoding]::UTF8.GetBytes("404 not found")
      $ctx.Response.OutputStream.Write($msg, 0, $msg.Length)
    }
    $ctx.Response.Close()
  }
} finally {
  $script:listener.Stop()
  Write-Host "AXIOM server stopped."
}