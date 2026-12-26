# The default check asks a running app to close its window, then kills it about a second later. That is too short for the
# app to save the sessions, and leaves its browsers open, so ask the app to quit and wait for it before that check

# Same as QUIT_REQUESTED_EXIT_CODE of the app
!define QUIT_REQUESTED 10
# The app quits after 15 s at most, even when an instance hangs
!define QUIT_WAIT_MS 20000

!macro customInit
  !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
  ${if} $R0 == 0
  ${andIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK quitApp
    Quit

    quitApp:
    nsExec::Exec /TIMEOUT=10000 `"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --quit`
    Pop $R1
    ${if} $R1 != ${QUIT_REQUESTED}
      # A version that does not know --quit: it quits when its window closes
      nsExec::Exec `"$SYSDIR\cmd.exe" /c taskkill /im "${APP_EXECUTABLE_FILENAME}" /fi "USERNAME eq %USERNAME%"`
      Pop $R1
    ${endIf}

    StrCpy $R1 0
    ${do}
      !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
      ${if} $R0 != 0
      ${orIf} $R1 >= ${QUIT_WAIT_MS}
        ${break}
      ${endIf}
      Sleep 500
      IntOp $R1 $R1 + 500
    ${loop}
  ${endIf}
!macroend
