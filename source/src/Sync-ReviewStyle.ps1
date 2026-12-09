param(
    [string] $ConfigRoot = (Join-Path $env:USERPROFILE '.config\Typora'),
    [string] $Stylesheet = (Join-Path $PSScriptRoot 'theme\criticmarkup-review.css'),
    [ValidateSet('Enable', 'Remove')]
    [string] $NativePanel,
    [switch] $RefreshEditorStyle,
    [switch] $Watch
)

$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
$utf8Bom = [Text.UTF8Encoding]::new($true, $true)
$settings = Join-Path $ConfigRoot 'settings.toml'
$themes = Join-Path $ConfigRoot 'Themes'
$userCss = Join-Path $themes 'user.css'
$extension = Join-Path $ConfigRoot 'Extensions\bug320.criticmarkup'
$tabIcon = Join-Path $extension 'views\icons\message-square-diff.svg'
$tabBegin = '/* BEGIN CriticMarkup approval tab icon */'
$tabEnd = '/* END CriticMarkup approval tab icon */'
$tabSelector = '.wb-detail-switch-btn[role="tab"][data-tab-drag="ext:bug320.criticmarkup:review"]:has(> svg.lucide-puzzle)'
$begin = '/* BEGIN CriticMarkup review styles */'
$end = '/* END CriticMarkup review styles */'
$escapedBegin = [regex]::Escape($begin)
$escapedEnd = [regex]::Escape($end)
$sectionPattern = '(?m)^\[extensions\.settings\."bug320\.criticmarkup"\][ \t]*\r?$\n(?<body>(?:(?!^\s*\[)[\s\S])*)'
$footnoteMediaPattern = '(?m)^@media (?:not )?all(?= \{ /\* CriticMarkup footnote comments \*/\r?$)'
if ($NativePanel -and ($Watch -or $RefreshEditorStyle)) { throw '-NativePanel cannot be combined with editor style options.' }
if ($RefreshEditorStyle -and $Watch) { throw '-RefreshEditorStyle is a one-time operation.' }
if (!$NativePanel) { $rules = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $Stylesheet).Path, $utf8).TrimEnd() }

function Get-RenderingMedia([string] $section, [string] $key) {
    $assignment = "(?m)^[ \t]*$key[ \t]*="
    $option = [regex]::Match($section, $assignment + '[ \t]*(?<value>true|false)[ \t]*(?:#[^\r\n]*)?\r?$')
    if (!$option.Success -and $section -match $assignment) { throw "Invalid $key value in settings.toml." }
    if ($option.Success -and $option.Groups['value'].Value -ceq 'false') { return 'not all' }
    return 'all'
}

function Get-EditorStyleUpdate([string] $content, [string] $nl, [string] $media, [string] $footnoteMedia) {
    $block = [regex]::Match($content, "(?ms)^$escapedBegin\r?\n(?<rules>.*?)^$escapedEnd(?=\r?$)")
    $markerCount = [regex]::Matches($content, "(?m)^(?:$escapedBegin|$escapedEnd)\r?$").Count
    if ($markerCount -ne 0 -and (!$block.Success -or $markerCount -ne 2)) { throw 'Ambiguous CriticMarkup markers in user.css.' }

    $updated = $content
    if ($block.Success) {
        $managed = $block.Groups['rules'].Value
        $switchLine = [regex]::Match($managed, '(?m)^@media (?:not )?all(?= \{\r?$)')
        if ($RefreshEditorStyle) {
            $add = $rules -replace '\r?\n', $nl
            $next = "@media $media {$nl$add$nl}$nl"
        } elseif ($switchLine.Success) {
            $next = $managed.Substring(0, $switchLine.Index) + "@media $media" + $managed.Substring($switchLine.Index + $switchLine.Length)
        } else {
            $next = "@media $media {$nl$managed}$nl"
        }
        $next = [regex]::Replace($next, $footnoteMediaPattern, "@media $footnoteMedia")
        $start = $block.Groups['rules'].Index
        $updated = $content.Substring(0, $start) + $next + $content.Substring($start + $managed.Length)
    } elseif ($media -eq 'all') {
        if ($content.Contains('counter-reset: criticmarkup-review')) { throw 'Unmarked CriticMarkup rules already exist in user.css.' }
        $add = [regex]::Replace($rules, $footnoteMediaPattern, "@media $footnoteMedia") -replace '\r?\n', $nl
        $separator = if ($content.Length -gt 0) { $nl + $nl } else { '' }
        $updated = $content + $separator + "$begin$nl@media $media {$nl$add$nl}$nl$end$nl"
    }
    # Typora beta2 falls back to a puzzle icon for unknown Detail View icons.
    if (Test-Path -LiteralPath $tabIcon -PathType Leaf) {
        $icon = [Convert]::ToBase64String([IO.File]::ReadAllBytes($tabIcon))
        $tabRules = @"
$tabBegin
$tabSelector > svg.lucide-puzzle { display: none; }
${tabSelector}::before {
  content: "";
  inline-size: 15px;
  block-size: 15px;
  flex: none;
  background-color: currentColor;
  mask: url("data:image/svg+xml;base64,$icon") center / contain no-repeat;
}
$tabEnd
"@ -replace '\r?\n', $nl
        $escapedTabBegin = [regex]::Escape($tabBegin)
        $escapedTabEnd = [regex]::Escape($tabEnd)
        $tabBlock = [regex]::Match($updated, "(?ms)^$escapedTabBegin\r?\n.*?^$escapedTabEnd(?=\r?$)")
        $tabMarkerCount = [regex]::Matches($updated, "(?m)^(?:$escapedTabBegin|$escapedTabEnd)\r?$").Count
        if ($tabMarkerCount -eq 0) {
            $separator = if ($updated.Length -gt 0) { $nl + $nl } else { '' }
            $updated += $separator + $tabRules + $nl
        } elseif ($tabMarkerCount -eq 2 -and $tabBlock.Success) {
            $updated = $updated.Substring(0, $tabBlock.Index) + $tabRules + $updated.Substring($tabBlock.Index + $tabBlock.Length)
        } else {
            throw 'Ambiguous CriticMarkup approval tab icon markers in user.css.'
        }
    }
    return $updated
}

function Get-NativePanelStyleUpdate([string] $content, [string] $nl) {
    $panelBegin = '/* BEGIN CriticMarkup native review panel */'
    $panelEnd = '/* END CriticMarkup native review panel */'
    $start = [regex]::Escape($panelBegin)
    $endMarker = [regex]::Escape($panelEnd)
    $block = [regex]::Match($content, "(?ms)^$start\r?\n.*?^$endMarker(?:\r?\n|\z)")
    $count = [regex]::Matches($content, "(?m)^(?:$start|$endMarker)\r?$").Count
    if ($count -ne 0 -and ($count -ne 2 -or !$block.Success)) {
        throw 'Ambiguous CriticMarkup native review panel markers in user.css.'
    }

    $replacement = ''
    if ($NativePanel -eq 'Enable') {
        $file = Join-Path $PSScriptRoot 'theme\criticmarkup-native-panel.css'
        $style = [IO.File]::ReadAllText($file, $utf8).TrimEnd() -replace '\r?\n', $nl
        $replacement = "$panelBegin$nl$style$nl$panelEnd$nl"
    }
    if ($block.Success) {
        return $content.Substring(0, $block.Index) + $replacement + $content.Substring($block.Index + $block.Length)
    }
    if (!$replacement) { return $content }
    $separator = if ($content -and !$content.EndsWith("`n")) { $nl } else { '' }
    return $content + $separator + $replacement
}

function Sync-ReviewStyle {
    if (!$NativePanel) {
        if (!(Test-Path -LiteralPath $settings -PathType Leaf)) { return }
        # The watcher is installed separately. Stop applying settings if the feature is uninstalled.
        if ($Watch) {
            $manifestPath = Join-Path $extension 'typora-extension.json'
            if (!(Test-Path -LiteralPath $manifestPath -PathType Leaf)) { return }
            $manifest = [IO.File]::ReadAllText($manifestPath, $utf8) | ConvertFrom-Json
            if (!$manifest.contributes.configuration.properties.PSObject.Properties['enhancedRenderingEnabled']) { return }
        }
        $config = [IO.File]::ReadAllText($settings, $utf8)
        $section = [regex]::Match($config, $sectionPattern).Groups['body'].Value
        $media = Get-RenderingMedia $section 'enhancedRenderingEnabled'
        $footnoteMedia = Get-RenderingMedia $section 'footnoteCommentsEnabled'
    }

    $exists = Test-Path -LiteralPath $userCss -PathType Leaf
    $original = [byte[]]::new(0)
    if ($exists) { $original = [IO.File]::ReadAllBytes($userCss) }
    $hasBom = $original.Length -ge 3 -and $original[0] -eq 239 -and $original[1] -eq 187 -and $original[2] -eq 191
    $offset = if ($hasBom) { 3 } else { 0 }
    $content = $utf8.GetString([byte[]]$original, $offset, $original.Length - $offset)
    $nl = if ($content.Contains("`r`n")) { "`r`n" } else { "`n" }
    $updated = if ($NativePanel) { Get-NativePanelStyleUpdate $content $nl } else { Get-EditorStyleUpdate $content $nl $media $footnoteMedia }
    if ($updated -ceq $content) { return }

    [void][IO.Directory]::CreateDirectory($themes)
    $temp = Join-Path $themes ('.criticmarkup-' + [guid]::NewGuid() + '.tmp')
    try {
        [IO.File]::WriteAllText($temp, $updated, $(if ($hasBom) { $utf8Bom } else { $utf8 }))
        if ($exists) {
            $latest = [IO.File]::ReadAllBytes($userCss)
            if ([Convert]::ToBase64String($original) -cne [Convert]::ToBase64String($latest)) { throw 'user.css changed during synchronization; retrying is safe.' }
            $backup = $temp + '.bak'
            [IO.File]::Replace($temp, $userCss, $backup)
            [IO.File]::Delete($backup)
        } else {
            [IO.File]::Move($temp, $userCss)
        }
    } finally {
        if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
    }
}

if (!$Watch) { Sync-ReviewStyle; exit }

$mutex = [Threading.Mutex]::new($false, 'Local\CriticMarkup-ReviewStyle-' + [Environment]::UserName)
$ownsMutex = $false
try {
    try { $ownsMutex = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $ownsMutex = $true }
    if (!$ownsMutex) { exit }
    $lastError = $null
    $log = Join-Path $env:LOCALAPPDATA 'CriticMarkup\style-sync.log'
    while ($true) {
        try { Sync-ReviewStyle; $problem = $null } catch { $problem = $_.Exception.Message }
        if ($problem -and $problem -ne $lastError) {
            Write-Warning $problem
            [void][IO.Directory]::CreateDirectory((Split-Path -Parent $log))
            [IO.File]::WriteAllText($log, "$(Get-Date -Format o) $problem", $utf8)
        }
        $lastError = $problem
        Start-Sleep -Milliseconds 1000
    }
} finally {
    if ($ownsMutex) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
