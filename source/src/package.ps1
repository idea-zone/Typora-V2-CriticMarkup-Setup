param(
    [switch] $Probe,
    [string] $OutDir
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$sourceDir = Join-Path $PSScriptRoot $(if ($Probe) { 'probe' } else { 'extension' })
$manifestText = [System.IO.File]::ReadAllText(
    (Join-Path $sourceDir 'typora-extension.json'),
    (New-Object System.Text.UTF8Encoding($false))
)
$manifest = $manifestText | ConvertFrom-Json
$distDir = if ($OutDir) { [System.IO.Path]::GetFullPath($OutDir) } else { Join-Path (Split-Path -Parent $PSScriptRoot) 'dist' }
$output = Join-Path $distDir "$($manifest.id)-$($manifest.version).typora-extension"
$temporary = Join-Path $distDir "$([guid]::NewGuid()).zip"

$documentAccess = if ($Probe) { 'read' } else { 'write' }
if ($manifest.permissions.document -ne $documentAccess -or @($manifest.permissions.PSObject.Properties).Count -ne 1) {
    throw "Expected only document access ($documentAccess)."
}

if (-not $Probe) {
    foreach ($required in @('LICENSE', 'THIRD_PARTY_NOTICES.md')) {
        if (-not (Test-Path -LiteralPath (Join-Path $sourceDir $required))) {
            throw "Missing required legal file in extension: $required"
        }
    }
}

function Add-PackageFiles($files, [string] $root, [string] $prefix = '') {
    $root = [IO.Path]::GetFullPath($root).TrimEnd('\', '/')
    foreach ($file in [IO.Directory]::EnumerateFiles($root, '*', [IO.SearchOption]::AllDirectories)) {
        $entryName = $prefix + $file.Substring($root.Length + 1).Replace('\', '/')
        $files.Add($entryName, $file)
    }
}

$files = [Collections.Generic.SortedDictionary[string,string]]::new([StringComparer]::Ordinal)
Add-PackageFiles $files $sourceDir
if ($Probe) {
    Add-PackageFiles $files (Join-Path $PSScriptRoot 'extension/views') 'review-check/'
} else {
    $files.Add('theme/criticmarkup-review.css', (Join-Path $PSScriptRoot 'theme/criticmarkup-review.css'))
    $files.Add('theme/criticmarkup-native-panel.css', (Join-Path $PSScriptRoot 'theme/criticmarkup-native-panel.css'))
}

New-Item -ItemType Directory -Path $distDir -Force | Out-Null
try {
    $archive = [IO.Compression.ZipFile]::Open($temporary, [IO.Compression.ZipArchiveMode]::Create)
    try {
        # Set the ZIP timestamp before opening the entry stream in Create mode.
        $entryTime = [DateTimeOffset]::new(1980, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
        foreach ($file in $files.GetEnumerator()) {
            $entry = $archive.CreateEntry($file.Key, [IO.Compression.CompressionLevel]::Optimal)
            $entry.LastWriteTime = $entryTime
            $sourceStream = [IO.File]::OpenRead($file.Value)
            try {
                $entryStream = $entry.Open()
                try {
                    $sourceStream.CopyTo($entryStream)
                } finally {
                    $entryStream.Dispose()
                }
            } finally {
                $sourceStream.Dispose()
            }
        }
    } finally {
        $archive.Dispose()
    }
    $archive = [IO.Compression.ZipFile]::OpenRead($temporary)
    try {
        $entries = @($archive.Entries.FullName | ForEach-Object { $_.Replace('\', '/') })
        if ($entries -cnotcontains 'typora-extension.json') {
            throw 'Expected typora-extension.json at the archive root.'
        }
        foreach ($view in $manifest.contributes.detailViews) {
            if ($entries -cnotcontains $view.entry) {
                throw "Missing detail view entry: $($view.entry)"
            }
        }
        foreach ($script in @($manifest.main, $manifest.background)) {
            if ($script -and $entries -cnotcontains $script) { throw "Missing worker entry: $script" }
        }
        $entries | Sort-Object | Write-Output
    } finally {
        $archive.Dispose()
    }
    if ([System.IO.File]::Exists($output)) { [System.IO.File]::Delete($output) }
    [System.IO.File]::Move($temporary, $output)
    Get-FileHash -Algorithm SHA256 -LiteralPath $output
} finally {
    if (Test-Path -LiteralPath $temporary) {
        Remove-Item -LiteralPath $temporary
    }
}
