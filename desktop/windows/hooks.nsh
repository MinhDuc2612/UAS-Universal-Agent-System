; UAS works on in the background without its window, and Windows does not replace files in use.
!macro UAS_STOP
  ${If} ${FileExists} "$INSTDIR\uas\node\node.exe"
    DetailPrint "UAS stops"
    nsExec::Exec '"$INSTDIR\uas\node\node.exe" "$INSTDIR\uas\dist\src\control\cli\main.js" stop'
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
