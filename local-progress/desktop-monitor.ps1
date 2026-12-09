param([int]$RootId)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class RewardsDesktopRead {
 [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x; public int y; }
 [StructLayout(LayoutKind.Sequential)] public struct CURSORINFO { public int cbSize; public int flags; public IntPtr hCursor; public POINT ptScreenPos; }
 [DllImport("user32.dll")] public static extern bool GetCursorInfo(ref CURSORINFO info);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [StructLayout(LayoutKind.Sequential)] public struct RECT { public int left; public int top; public int right; public int bottom; }
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT rect);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder text, int count);
 public delegate bool Callback(IntPtr h, IntPtr p);
 [DllImport("user32.dll")] public static extern bool EnumWindows(Callback callback, IntPtr p);
}
'@
while ($true) {
 $all = @(Get-CimInstance Win32_Process)
 $root = $all | Where-Object ProcessId -eq $RootId
 if (!$root) { break }
 $ids = [Collections.Generic.HashSet[int]]::new()
 [void]$ids.Add($RootId)
 do { $added = $false; foreach ($item in $all) { if ($item.CreationDate -ge $root.CreationDate -and $ids.Contains([int]$item.ParentProcessId) -and $ids.Add([int]$item.ProcessId)) { $added = $true } } } while ($added)
 $guiIds = [Collections.Generic.HashSet[int]]::new()
 foreach ($item in $all) { if ($ids.Contains([int]$item.ProcessId) -and $item.Name -match '^(chrome|chrome-headless-shell|headless_shell|msedge|msedgewebview2|microsoft-rewards-desktop)\.exe$') { [void]$guiIds.Add([int]$item.ProcessId) } }
 [uint32]$fgPid = 0
 [void][RewardsDesktopRead]::GetWindowThreadProcessId([RewardsDesktopRead]::GetForegroundWindow(), [ref]$fgPid)
 $script:visibleOwned = 0
 $script:ownedWindows = [Collections.Generic.List[object]]::new()
 $callback = [RewardsDesktopRead+Callback]{ param($handle, $unused)
   [uint32]$windowPid = 0
   [void][RewardsDesktopRead]::GetWindowThreadProcessId($handle, [ref]$windowPid)
   if ($guiIds.Contains([int]$windowPid)) {
     $visible = [RewardsDesktopRead]::IsWindowVisible($handle)
     if ($visible) { $script:visibleOwned++ }
     $rect = [RewardsDesktopRead+RECT]::new()
     $rectKnown = [RewardsDesktopRead]::GetWindowRect($handle, [ref]$rect)
     $className = [Text.StringBuilder]::new(256)
     [void][RewardsDesktopRead]::GetClassName($handle, $className, 256)
     $script:ownedWindows.Add(@{pid=[int]$windowPid; handle=$handle.ToInt64(); visible=$visible; class=$className.ToString(); rectKnown=$rectKnown; width=($rect.right-$rect.left); height=($rect.bottom-$rect.top)})
   }
   return $true
 }
 [void][RewardsDesktopRead]::EnumWindows($callback, [IntPtr]::Zero)
 $cursorState = [RewardsDesktopRead+CURSORINFO]::new()
 $cursorState.cbSize = [Runtime.InteropServices.Marshal]::SizeOf($cursorState)
 $cursorKnown = [RewardsDesktopRead]::GetCursorInfo([ref]$cursorState)
 $processStats = @($all | Where-Object { $ids.Contains([int]$_.ProcessId) } | ForEach-Object { @{id=[int]$_.ProcessId; parent=[int]$_.ParentProcessId; name=$_.Name; memoryMB=[math]::Round([double]$_.WorkingSetSize / 1MB,1)} })
 [PSCustomObject]@{visibleOwned=$script:visibleOwned; foregroundOwned=$guiIds.Contains([int]$fgPid); foregroundOwnedPid=$(if($guiIds.Contains([int]$fgPid)){[int]$fgPid}else{$null}); windows=@($script:ownedWindows.ToArray()); cursorKnown=$cursorKnown; cursorShowing=($cursorKnown -and (($cursorState.flags -band 1) -ne 0)); guiProcesses=$guiIds.Count;processes=$processStats} | ConvertTo-Json -Compress -Depth 4
 Start-Sleep -Seconds 3
}
