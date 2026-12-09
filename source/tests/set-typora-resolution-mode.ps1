param([ValidateSet('modify', 'mark')][string]$Mode)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
public static class ResolutionModeDesktop {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr z, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint type);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
}
'@
[void][ResolutionModeDesktop]::SetProcessDpiAwarenessContext([IntPtr](-4))
$exe = 'D:\P04Archive\aSoft\TyporaV2\Typora.exe'
$package = (Resolve-Path (Join-Path $PSScriptRoot '..\dist-host\resolution-1.1.23\bug320.criticmarkup-1.1.23.typora-extension')).Path
$el = [Windows.Automation.AutomationElement]
$desc = [Windows.Automation.TreeScope]::Descendants
$invoke = [Windows.Automation.InvokePattern]::Pattern
$button = [Windows.Automation.ControlType]::Button
function U([int[]]$points) { -join ($points | ForEach-Object { [char]$_ }) }
function Nodes($root) { $root.FindAll($desc,[Windows.Automation.Condition]::TrueCondition) }
function Find($root, [string]$label, $type) {
    Nodes $root | Where-Object { $_.Current.Name -ceq $label -and $_.Current.ControlType -eq $type -and !$_.Current.IsOffscreen } | Select-Object -First 1
}
function Click-Node($node, $processId) {
    if (!$node) { throw 'Target control is missing.' }
    $rect = $node.Current.BoundingRectangle
    if ($rect.IsEmpty) { throw 'Target control has no visible bounds.' }
    $point = [Drawing.Point]::new([int]($rect.X+$rect.Width/2), [int]($rect.Y+$rect.Height/2))
    $hit = [ResolutionModeDesktop]::WindowFromPoint($point)
    [uint32]$hitProcessId = 0
    [void][ResolutionModeDesktop]::GetWindowThreadProcessId([ResolutionModeDesktop]::GetAncestor($hit,2), [ref]$hitProcessId)
    if ($hitProcessId -ne $processId) { throw 'Another application covers the control.' }
    [void][ResolutionModeDesktop]::SetCursorPos($point.X,$point.Y)
    [ResolutionModeDesktop]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
    [ResolutionModeDesktop]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
}
$optionsLabel = 'CriticMarkup ' + (U 36873,39033)
$modeLabel = U 25509,21463,19982,25298,32477,25928,26524
$saveLabel = U 20445,23384
$cancelLabel = U 21462,28040
$choiceLabel = if ($Mode -eq 'mark') { U 26631,35760 } else { U 20462,25913 }
Start-Process -FilePath $exe -WorkingDirectory (Split-Path $exe) -ArgumentList ('"' + $package + '"')
Start-Sleep -Seconds 2
$root = $null
foreach ($p in Get-Process Typora | Where-Object { $_.Path -eq $exe -and $_.MainWindowHandle -ne 0 }) {
    $r = $el::FromHandle($p.MainWindowHandle)
    if (Find $r $optionsLabel $button) { $root = $r; break }
}
if (!$root) { throw 'Typora extension settings unavailable.' }
$handle = $p.MainWindowHandle
$cancel = Find $root $cancelLabel $button
if ($cancel) { $cancel.GetCurrentPattern($invoke).Invoke(); Start-Sleep -Milliseconds 400 }
(Find $root $optionsLabel $button).GetCurrentPattern($invoke).Invoke()
Start-Sleep -Milliseconds 400
try {
    [void][ResolutionModeDesktop]::SetWindowPos($handle,[IntPtr](-1),0,0,0,0,0x53)
    Click-Node (Find $root $modeLabel $button) $p.Id
    Start-Sleep -Milliseconds 350
    $entry = $null
    foreach ($win in $el::RootElement.FindAll([Windows.Automation.TreeScope]::Children,[Windows.Automation.Condition]::TrueCondition)) {
        if ($win.Current.ProcessId -eq $p.Id) {
            $entry = Find $win $choiceLabel ([Windows.Automation.ControlType]::MenuItem)
            if ($entry) { break }
        }
    }
    Click-Node $entry $p.Id
    Start-Sleep -Milliseconds 400
    (Find $root $saveLabel $button).GetCurrentPattern($invoke).Invoke()
} finally {
    [void][ResolutionModeDesktop]::SetWindowPos($handle,[IntPtr](-2),0,0,0,0,0x13)
}
Start-Sleep -Milliseconds 550
$settings = Join-Path $env:USERPROFILE '.config\Typora\settings.toml'
$record = Select-String -LiteralPath $settings -Pattern '^resolutionMode\s*=\s*"(modify|mark)"$'
if (($Mode -eq 'mark' -and !$record) -or ($record -and $record.Matches[0].Groups[1].Value -ne $Mode)) { throw 'The chosen mode was not persisted.' }
"TYPORA_MODE_SAVED $Mode"
