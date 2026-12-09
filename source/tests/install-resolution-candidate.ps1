param([Parameter(Mandatory)][string]$Package)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$exe = 'D:\P04Archive\aSoft\TyporaV2\Typora.exe'
$packagePath = (Resolve-Path -LiteralPath $Package).Path
$el = [Windows.Automation.AutomationElement]
$scope = [Windows.Automation.TreeScope]::Descendants
$invoke = [Windows.Automation.InvokePattern]::Pattern
function U([int[]]$points) { -join ($points | ForEach-Object { [char]$_ }) }
function Find($root, [string]$label) {
    $root.FindFirst($scope,[Windows.Automation.PropertyCondition]::new($el::NameProperty,$label))
}
$prompt = (U 35201,23433,35013,25193,23637,8220) + (Split-Path -Leaf $packagePath) + (U 8221,21527,65311)
$install = U 23433,35013
Start-Process -FilePath $exe -WorkingDirectory (Split-Path $exe) -ArgumentList ('"' + $packagePath + '"')
$accepted = $false
for ($i=0; $i -lt 24 -and !$accepted; $i++) {
    Start-Sleep -Milliseconds 450
    foreach ($p in Get-Process Typora | Where-Object { $_.Path -eq $exe -and $_.MainWindowHandle -ne 0 }) {
        $root = $el::FromHandle($p.MainWindowHandle)
        if (!(Find $root $prompt)) { continue }
        $button = Find $root $install
        if (!$button) { continue }
        $button.GetCurrentPattern($invoke).Invoke()
        $accepted = $true
        break
    }
}
if (!$accepted) { throw 'Typora package confirmation unavailable.' }
$installed = Join-Path $env:USERPROFILE '.config\Typora\Extensions\bug320.criticmarkup\main.js'
$source = Join-Path $PSScriptRoot '..\src\extension\main.js'
for ($i=0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 300
    if ((Get-FileHash -LiteralPath $installed).Hash -eq (Get-FileHash -LiteralPath $source).Hash) { break }
}
if ((Get-FileHash -LiteralPath $installed).Hash -ne (Get-FileHash -LiteralPath $source).Hash) { throw 'The installed Worker differs.' }
'TYPORA_CANDIDATE_INSTALLED'
