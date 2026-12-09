param([switch]$Capture, [switch]$Minimize)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class RewardsConsoleRestore {
 public delegate bool Callback(IntPtr h, IntPtr p);
 [DllImport("user32.dll")] public static extern bool EnumWindows(Callback callback, IntPtr p);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder text, int size);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
 [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool FlashWindow(IntPtr h, bool invert);
}
'@
$ownWindow = [RewardsConsoleRestore]::GetConsoleWindow()
if ($Capture -and $env:WT_SESSION) {
 $token = 'Rewards-' + [guid]::NewGuid().ToString('N')
 $Host.UI.RawUI.WindowTitle = $token
 $script:foundWindows = [Collections.Generic.List[IntPtr]]::new()
 for ($attempt=0; $attempt -lt 30; $attempt++) {
   $script:foundWindows.Clear()
   $callback = [RewardsConsoleRestore+Callback]{param($handle,$unused)
     $title=[Text.StringBuilder]::new(1024)
     [void][RewardsConsoleRestore]::GetWindowText($handle,$title,1024)
     if ($title.ToString().Contains($token)) {
       [uint32]$owner=0
       [void][RewardsConsoleRestore]::GetWindowThreadProcessId($handle,[ref]$owner)
       $proc=Get-Process -Id $owner -ErrorAction SilentlyContinue
       if ($proc.ProcessName -eq 'WindowsTerminal') { $script:foundWindows.Add($handle) }
     }
     return $true
   }
   [void][RewardsConsoleRestore]::EnumWindows($callback,[IntPtr]::Zero)
   if ($script:foundWindows.Count -eq 1) {break}
   Start-Sleep -Milliseconds 100
 }
 if ($script:foundWindows.Count -ne 1) { throw 'REWARDS_TERMINAL_WINDOW_NOT_UNIQUE' }
 $ownWindow=$script:foundWindows[0]
 [uint32]$owner=0
 [void][RewardsConsoleRestore]::GetWindowThreadProcessId($ownWindow,[ref]$owner)
 $env:REWARDS_WINDOW_HANDLE=$ownWindow.ToInt64().ToString()
 $env:REWARDS_WINDOW_PID=$owner.ToString()
 $Host.UI.RawUI.WindowTitle='Rewards | PowerShell 7'
} elseif ($env:REWARDS_WINDOW_HANDLE -and $env:REWARDS_WINDOW_PID) {
 $ownWindow=[IntPtr]::new([long]$env:REWARDS_WINDOW_HANDLE)
 [uint32]$owner=0
 [void][RewardsConsoleRestore]::GetWindowThreadProcessId($ownWindow,[ref]$owner)
 if ($owner -ne [uint32]$env:REWARDS_WINDOW_PID) { exit 2 }
}
if ($Capture) {
 if ($Minimize) { [void][RewardsConsoleRestore]::ShowWindowAsync($ownWindow,6) }
 return
}
# Do not guess another window if this is a message-only pseudoconsole.
if ($ownWindow -eq [IntPtr]::Zero -or !([RewardsConsoleRestore]::IsWindowVisible($ownWindow) -or [RewardsConsoleRestore]::IsIconic($ownWindow))) { exit 2 }
if ([RewardsConsoleRestore]::IsIconic($ownWindow)) {
 [void][RewardsConsoleRestore]::ShowWindowAsync($ownWindow, 9)
 Start-Sleep -Milliseconds 200
}
if (![RewardsConsoleRestore]::SetForegroundWindow($ownWindow)) { [void][RewardsConsoleRestore]::FlashWindow($ownWindow, $true) }
