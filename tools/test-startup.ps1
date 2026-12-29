#Requires -Version 7.4
# Run against a Windows build with embedded frontend assets, e.g.
# cargo build --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol --bin helm
param(
  [Parameter(Mandatory)][string]$Executable,
  [ValidateRange(1, 50)][int]$Runs = 4
)

$ErrorActionPreference = 'Stop'
$binary = (Resolve-Path -LiteralPath $Executable).Path
$temp = [System.IO.Directory]::CreateTempSubdirectory('helm-boot-')
try {
  for ($i = 1; $i -le $Runs; $i++) {
    $start = [System.Diagnostics.ProcessStartInfo]::new($binary)
    $start.CreateNoWindow = $true
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.WorkingDirectory = $temp.FullName
    $start.Environment['HELM_VAULT_PATH'] = Join-Path $temp.FullName 'vault.rpvault'
    $start.Environment['WEBVIEW2_USER_DATA_FOLDER'] = Join-Path $temp.FullName 'WebView'
    $process = [System.Diagnostics.Process]::Start($start)
    try {
      $log = ''
      $line = $process.StandardOutput.ReadLineAsync()
      $deadline = [DateTime]::UtcNow.AddSeconds(15)
      do {
        Start-Sleep -Milliseconds 150
        $process.Refresh()
        if ($process.HasExited) {
          throw "进程提前退出，请确认同一应用标识的 HelM 实例已关闭。退出码 $($process.ExitCode)"
        }
        while ($line -and $line.IsCompleted) {
          $entry = $line.GetAwaiter().GetResult()
          if ($null -eq $entry) { $line = $null; break }
          $log += "$entry`n"
          $line = $process.StandardOutput.ReadLineAsync()
        }
        $visible = $log -match 'Startup main visible: process_ms=(\d+)'
        $ready = $log.Contains('phase=WorkspaceReady')
        $window = $process.MainWindowHandle -ne [IntPtr]::Zero -and $process.MainWindowTitle -eq 'HelM'
      } until (($visible -and $ready -and $window) -or [DateTime]::UtcNow -ge $deadline)

      $setup = $log.IndexOf('Startup setup:')
      $shell = $log.IndexOf('phase=ShellCommitted')
      if ($setup -lt 0 -or $shell -le $setup -or !$visible -or !$ready -or !$window) {
        throw "启动异常。setup=$setup shell=$shell visible=$visible ready=$ready window=$window"
      }
      Write-Output "第 $i 次启动通过，主窗口显示耗时 $($Matches[1]) ms"
    } finally {
      if (!$process.HasExited) {
        $process.Kill()
        $process.WaitForExit()
      }
      $process.Dispose()
    }
  }
} finally {
  # WebView2 may hold its profile briefly after the test process exits.
  for ($retry = 0; $retry -lt 20; $retry++) {
    try {
      $temp.Delete($true)
      break
    } catch [System.IO.IOException] {
      if ($retry -eq 19) { throw }
      Start-Sleep -Milliseconds 250
    }
  }
}
