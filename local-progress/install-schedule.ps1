$ErrorActionPreference = 'Stop'
$repoDir = Split-Path -Parent $PSScriptRoot
$pwshPath = (Get-Command pwsh).Source
$nodePath = (Get-Command node).Source
@{node=$nodePath;pwsh=$pwshPath} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'scheduled-settings.json') -Encoding utf8
$taskName = 'Microsoft Rewards - After 16 Logon'
$scriptPath = Join-Path $PSScriptRoot 'scheduled-launch.ps1'
$legacyArguments = '-NoLogo -NoProfile -WindowStyle Minimized -File "' + $scriptPath + '"'
$conhostArguments = '"' + $pwshPath + '" ' + $legacyArguments
$arguments = '-w new new-tab --useApplicationTitle "' + $pwshPath + '" -NoLogo -NoProfile -File "' + $scriptPath + '"'
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing -and $existing.Actions.Arguments -notin @($arguments, $legacyArguments, $conhostArguments)) { throw 'Existing task action differs; not overwritten.' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$action = New-ScheduledTaskAction -Execute (Get-Command wt.exe).Source -Argument $arguments -WorkingDirectory $repoDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$trigger.Delay = 'PT30S'
$dailyTrigger = New-ScheduledTaskTrigger -Daily -At '16:00'
$principal = New-ScheduledTaskPrincipal -UserId $identity.User.Value -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 2)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($trigger, $dailyTrigger) -Principal $principal -Settings $settings -Description 'Run official-app card Rewards full workflow at 16:00 or first logon after 16:00; restore this PowerShell console when finished.' -Force | Select-Object TaskName,State
