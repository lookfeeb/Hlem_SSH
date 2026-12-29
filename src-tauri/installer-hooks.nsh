; Silent NSIS otherwise ignores a failed File operation and registers the
; new version even when the old executable is still on disk.
!macro NSIS_HOOK_PREINSTALL
  AllowSkipFiles off
  ${If} ${Silent}
    IfFileExists "$INSTDIR\${MAINBINARYNAME}.exe" 0 helm_copy_ready
    StrCpy $R8 40
    helm_wait_for_exe:
      ClearErrors
      FileOpen $R9 "$INSTDIR\${MAINBINARYNAME}.exe" a
      IfErrors helm_exe_busy
      FileClose $R9
      Goto helm_copy_ready
    helm_exe_busy:
      IntOp $R8 $R8 - 1
      IntCmp $R8 0 helm_copy_ready
      Sleep 250
      Goto helm_wait_for_exe
    helm_copy_ready:
    ClearErrors
  ${EndIf}
!macroend

; Older clients request /R. Abort before Tauri's .onInstSuccess can
; restart an out-of-date executable.
!macro NSIS_HOOK_POSTINSTALL
  ${GetFileVersion} "$EXEPATH" $R8
  ${GetFileVersion} "$INSTDIR\${MAINBINARYNAME}.exe" $R9
  ${If} $R8 == ""
  ${OrIf} $R8 != $R9
    SetErrorLevel 2
    Abort "HelM version check failed ($R8 / $R9)"
  ${EndIf}
!macroend
