param([switch]$Manual, [switch]$TestWindow)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$markerPath = Join-Path ([IO.Path]::GetTempPath()) ('rewards-started-' + [guid]::NewGuid().ToString('N') + '.tmp')
$priorMarker = $env:REWARDS_RUN_MARKER
$env:REWARDS_RUN_MARKER = $markerPath
$runExit = 1
try {
 & (Join-Path $PSScriptRoot 'restore-console.ps1') -Capture -Minimize
 $settings = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'scheduled-settings.json') -Raw | ConvertFrom-Json
 Set-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
 $entry = if ($Manual) { 'run-complete.cjs' } else { 'scheduled-run.cjs' }
 if ($TestWindow) {
   Start-Sleep -Seconds 2
   $before=[RewardsConsoleRestore]::IsIconic([IntPtr]::new([long]$env:REWARDS_WINDOW_HANDLE))
   & $settings.node -e 'const l=require("./local-progress/run-log.cjs");l.announce(l.createLog())'
   $after=[RewardsConsoleRestore]::IsIconic([IntPtr]::new([long]$env:REWARDS_WINDOW_HANDLE))
   @{terminal=$env:WT_SESSION -ne $null;minimizedBefore=$before;minimizedAfter=$after;handle=$env:REWARDS_WINDOW_HANDLE;pwsh=$PSVersionTable.PSVersion.ToString()} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'terminal-window-test-result.json') -Encoding utf8
   $runExit=0
 } else {
   & $settings.node (Join-Path $PSScriptRoot $entry)
   $runExit = $LASTEXITCODE
 }
} catch { Write-Host ('运行失败：' + $_.Exception.Message) -ForegroundColor Red }
finally {
 $showResult = $Manual -or $TestWindow -or $runExit -ne 0 -or (Test-Path -LiteralPath $markerPath)
 if (Test-Path -LiteralPath $markerPath) { Remove-Item -LiteralPath $markerPath }
 $env:REWARDS_RUN_MARKER = $priorMarker
 if ($showResult) {
   & (Join-Path $PSScriptRoot 'restore-console.ps1')
   Write-Host ('本次运行结束，退出码：' + $runExit)
   if ($TestWindow) {Start-Sleep -Seconds 1} else { [void](Read-Host '按 Enter 关闭此窗口') }
 }
}
exit $runExit
