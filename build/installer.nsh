!macro customInstall
  ; Cleanly migrate from legacy "Dictado Local" per-user installation if present
  StrCpy $0 ""
  IfFileExists "$LOCALAPPDATA\Programs\Dictado Local\Uninstall Dictado Local.exe" 0 +5
    StrCpy $0 "1"
    ExecWait '"$LOCALAPPDATA\Programs\Dictado Local\Uninstall Dictado Local.exe" /S _?=$LOCALAPPDATA\Programs\Dictado Local'
    Delete "$LOCALAPPDATA\Programs\Dictado Local\Uninstall Dictado Local.exe"
    RMDir /r "$LOCALAPPDATA\Programs\Dictado Local"

  IfFileExists "$LOCALAPPDATA\Programs\dictado-local\Uninstall Dictado Local.exe" 0 +5
    StrCpy $0 "1"
    ExecWait '"$LOCALAPPDATA\Programs\dictado-local\Uninstall Dictado Local.exe" /S _?=$LOCALAPPDATA\Programs\dictado-local'
    Delete "$LOCALAPPDATA\Programs\dictado-local\Uninstall Dictado Local.exe"
    RMDir /r "$LOCALAPPDATA\Programs\dictado-local"

  ; Remove legacy launch-at-login Run entry if present
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.Dictado Local"

  ; When upgrading silently (/S) from legacy app, launch Voku directly because the old updater looked for Dictado Local.exe
  StrCmp $0 "1" 0 +3
    IfSilent 0 +2
      Exec '"$INSTDIR\Voku.exe"'
!macroend
