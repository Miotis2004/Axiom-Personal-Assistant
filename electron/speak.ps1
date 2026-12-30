$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$synthesizer = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
    $synthesizer.SetOutputToDefaultAudioDevice()
    $synthesizer.Speak([Console]::In.ReadToEnd())
} finally {
    $synthesizer.Dispose()
}
