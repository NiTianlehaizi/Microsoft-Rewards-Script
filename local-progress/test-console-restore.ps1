param([Parameter(Mandatory)][string]$ResultPath)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class RewardsConsoleTest {
 [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$own = [RewardsConsoleTest]::GetConsoleWindow()
$before = [RewardsConsoleTest]::IsIconic($own)
$settings = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'scheduled-settings.json') -Raw | ConvertFrom-Json
Set-Location -LiteralPath $PSScriptRoot
& $settings.node -e 'const l=require("./run-log.cjs");l.announce(l.createLog())'
$after = [RewardsConsoleTest]::IsIconic($own)
@{sameWindow=($own -eq [RewardsConsoleTest]::GetConsoleWindow()); minimizedBefore=$before; minimizedAfter=$after; foreground=($own -eq [RewardsConsoleTest]::GetForegroundWindow()); nodeExit=$LASTEXITCODE} | ConvertTo-Json | Set-Content -LiteralPath $ResultPath -Encoding utf8
Start-Sleep -Seconds 1
