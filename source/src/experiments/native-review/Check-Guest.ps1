$ErrorActionPreference = 'Stop'
$local = Join-Path $env:LOCALAPPDATA 'CriticMarkup-NativeReview-Prototype'
$exe = Join-Path $local 'Typora\Typora.exe'
if (!(Test-Path -LiteralPath 'C:\PrototypeInput\Start-Guest.ps1') -or !(Test-Path -LiteralPath (Join-Path $local 'review-fixture.md'))) {
    throw 'The prepared prototype is not present in this Sandbox.'
}
$log = 'C:\PrototypeResults\review-accessibility.txt'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms,System.Drawing
Add-Type @'
using System.Runtime.InteropServices;
public static class NativeReviewGuestInput {
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(int f, int x, int y, int data, int extra);
}
'@
$p = Get-Process Typora -ErrorAction Stop | Where-Object { $_.Path -eq $exe -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (!$p) { throw 'No verified prototype window.' }
function Get-Ui {
    $match = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$p.Id)
    $windows = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $match)
    foreach ($window in $windows) {
        $window.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
    }
}
function Find-Ui([string[]] $names) {
    Get-Ui | Where-Object { $_.Current.Name -in $names -and $_.Current.IsEnabled } | Select-Object -First 1
}
function Activate([string[]] $names) {
    $el = Find-Ui $names
    if (!$el) { return }
    $pattern = $null
    if ($el.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
    } else {
        $point = $el.GetClickablePoint()
        [void][NativeReviewGuestInput]::SetCursorPos([int]$point.X, [int]$point.Y)
        [NativeReviewGuestInput]::mouse_event(2, 0, 0, 0, 0)
        Start-Sleep -Milliseconds 100
        [NativeReviewGuestInput]::mouse_event(4, 0, 0, 0, 0)
    }
    Start-Sleep -Milliseconds 550
}
function Capture-Review([string] $filename) {
    $p.Refresh()
    $root = [Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
    $window = $root.Current.BoundingRectangle
    $r = [Drawing.Rectangle]::Intersect([Drawing.Rectangle]::new([int]$window.X, [int]$window.Y, [int]$window.Width, [int]$window.Height), [Windows.Forms.Screen]::PrimaryScreen.Bounds)
    if ($r.IsEmpty) { throw 'No prototype window bounds.' }
    $size = $r.Size
    $image = [Drawing.Bitmap]::new($size.Width, $size.Height)
    $graphics = [Drawing.Graphics]::FromImage($image)
    try {
        $graphics.CopyFromScreen([int]$r.X, [int]$r.Y, 0, 0, $size)
        $image.Save((Join-Path 'C:\PrototypeResults' $filename), [Drawing.Imaging.ImageFormat]::Png)
    } finally { $graphics.Dispose(); $image.Dispose() }
}
try {
    if (Find-Ui @('Welcome to Typora', '欢迎使用 Typora')) {
        $welcome = Get-Ui | Where-Object { $_.Current.Name -like 'Typora License*' -and $_.Current.ControlType -eq [Windows.Automation.ControlType]::Pane } | Select-Object -First 1
        $close = if ($welcome) {
            $welcome.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition) |
                Where-Object { $_.Current.Name -eq 'Close' -and $_.Current.ControlType -eq [Windows.Automation.ControlType]::Button } | Select-Object -First 1
        }
        $invoke = $null
        if ($close -and $close.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
            $invoke.Invoke()
            Start-Sleep -Milliseconds 650
        }
    }
    Activate @('Not Now', '暂不')
    Activate @('启用', 'Enable')
    Activate @('Not Now', '暂不')
    Activate @('显示详情面板', 'Show detail panel')
    Activate @('Not Now', '暂不')
    if (!(Find-Ui @('Review', '审阅'))) { Activate @('More Tabs', '更多标签') }
    Activate @('Review', '审阅')
    Activate @('Turn On CriticMarkup', '启用 CriticMarkup')
    Activate @('Not Now', '暂不')
    Start-Sleep -Milliseconds 1200
    $ui = @(Get-Ui | ForEach-Object { $_.Current.Name })
    $ui | Where-Object { $_ } | Set-Content -LiteralPath $log -Encoding UTF8
    $fold = @('2 条回复', 'Replies (2)')
    foreach ($expected in @('第一位', '第二位', 'ASK', '2026-12-05')) {
        if ($ui -notcontains $expected) { throw "Missing review field: $expected" }
    }
    if (!(Find-Ui $fold)) { throw 'The foldable forum thread was not found.' }
    Capture-Review 'review-collapsed.png'
    Activate $fold
    $expanded = @(Get-Ui | ForEach-Object { $_.Current.Name })
    foreach ($reply in @('以人民币结算。', '已在附录注明。')) {
        if (@($expanded | Where-Object { $_ -eq $reply }).Count -le @($ui | Where-Object { $_ -eq $reply }).Count) {
            throw "Expanding the thread did not expose the reply: $reply"
        }
    }
    Capture-Review 'review-expanded.png'
    'GUEST_REVIEW_OK' | Add-Content -LiteralPath $log -Encoding UTF8
} catch {
    ('CHECK_FAILED ' + $_.Exception.Message) | Add-Content -LiteralPath $log -Encoding UTF8
    try { Capture-Review 'review-check.png' } catch { }
    throw
}
