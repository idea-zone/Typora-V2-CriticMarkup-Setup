$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ('criticmarkup-style-test-' + [guid]::NewGuid())
$sync = Join-Path $PSScriptRoot '..\src\Sync-ReviewStyle.ps1'
$settings = Join-Path $root 'settings.toml'
$css = Join-Path $root 'Themes\user.css'
$encoding = [Text.UTF8Encoding]::new($true)
$begin = '/* BEGIN CriticMarkup review styles */'
$end = '/* END CriticMarkup review styles */'

function Save-Setting([string]$value, [string]$footnotes = '') {
    $content = "[extensions.settings.`"bug320.criticmarkup`"]`r`nenhancedRenderingEnabled = $value`r`n"
    if ($footnotes) { $content += "footnoteCommentsEnabled = $footnotes`r`n" }
    $content += "`r`n[extensions.settings.`"other.example`"]`r`nenhancedRenderingEnabled = false`r`nfootnoteCommentsEnabled = false`r`n"
    [IO.File]::WriteAllText($settings, $content, $encoding)
}
function Assert-Contains([string]$text, [string]$expected) {
    if (!$text.Contains($expected)) { throw "Missing $expected" }
}

[void][IO.Directory]::CreateDirectory($root)
try {
    Save-Setting 'false'
    & $sync -ConfigRoot $root
    if (Test-Path -LiteralPath $css) { throw 'Disabled setting created a stylesheet.' }

    Save-Setting 'true'
    & $sync -ConfigRoot $root
    $new = [IO.File]::ReadAllText($css)
    Assert-Contains $new '@media all {'
    Assert-Contains $new 'counter-reset: criticmarkup-review'
    if ($new -notmatch '\.md-critic-substitution:not\([^\r\n]+\)\s*\{\s*background-color:[^;]+;') {
        throw 'The substitution wrapper must include the badge and both text colors on a shared background.'
    }
    if ($new -notmatch '::before\s*\{\s*content:\s*counter\(criticmarkup-review\);\s*display:\s*inline-flex;\s*align-items:\s*center;\s*vertical-align:\s*middle;') {
        throw 'The installed review badge does not center its content and align with the text line.'
    }

    $prefix = ".custom-heading { color: teal; }`r`n"
    $suffix = "`r`n.custom-footer { color: navy; }`r`n"
    $old = $prefix + "$begin`r`n.example { color: red; }`r`n$end" + $suffix
    [IO.File]::WriteAllText($css, $old, $encoding)
    Save-Setting 'false'
    & $sync -ConfigRoot $root
    $disabled = [IO.File]::ReadAllText($css)
    $expected = $prefix + "$begin`r`n@media not all {`r`n.example { color: red; }`r`n}`r`n$end" + $suffix
    if ($disabled -cne $expected) { throw 'Existing CSS or CRLF was altered.' }
    if ([IO.File]::ReadAllBytes($css)[0] -ne 239) { throw 'UTF-8 BOM was lost.' }

    $hash = (Get-FileHash -LiteralPath $css).Hash
    & $sync -ConfigRoot $root
    if ((Get-FileHash -LiteralPath $css).Hash -ne $hash) { throw 'Repeated disable changed the file.' }

    Save-Setting 'true'
    & $sync -ConfigRoot $root
    if ([IO.File]::ReadAllText($css) -cne $expected.Replace('@media not all {', '@media all {')) { throw 'Enable changed more than the switch.' }

    Save-Setting 'false'
    & $sync -ConfigRoot $root
    $settingsWithoutDefault = "[extensions.settings.`"bug320.criticmarkup`"]`r`nautoOpenPanel = true`r`n[extensions.settings.`"other.example`"]`r`nenhancedRenderingEnabled = false`r`n"
    [IO.File]::WriteAllText($settings, $settingsWithoutDefault, $encoding)
    & $sync -ConfigRoot $root
    if ([IO.File]::ReadAllText($css) -cne $expected.Replace('@media not all {', '@media all {')) { throw 'An omitted default did not enable rendering.' }

    $sourceIcon = Join-Path $PSScriptRoot '..\src\extension\views\icons\message-square-diff.svg'
    $installedIcons = Join-Path $root 'Extensions\bug320.criticmarkup\views\icons'
    [void][IO.Directory]::CreateDirectory($installedIcons)
    Copy-Item -LiteralPath $sourceIcon -Destination $installedIcons
    Save-Setting 'false'
    & $sync -ConfigRoot $root
    $withIcon = [IO.File]::ReadAllText($css)
    $iconBlock = '/* BEGIN CriticMarkup approval tab icon */'
    if (!$withIcon.StartsWith($expected + "`r`n`r`n" + $iconBlock, [StringComparison]::Ordinal)) {
        throw 'The host icon must remain active outside the disabled review styles and preserve existing CSS.'
    }
    $selector = '.wb-detail-switch-btn[role="tab"][data-tab-drag="ext:bug320.criticmarkup:review"]:has(> svg.lucide-puzzle)'
    Assert-Contains $withIcon "$selector > svg.lucide-puzzle { display: none; }"
    Assert-Contains $withIcon "${selector}::before {"
    $encoded = [Convert]::ToBase64String([IO.File]::ReadAllBytes($sourceIcon))
    Assert-Contains $withIcon "data:image/svg+xml;base64,$encoded"
    & $sync -ConfigRoot $root
    if ([IO.File]::ReadAllText($css) -cne $withIcon) { throw 'Repeated sync changed the host icon CSS.' }

    $nativeBegin = '/* BEGIN CriticMarkup native review panel */'
    $nativeEnd = '/* END CriticMarkup native review panel */'
    $selector = '.wb-detail-tab-view[data-detail-tab="review"]'
    [IO.File]::WriteAllText($css, $withIcon + "`r`n", $encoding)
    $baseline = (Get-FileHash -LiteralPath $css).Hash
    & $sync -ConfigRoot $root -NativePanel Enable
    $native = [IO.File]::ReadAllText($css)
    if (!$native.StartsWith($withIcon + "`r`n$nativeBegin`r`n", [StringComparison]::Ordinal)) {
        throw 'Native panel installation modified an existing block or its line endings.'
    }
    $nativeBlock = $native.Substring($native.IndexOf($nativeBegin))
    Assert-Contains $nativeBlock "$selector .wb-review-row"
    Assert-Contains $nativeBlock "$selector .wb-review-row[data-kind=`"comment`"] > .wb-review-text,"
    Assert-Contains $nativeBlock "$selector .wb-review-row > .wb-review-comment::before"
    if ($nativeBlock -notmatch '\.wb-review-comment\s*\{[^}]*grid-row:\s*3;' -or
        $nativeBlock -notmatch '\.wb-review-comment\s*\{[^}]*white-space:\s*pre-wrap;') {
        throw 'Native attached comments must stay below the source text and wrap without losing line breaks.'
    }
    Assert-Contains $nativeBlock $nativeEnd
    if ($nativeBlock -match '(?m)^(?![^\r\n]*\[data-detail-tab="review"\])[^\s/][^\r\n]*\{') {
        throw 'A native review rule was not scoped to the built-in tab.'
    }
    & $sync -ConfigRoot $root -NativePanel Enable
    & $sync -ConfigRoot $root
    if ([IO.File]::ReadAllText($css) -cne $native) { throw 'Repeated or regular sync changed the native panel block.' }
    [IO.File]::WriteAllText($css, $native.Replace('grid-template-columns', 'old-grid-template-columns'), $encoding)
    & $sync -ConfigRoot $root -NativePanel Enable
    if ([IO.File]::ReadAllText($css) -cne $native) { throw 'Reapplying the native style did not update its existing block.' }
    & $sync -ConfigRoot $root -NativePanel Remove
    if ((Get-FileHash -LiteralPath $css).Hash -ne $baseline) { throw 'Removing the native style failed to restore the previous bytes.' }

    & $sync -ConfigRoot $root -NativePanel Enable
    $beforeRefresh = [IO.File]::ReadAllText($css)
    $editorBlock = '(?ms)(?<=^' + [regex]::Escape($begin) + '\r\n).*?(?=^' + [regex]::Escape($end) + ')'
    & $sync -ConfigRoot $root -RefreshEditorStyle
    $refreshed = [IO.File]::ReadAllText($css)
    if ([regex]::Replace($refreshed, $editorBlock, '') -cne [regex]::Replace($beforeRefresh, $editorBlock, '')) {
        throw 'Refreshing the editor stylesheet modified CSS outside its markers.'
    }
    $editorRules = [regex]::Match($refreshed, $editorBlock).Value
    Assert-Contains $editorRules '@media not all {'
    $continuation = ':where(:is(.md-critic-highlight, .md-critic-comment):not(del.md-del *)) + .md-critic-comment'
    Assert-Contains $editorRules "${continuation}:not(.md-critic *) {`r`n  counter-increment: none;"
    $bubble = [char]::ConvertFromUtf32(0x1F4AC)
    Assert-Contains $editorRules "${continuation}:not(.md-critic *, .md-expand, .md-expand *)::before {`r`n  content: `"$bubble`";"
    & $sync -ConfigRoot $root -RefreshEditorStyle
    if ([IO.File]::ReadAllText($css) -cne $refreshed) { throw 'Repeating the editor stylesheet refresh changed its contents.' }

    $footnoteOn = '@media all { /* CriticMarkup footnote comments */'
    $footnoteOff = '@media not all { /* CriticMarkup footnote comments */'
    Assert-Contains $editorRules $footnoteOn
    Save-Setting 'false' 'false'
    & $sync -ConfigRoot $root
    if ([IO.File]::ReadAllText($css) -cne $refreshed.Replace($footnoteOn, $footnoteOff)) {
        throw 'Footnote opt-out changed CSS outside its own switch.'
    }
    Save-Setting 'true' 'false'
    & $sync -ConfigRoot $root
    $withFootnotesOff = $refreshed.Replace('@media not all {', '@media all {').Replace($footnoteOn, $footnoteOff)
    if ([IO.File]::ReadAllText($css) -cne $withFootnotesOff) { throw 'Enabling rendering also enabled footnotes.' }
    Save-Setting 'true' 'true'
    & $sync -ConfigRoot $root
    if ([IO.File]::ReadAllText($css) -cne $withFootnotesOff.Replace($footnoteOff, $footnoteOn)) {
        throw 'Re-enabling footnotes changed CSS outside its own switch.'
    }

    $badNative = "$nativeBegin`n$nativeBegin`n$nativeEnd`n"
    [IO.File]::WriteAllText($css, $badNative, $encoding)
    $rejected = $false
    try { & $sync -ConfigRoot $root -NativePanel Enable } catch { $rejected = $_.Exception.Message -match 'Ambiguous CriticMarkup native review panel markers' }
    if (!$rejected -or [IO.File]::ReadAllText($css) -cne $badNative) { throw 'Malformed native markers did not fail closed.' }

    $broken = "$begin`n$begin`n$end`n"
    [IO.File]::WriteAllText($css, $broken, $encoding)
    $rejected = $false
    try { & $sync -ConfigRoot $root } catch { $rejected = $_.Exception.Message -match 'Ambiguous CriticMarkup markers' }
    if (!$rejected -or [IO.File]::ReadAllText($css) -cne $broken) { throw 'Malformed markers did not fail closed.' }
    'REVIEW_STYLE_SYNC_OK'
} finally {
    $target = (Resolve-Path -LiteralPath $root).Path
    if ($target -cne $root) { throw 'Unexpected test cleanup directory.' }
    Remove-Item -LiteralPath $target -Recurse -Force
}
