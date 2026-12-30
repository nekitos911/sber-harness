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
set "HARNESS_NODE_CHECK=const [major,minor]=process.versions.node.split('.').map(Number);process.exit(major>22 || major===22 && minor>=12 ? 0 : 1)"
node -e "%HARNESS_NODE_CHECK%" >nul 2>nul && goto :node-ready
rem Prefer the system GigaCode installation. SETLOCAL keeps PATH local to this launch.
if not defined ProgramFiles goto :user-node
if not exist "%ProgramFiles%\.gigacode\runtime\node\node.exe" goto :user-node
"%ProgramFiles%\.gigacode\runtime\node\node.exe" -e "%HARNESS_NODE_CHECK%" >nul 2>nul || goto :user-node
set "PATH=%ProgramFiles%\.gigacode\runtime\node;%PATH%"
goto :node-ready

:user-node
if not defined LOCALAPPDATA goto :node-missing
set "HARNESS_CLI_ROOT=%LOCALAPPDATA%\Programs\gigacode-cli"
if not exist "%HARNESS_CLI_ROOT%\current-version.txt" goto :node-missing
rem Pass only a numeric package version to the path. Do not execute the forwarding shim.
set "HARNESS_CLI_VERSION="
for /f "usebackq delims=" %%V in ("%HARNESS_CLI_ROOT%\current-version.txt") do (
  if defined HARNESS_CLI_VERSION goto :node-missing
  set "HARNESS_CLI_VERSION=%%V"
)
if not defined HARNESS_CLI_VERSION goto :node-missing
rem Check the value without expanding it as a command. The installer writes no final newline.
set HARNESS_CLI_VERSION | "%SystemRoot%\System32\findstr.exe" /r /x "HARNESS_CLI_VERSION=[0-9][0-9]\.[0-9][0-9]*\.[0-9][0-9]*" >nul || goto :node-missing
set "HARNESS_CLI_BIN=%HARNESS_CLI_ROOT%\%HARNESS_CLI_VERSION%\runtime\node"
if not exist "%HARNESS_CLI_BIN%\node.exe" goto :node-missing
"%HARNESS_CLI_BIN%\node.exe" -e "%HARNESS_NODE_CHECK%" >nul 2>nul || goto :node-missing
set "PATH=%HARNESS_CLI_BIN%;%PATH%"
set "HARNESS_CLI_VERSION="
set "HARNESS_CLI_BIN="
set "HARNESS_CLI_ROOT="

:node-ready
set "HARNESS_NODE_CHECK="

rem repairs what a killed install leaves behind: node_modules\.bin, the Electron package, a half-downloaded binary
node scripts\ensure-bin.js --desktop
if errorlevel 1 goto :install
if not exist "node_modules\.bin\vite.cmd" goto :install
node -e "require('electron')" >nul 2>nul
if errorlevel 1 goto :install
goto :build

:install
echo Ставлю зависимости...
call npm install --no-audit --no-fund
if errorlevel 1 goto :error
rem npm keeps an installed package as it is: an Electron binary an earlier download lost is fetched here
node -e "require('electron')" >nul 2>nul
if errorlevel 1 node node_modules\electron\install.js
if errorlevel 1 goto :error

:build
if exist "web\dist\index.html" goto :desktop
echo Собираю интерфейс...
node scripts\ensure-bin.js
if exist "node_modules\.bin\vite.cmd" goto :vite
rem npm's `vite build` needs the shim npm itself puts in .bin, so the build is asked of npm in that case
call npm run build -- --mode desktop
if errorlevel 1 goto :error
goto :desktop

:vite
call "node_modules\.bin\vite.cmd" build --mode desktop
if errorlevel 1 goto :error

:desktop
node scripts\desktop.js --ui %*
exit /b %errorlevel%

:node-missing
echo Не найден Node.js 22.12 или новее - без него харнес не запустить.
echo Установите его с https://nodejs.org и запустите ярлык снова.
if defined HARNESS_CONSOLE pause
exit /b 1

:error
echo Не удалось подготовить запуск: смотрите сообщения выше.
if defined HARNESS_CONSOLE pause
exit /b 1
