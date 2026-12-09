$ErrorActionPreference = 'Stop'
$startup = [Environment]::GetFolderPath([Environment+SpecialFolder]::Startup)
$powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$destination = Join-Path $env:LOCALAPPDATA 'CriticMarkup\style-sync'
$shortcutPath = Join-Path $startup 'CriticMarkup Style Sync.lnk'
[void][IO.Directory]::CreateDirectory($destination)

Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Sync-ReviewStyle.ps1') -Destination $destination -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'theme\criticmarkup-review.css') -Destination $destination -Force
$helper = Join-Path $destination 'Sync-ReviewStyle.ps1'
$style = Join-Path $destination 'criticmarkup-review.css'
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + $helper + '" -Stylesheet "' + $style + '" -Watch'

$wsh = New-Object -ComObject WScript.Shell
$link = $wsh.CreateShortcut($shortcutPath)
$link.TargetPath = $powerShell
$link.Arguments = $arguments
$link.WorkingDirectory = $destination
$link.Description = 'Sync CriticMarkup rendering settings to Typora user.css'
$link.Save()
# Refresh immediately, then replace this user's watcher so it loads the new switches.
& $helper -Stylesheet $style -RefreshEditorStyle
$watchCommand = [regex]::Escape('-File "' + $helper + '" -Stylesheet "' + $style + '" -Watch') + '\s*$'
$sessionId = (Get-Process -Id $PID).SessionId
Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
    Where-Object { $_.SessionId -eq $sessionId -and $_.ExecutablePath -eq $powerShell -and $_.CommandLine -match $watchCommand } |
    ForEach-Object {
        $watcher = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
        if ($watcher -and !$watcher.HasExited) {
            $watcher.Kill()
            if (!$watcher.WaitForExit(5000)) { throw 'The previous CriticMarkup watcher did not exit.' }
        }
    }
Start-Process -FilePath $powerShell -ArgumentList $arguments -WindowStyle Hidden
Get-Item -LiteralPath $shortcutPath
