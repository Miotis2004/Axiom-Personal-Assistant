$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Send-Event($kind, $text) {
    [Console]::WriteLine((@{ kind = $kind; text = $text } | ConvertTo-Json -Compress))
}

$recognizer = $null
try {
    Add-Type -AssemblyName System.Speech
    $installed = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
    $english = $installed | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq 'en' } | Select-Object -First 1
    if (!$english) { throw 'Install an English Windows speech recognition language before enabling listening.' }

    $recognizer = [System.Speech.Recognition.SpeechRecognitionEngine]::new($english)
    $recognizer.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
    $recognizer.SetInputToDefaultAudioDevice()
    Send-Event ready ''
    while ($true) {
        $result = $recognizer.Recognize([TimeSpan]::FromSeconds(3))
        if ($result -and $result.Text) { Send-Event result $result.Text }
    }
} catch {
    Send-Event error $_.Exception.Message
    exit 1
} finally {
    if ($recognizer) { $recognizer.Dispose() }
}
