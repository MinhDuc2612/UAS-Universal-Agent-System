; UAS works on in the background without its window, and Windows does not replace files in use.
!macro UAS_STOP
  ${If} ${FileExists} "$INSTDIR\uas\node\node.exe"
    DetailPrint "UAS stops"
    nsExec::Exec '"$INSTDIR\uas\node\node.exe" "$INSTDIR\uas\dist\src\control\cli\main.js" stop --force'
    Pop $0
    ; Also what UAS started and what still runs, such as MCP servers. The path goes in as a variable: it can have a quote.
    System::Call 'kernel32::SetEnvironmentVariable(t "UAS_OLD", t "$INSTDIR\uas\")'
    ; Sysnative: this installer is a 32-bit program, and the 32-bit PowerShell does not see the paths of 64-bit programs.
    nsExec::Exec `"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -Command "Get-Process | Where-Object { $$_.Path -and $$_.Path.StartsWith($$env:UAS_OLD, 'OrdinalIgnoreCase') } | Stop-Process -Force; Start-Sleep 1"`
    Pop $0
    ; Only what the installer put there. Chats and settings are in the .uas folder of the user.
    RMDir /r "$INSTDIR\uas"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro UAS_STOP
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro UAS_STOP
!macroend
