param([ValidateSet('accept', 'reject')][string]$Bulk = 'accept', [ValidateSet('modify', 'mark')][string]$Mode = 'modify', [switch]$CheckHistory, [switch]$SourceMode, [switch]$SaveOnly)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$exe = 'D:\P04Archive\aSoft\TyporaV2\Typora.exe'
$cli = Join-Path (Split-Path $exe) 'typora.cmd'
$artifactDir = Join-Path $PSScriptRoot '..\dist-host'
$fixture = Join-Path (Resolve-Path $artifactDir).Path ('resolution-smoke-' + [guid]::NewGuid().ToString('N') + '.md')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'fixtures\typora-resolution-modes.md') -Destination $fixture
$beforeHash = (Get-FileHash -LiteralPath $fixture).Hash
$el = [Windows.Automation.AutomationElement]
$scope = [Windows.Automation.TreeScope]::Descendants
$buttonType = [Windows.Automation.ControlType]::Button
$invoke = [Windows.Automation.InvokePattern]::Pattern

# Derive localized labels from code points so Windows PowerShell can run this UTF-8 script without a BOM.
function U([int[]]$points) { -join ($points | ForEach-Object { [char]$_ }) }
function Find($root, [string]$label) {
    $condition = [Windows.Automation.AndCondition]::new(
        [Windows.Automation.PropertyCondition]::new($el::NameProperty, $label),
        [Windows.Automation.PropertyCondition]::new($el::ControlTypeProperty, $buttonType))
    $root.FindFirst($scope, $condition)
}
function Read-Source {
    $value = (& $cli read $fixture) -join "`n"
    if ($LASTEXITCODE -ne 0) { throw 'Cannot read the active fixture.' }
    $value
}
function Wait-Source([string]$expected) {
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 300
        $actual = Read-Source
        if ($actual.TrimEnd("`n", "`r") -ceq $expected.TrimEnd("`n", "`r")) { return }
    }
    throw "Unexpected Markdown after Typora action.`nActual:`n$actual`nExpected:`n$expected"
}
function Click($root, [string]$label) {
    for ($attempt = 0; $attempt -lt 15; $attempt++) {
        $button = Find $root $label
        if ($button -and $button.Current.IsEnabled) { break }
        Start-Sleep -Milliseconds 200
    }
    if (!$button -or !$button.Current.IsEnabled) { throw "Action unavailable: $label" }
    $pattern = $null
    if ($button.TryGetCurrentPattern($invoke, [ref]$pattern)) { $pattern.Invoke(); return }
    if ($button.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) { $pattern.Toggle(); return }
    throw "Action supports neither Invoke nor Toggle: $label"
}

& $cli open $fixture
if ($LASTEXITCODE -ne 0) { throw 'Could not open fixture in Typora.' }
Start-Sleep -Seconds 2
$acceptAll = U 20840,37096,25509,21463
$rejectAll = U 20840,37096,25298,32477
$selected = if ($Bulk -eq 'accept') { $acceptAll } else { $rejectAll }
$root = $null
foreach ($p in Get-Process Typora | Where-Object { $_.Path -eq $exe -and $_.MainWindowHandle -ne 0 }) {
    $candidate = $el::FromHandle($p.MainWindowHandle)
    $fixtures = $candidate.FindAll($scope,[Windows.Automation.Condition]::TrueCondition)
    if (($fixtures | Where-Object { $_.Current.Name -like ('*' + [IO.Path]::GetFileNameWithoutExtension($fixture) + '*') } | Select-Object -First 1) -and (Find $candidate $selected)) {
        $root = $candidate
        break
    }
}
if (!$root) { throw 'The review panel for the disposable fixture is unavailable.' }
$before = Read-Source
$start = $before.IndexOf('{++')
$end = $before.IndexOf('++}', $start) + 3
$firstText = $before.Substring($start + 3, $end - $start - 6)
$single = $before.Substring(0,$start) + $firstText + $before.Substring($end)
$singleLabel = (U 25509,21463,31532) + ' 1 ' + (U 39033,20462,35746)
Click $root $singleLabel
Wait-Source $single
'TYPORA_SINGLE_MATCH'

$handled = U 24050,22788,29702
$defaultList = $root.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) | Where-Object {
    $_.Current.ControlType -eq [Windows.Automation.ControlType]::ListItem
}
$handledText = U 25298,32477,20869,23481
if ($defaultList | Where-Object { $_.Current.Name.Contains($handledText) }) { throw 'Handled mark appeared in the pending cards.' }
Click $root $handled
Start-Sleep -Milliseconds 400
$handledList = $root.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) | Where-Object {
    $_.Current.ControlType -eq [Windows.Automation.ControlType]::ListItem -and $_.Current.Name.Contains($handledText)
}
if (!$handledList) { throw 'Handled view did not show the retained history.' }
Click $root (U 20840,37096)
'TYPORA_HANDLED_FILTER_OK'

$env:CRITICMARKUP_SMOKE_SOURCE = $single
$env:CRITICMARKUP_SMOKE_BULK = $Bulk
$env:CRITICMARKUP_SMOKE_MODE = $Mode
$oracle = @'
import {indexDocument} from './src/extension/views/review-index.js';
import {tokensFromItems} from './src/extension/views/tokens.js';
import {planBulkAccept} from './src/extension/views/transaction.js';
const source = process.env.CRITICMARKUP_SMOKE_SOURCE;
const blocks = source.split(/\n\n/u).map((source, i) => ({source, blockId: String(i), kind: 'paragraph'}));
const index = indexDocument({documentSession: 1, revision: 1, blocks});
const decision = process.env.CRITICMARKUP_SMOKE_BULK;
const mode = process.env.CRITICMARKUP_SMOKE_MODE;
const expected = blocks.map(block => planBulkAccept(block.source, tokensFromItems(block.source,
  index.items.filter(item => item.anchor.range.blockId === block.blockId)), mode, decision).intended).join('\n\n');
process.stdout.write(Buffer.from(expected, 'utf8').toString('base64'));
'@
$expectedBase64 = $oracle | node --input-type=module
$expected = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($expectedBase64))
if ($LASTEXITCODE -ne 0) { throw 'Companion expected-source calculation failed.' }
function Invoke-Bulk {
    Click $root $selected
    Start-Sleep -Milliseconds 500
    Click $root ((U 30830,35748) + $selected)
    Wait-Source $expected
    if ((Get-FileHash -LiteralPath $fixture).Hash -ne $beforeHash) { throw 'Source file changed before saving.' }
    "TYPORA_BULK_MATCH $Mode $Bulk"
}
if (!$CheckHistory) { Invoke-Bulk }
if ($CheckHistory) {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
public static class ResolutionHistoryDesktop {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr z, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint type);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
}
'@
    [void][ResolutionHistoryDesktop]::SetProcessDpiAwarenessContext([IntPtr](-4))
    $handle = $p.MainWindowHandle
    $label = [IO.Path]::GetFileName($fixture)
    $heading = ([IO.File]::ReadAllLines($fixture)[0]).Substring(2)
    function Find-Tab {
        $root.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) | Where-Object {
            $_.Current.ControlType -eq [Windows.Automation.ControlType]::TabItem -and $_.Current.Name.StartsWith($label)
        } | Select-Object -First 1
    }
    function Send-ToFixture([string]$keys) {
        $tab = Find-Tab
        if ([ResolutionHistoryDesktop]::GetForegroundWindow() -ne $handle -or !$tab -or
            !$tab.GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected) {
            throw 'The disposable fixture is no longer in focus.'
        }
        [Windows.Forms.SendKeys]::SendWait($keys)
    }
    try {
        [void][ResolutionHistoryDesktop]::SetWindowPos($handle,[IntPtr](-1),0,0,0,0,0x53)
        $title = $root.FindFirst($scope, [Windows.Automation.PropertyCondition]::new($el::NameProperty,$heading))
        $rect = $title.Current.BoundingRectangle
        if ($rect.IsEmpty) { throw 'Fixture heading cannot be clicked.' }
        $point = [Drawing.Point]::new([int]($rect.Left + 12), [int]($rect.Top + $rect.Height / 2))
        if ([ResolutionHistoryDesktop]::GetAncestor([ResolutionHistoryDesktop]::WindowFromPoint($point),2) -ne $handle) {
            throw 'The fixture is covered.'
        }
        [void][ResolutionHistoryDesktop]::SetCursorPos($point.X,$point.Y)
        [ResolutionHistoryDesktop]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
        [ResolutionHistoryDesktop]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
        if ($SourceMode) {
            Send-ToFixture '^/'
            Start-Sleep -Milliseconds 800
        }
        Invoke-Bulk
        if (!$SaveOnly) {
            Send-ToFixture '^z'
            Wait-Source $single
            Send-ToFixture '^y'
            Wait-Source $expected
            'TYPORA_BULK_UNDO_REDO_OK'
        }
        Send-ToFixture '^s'
        Start-Sleep -Milliseconds 600
        if ([IO.File]::ReadAllText($fixture).Replace("`r`n","`n").TrimEnd("`n") -cne $expected.TrimEnd("`n")) {
            throw 'Saved source differs from the editor.'
        }
        Send-ToFixture '^w'
    } finally {
        [void][ResolutionHistoryDesktop]::SetWindowPos($handle,[IntPtr](-2),0,0,0,0,0x13)
    }
    Start-Sleep -Milliseconds 500
    if (Find-Tab) { throw 'The saved fixture did not close.' }
    & $cli open $fixture
    if ($LASTEXITCODE -ne 0) { throw 'Could not reopen saved fixture.' }
    Wait-Source $expected
    'TYPORA_SAVE_REOPEN_OK'
}
"Disposable fixture: $fixture"
