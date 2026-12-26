@echo off
rem Harness in its own window (Desktop shortcut). The last window applies the configured close policy.
rem Nothing has to be installed by hand: a half-finished node_modules is put right, whatever is really missing is
rem installed, and an unbuilt UI is built - all by itself. The starting console closes on its own, because the app
rem itself is the window. Run without arguments to hide the console, or pass `--console` to watch what happens.
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1

if /i "%~1"=="--run" goto :run
if not "%~1"=="" goto :console
rem relaunch hidden: the console a double-click opened goes away, and the app keeps running without one
call "scripts\start-hidden.cmd"
exit /b %errorlevel%

:run
rem the console here is the hidden one the relaunch gave us: nobody reads it, so everything goes to the log - the
rem install and build steps too, which are the ones that fail on a new machine
set "HARNESS_CONSOLE="
set "HARNESS_LOG=%TEMP%\sber-harness-desktop.log"
rem a window that is still open holds its log: a second start must not die on the redirect, it writes another one
(type nul >"%HARNESS_LOG%") 2>nul || set "HARNESS_LOG=%TEMP%\sber-harness-desktop-%RANDOM%.log"
call :prepare >"%HARNESS_LOG%" 2>&1
if not errorlevel 1 exit /b 0
rem a start that failed before any window: the end of the log, where it says why, in a message box
powershell -NoProfile -WindowStyle Hidden -Command "Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.MessageBox]::Show(((Get-Content -Encoding UTF8 -Tail 15 -LiteralPath $env:HARNESS_LOG) -join [char]10) + [char]10 + [char]10 + $env:HARNESS_LOG, 'sber-harness')"
exit /b 1

:console
set "HARNESS_CONSOLE=1"
chcp 65001 >nul
rem Keep the original argument list (CALL reparses quoted values).
goto :prepare

:prepare
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" >nul 2>nul
if errorlevel 1 goto :node-missing

node scripts\desktop.js --ui %*
if errorlevel 1 goto :error
exit /b %errorlevel%

:node-missing
echo Не найден Node.js 22 или новее - без него харнес не запустить.
echo Установите его с https://nodejs.org и запустите ярлык снова.
if defined HARNESS_CONSOLE pause
exit /b 1

:error
echo Не удалось подготовить запуск: смотрите сообщения выше.
if defined HARNESS_CONSOLE pause
exit /b 1
