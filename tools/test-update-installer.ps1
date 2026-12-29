#Requires -Version 7.4
# Exercise real silent NSIS file operations in a temporary directory only.
param([string]$MakeNsis = "$env:LOCALAPPDATA\tauri\NSIS\makensis.exe")
$ErrorActionPreference = 'Stop'
$dir = [IO.Directory]::CreateTempSubdirectory('helm-update-')
$hooks = (Resolve-Path "$PSScriptRoot\..\src-tauri\installer-hooks.nsh").Path
Push-Location -LiteralPath $dir.FullName
try {
  @'
Unicode true
Name "HelM update test"
RequestExecutionLevel user
OutFile "sample.exe"
VIProductVersion 0.0.65.0
VIAddVersionKey "FileVersion" "0.0.65"
VIAddVersionKey "FileDescription" "Test"
VIAddVersionKey "LegalCopyright" "Test"
Section
SectionEnd
'@ | Set-Content -LiteralPath 'sample.nsi' -Encoding utf8NoBOM
  @'
Unicode true
!include LogicLib.nsh
!include FileFunc.nsh
!include "HOOK_PATH"
!define MAINBINARYNAME "sample"
Name "HelM update test"
RequestExecutionLevel user
OutFile "helm-update-probe.exe"
VIProductVersion 0.0.65.0
VIAddVersionKey "FileVersion" "0.0.65"
VIAddVersionKey "FileDescription" "Test"
VIAddVersionKey "LegalCopyright" "Test"
Section
  StrCpy $INSTDIR "$EXEDIR\isolated"
  SetOutPath "$INSTDIR"
  !insertmacro NSIS_HOOK_PREINSTALL
  File "sample.exe"
  !insertmacro NSIS_HOOK_POSTINSTALL
SectionEnd
Function .onInstSuccess
  FileOpen $0 "$INSTDIR\success.txt" w
  FileWrite $0 "restart"
  FileClose $0
FunctionEnd
'@.Replace('HOOK_PATH', $hooks) | Set-Content -LiteralPath 'setup.nsi' -Encoding utf8NoBOM
  (Get-Content -Raw -LiteralPath sample.nsi).Replace('0.0.65','0.0.63').Replace('sample.exe','old.exe').Replace('SectionEnd',"Sleep 2000`nSectionEnd") |
    Set-Content -LiteralPath old.nsi -Encoding utf8NoBOM
  foreach ($script in 'sample.nsi','old.nsi','setup.nsi') {
    & $MakeNsis /V2 $script
    if ($LASTEXITCODE) { throw "NSIS failed: $script" }
  }
  $target = Join-Path $dir.FullName 'isolated\sample.exe'
  $marker = Join-Path $dir.FullName 'isolated\success.txt'
  New-Item -ItemType Directory -Path 'isolated' | Out-Null
  foreach ($scenario in 'available','temporary-lock','running-exe','persistent-lock','wrong-version') {
    'old' | Set-Content -LiteralPath $target
    if (Test-Path -LiteralPath $marker) { Remove-Item -LiteralPath $marker }
    if ($scenario -eq 'wrong-version') {
      (Get-Content -Raw -LiteralPath setup.nsi).Replace('0.0.65.0','0.0.66.0') | Set-Content -LiteralPath mismatch.nsi
      & $MakeNsis /V2 mismatch.nsi
      if ($LASTEXITCODE) { throw 'Cannot build mismatch test' }
    }
    $lock = $null
    $running = $null
    try {
      if ($scenario -eq 'running-exe') {
        Copy-Item -LiteralPath 'old.exe' -Destination $target -Force
        $running = Start-Process -FilePath $target -ArgumentList '/S' -WindowStyle Hidden -PassThru
      }
      if ($scenario -like '*-lock') { $lock = [IO.File]::Open($target,'Open','Read','Read') }
      $proc = Start-Process -FilePath (Join-Path $dir.FullName 'helm-update-probe.exe') -ArgumentList '/S /UPDATE /R' -WindowStyle Hidden -PassThru
      if ($running) {
        if ($proc.WaitForExit(500) -or $running.HasExited) { throw 'Installer did not wait for the running executable' }
        if (!$running.WaitForExit(10000) -or $running.ExitCode -ne 0) { throw 'Old executable did not exit normally' }
      }
      if ($scenario -eq 'temporary-lock') {
        Start-Sleep -Milliseconds 1100
        if ($proc.HasExited) { throw 'Installer did not wait for file release' }
        $lock.Dispose()
      }
      if (!$proc.WaitForExit(20000)) { throw 'Installer hung' }
      $success = $scenario -in 'available','temporary-lock','running-exe'
      $expectedCode = if ($success) { 0 } else { 2 }
      if ($proc.ExitCode -ne $expectedCode -or (Test-Path -LiteralPath $marker) -ne $success) {
        throw "$scenario unexpected exit code or restart: $($proc.ExitCode)"
      }
      if ($success -and (Get-FileHash $target).Hash -ne (Get-FileHash 'sample.exe').Hash) { throw 'Stale executable' }
      if ($scenario -eq 'persistent-lock' -and (Get-Content $target) -ne 'old') { throw 'Original executable changed' }
      Write-Output "$scenario passed, exit=$($proc.ExitCode)"
    } finally {
      if ($lock) { $lock.Dispose() }
      if ($running) { $running.WaitForExit(); $running.Dispose() }
    }
  }
} finally {
  Pop-Location
  $dir.Delete($true)
}
