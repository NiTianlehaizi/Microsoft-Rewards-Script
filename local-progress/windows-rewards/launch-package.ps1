param(
    [Parameter(Mandatory=$true)][string]$Executable,
    [Parameter(Mandatory=$true)][ValidateRange(1,65535)][int]$Port,
    [Parameter(Mandatory=$true)][string]$ResultDirectory,
    [Parameter(Mandatory=$true)][int]$OwnerId,
    [Parameter(Mandatory=$true)][ValidatePattern('^\d{17,20}$')][string]$OwnerCreated,
    [Parameter(Mandatory=$true)][string]$OwnerExecutable
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$appProcess = $null
$acknowledged = $false
function Remove-LaunchDirectory {
    $resolved = [IO.Path]::GetFullPath($ResultDirectory)
    if ([IO.Path]::GetDirectoryName($resolved) -eq [IO.Path]::GetTempPath().TrimEnd('\') -and
        [IO.Path]::GetFileName($resolved) -match '^rewards-app-launch-[A-Za-z0-9]+$') {
        Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction SilentlyContinue
    }
}
try {
    # This helper is launched inside the already verified Microsoft Store package context.
    # Environment changes end with this helper and the one App it starts.
    if (!(Test-Path -LiteralPath $ResultDirectory)) { throw 'APP_LAUNCH_CANCELLED' }
    try {
        $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-address=127.0.0.1 --remote-debugging-port=$Port"
        $appProcess = Start-Process -FilePath $Executable -ArgumentList '--hidden' -WindowStyle Hidden -PassThru
        $owner = @{pid=$appProcess.Id;created=$appProcess.StartTime.ToUniversalTime().Ticks.ToString()}
    } catch {
        $owner = @{error=$_.Exception.Message;hresult=$_.Exception.HResult}
    }
    $temporary = Join-Path $ResultDirectory 'result.tmp'
    $owner | ConvertTo-Json -Compress | Set-Content -LiteralPath $temporary -Encoding UTF8
    Move-Item -LiteralPath $temporary -Destination (Join-Path $ResultDirectory 'result.json')
    for ($attempt=0; $attempt -lt 120; $attempt++) {
        if (!(Test-Path -LiteralPath $ResultDirectory)) { break }
        if (Test-Path -LiteralPath (Join-Path $ResultDirectory 'ack')) { $acknowledged=$true; break }
        if (Test-Path -LiteralPath (Join-Path $ResultDirectory 'cancel')) { break }
        Start-Sleep -Milliseconds 250
    }
    if ($acknowledged) {
        Remove-LaunchDirectory
        # Windows' broker is outside Node's tree. Keep a watchdog so forcibly terminating Node
        # cannot strand this App with its temporary debug port, even before JS finally executes.
        while ($appProcess -and !$appProcess.HasExited) {
            $ownerProcess = Get-Process -Id $OwnerId -ErrorAction SilentlyContinue
            if (!$ownerProcess -or $ownerProcess.StartTime.ToUniversalTime().Ticks.ToString() -ne $OwnerCreated -or
                $ownerProcess.Path -ne $OwnerExecutable) { break }
            Start-Sleep -Milliseconds 500
        }
    }
} finally {
    if ($appProcess -and !$appProcess.HasExited) {
        & "$env:SystemRoot\System32\taskkill.exe" /PID $appProcess.Id /T /F | Out-Null
    }
    # Only the exact randomized directory created by this invocation may be removed.
    Remove-LaunchDirectory
}
