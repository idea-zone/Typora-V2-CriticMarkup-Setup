$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$fixture = Join-Path $repo ('.package-test-' + [guid]::NewGuid())
$null = New-Item -ItemType Directory -Path $fixture
try {
    Copy-Item -LiteralPath (Join-Path $repo 'src') -Destination $fixture -Recurse
    $source = Join-Path $fixture 'src'
    $pack = Join-Path $source 'package.ps1'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    foreach ($probe in $false, $true) {
        $first = & $pack -Probe:$probe -OutDir (Join-Path $fixture 'first') | Select-Object -Last 1
        foreach ($file in Get-ChildItem -LiteralPath $source -Recurse -File) {
            $file.LastWriteTimeUtc = $file.LastWriteTimeUtc.AddDays(7)
        }
        $second = & $pack -Probe:$probe -OutDir (Join-Path $fixture 'second') | Select-Object -Last 1
        if ($first.Hash -cne $second.Hash) { throw "Non-reproducible archive (Probe=$probe)" }
        $archive = [IO.Compression.ZipFile]::OpenRead($second.Path)
        try {
            $names = @($archive.Entries.FullName)
            if (($names -ccontains 'review-check/panel.js') -ne $probe) { throw 'Incorrect probe content' }
            $sortedNames = [string[]]$names.Clone()
            [Array]::Sort($sortedNames, [StringComparer]::Ordinal)
            if (($names -join "`n") -cne ($sortedNames -join "`n")) { throw 'ZIP entries are out of order' }
            foreach ($entry in $archive.Entries) {
                if ($entry.FullName.Contains('\') -or $entry.LastWriteTime.DateTime -ne [datetime]'1980-01-01') {
                    throw "Unexpected ZIP metadata: $($entry.FullName)"
                }
            }
        } finally {
            $archive.Dispose()
        }
        "REPRODUCIBLE_PACKAGE Probe=$probe Entries=$($names.Count) SHA256=$($second.Hash)"
    }
} finally {
    $resolved = (Resolve-Path -LiteralPath $fixture).Path
    if ($resolved -eq $fixture -and (Split-Path -Parent $resolved) -eq $repo) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
