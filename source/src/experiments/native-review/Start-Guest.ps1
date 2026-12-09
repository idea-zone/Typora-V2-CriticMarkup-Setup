$ErrorActionPreference = 'Stop'
$inputRoot = 'C:\PrototypeInput'
$result = 'C:\PrototypeResults\launch.txt'
try {
    $local = Join-Path $env:LOCALAPPDATA 'CriticMarkup-NativeReview-Prototype'
    New-Item -ItemType Directory -Path $local | Out-Null
    Copy-Item -LiteralPath (Join-Path $inputRoot 'Typora') -Destination $local -Recurse
    $fixture = Join-Path $local 'review-fixture.md'
    Copy-Item -LiteralPath (Join-Path $inputRoot 'review-fixture.md') -Destination $fixture
    $exe = Join-Path $local 'Typora\Typora.exe'
    $p = Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) -ArgumentList ('"' + $fixture + '"') -PassThru
    $deadline = (Get-Date).AddSeconds(35)
    do {
        Start-Sleep -Milliseconds 500
        $p.Refresh()
        if ($p.HasExited) { throw ('Typora process exited with code ' + $p.ExitCode) }
    } until ($p.MainWindowHandle -ne 0 -or (Get-Date) -ge $deadline)
    if ($p.MainWindowHandle -eq 0) { throw 'Typora did not create a window within 35 seconds.' }
    ('WINDOW_CREATED PID={0} TITLE={1}' -f $p.Id, $p.MainWindowTitle) | Set-Content -LiteralPath $result -Encoding UTF8
} catch {
    ('START_FAILED ' + $_.Exception.Message) | Set-Content -LiteralPath $result -Encoding UTF8
    throw
}
