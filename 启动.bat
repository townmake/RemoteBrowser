@echo off
cd /d "%~dp0"

echo ========================================
echo   RemoteBrowser 本地启动
echo ========================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  if exist "C:\Program Files\nodejs\node.exe" (
    set "PATH=C:\Program Files\nodejs;%PATH%"
  ) else (
    echo 未找到 Node.js，请先安装后再双击本脚本。
    echo 下载地址: https://nodejs.org
    echo.
    pause
    exit /b 1
  )
)

if not exist "node_modules" (
  echo 首次运行，正在安装依赖...
  call npm ci --omit=dev
  if errorlevel 1 (
    echo 依赖安装失败。
    echo.
    pause
    exit /b 1
  )
  echo.
)

if not defined PORT set "PORT=3000"
if not defined CHROME_USER_DATA_DIR set "CHROME_USER_DATA_DIR=%~dp0chrome-profile"
if not defined CHROME_BIN (
  if exist "C:\Program Files\Google\Chrome\Application\chrome.exe" (
    set "CHROME_BIN=C:\Program Files\Google\Chrome\Application\chrome.exe"
  )
)

echo 端口: %PORT%
echo 配置目录: %CHROME_USER_DATA_DIR%
if defined CHROME_BIN echo Chrome: %CHROME_BIN%
echo.
echo 启动后请访问 http://127.0.0.1:%PORT%/
echo 关闭本窗口即可停止服务。
echo.

start "" /min cmd /c "timeout /t 4 /nobreak >nul & start http://127.0.0.1:%PORT%/"

node src/server.js
echo.
echo 服务已停止。
pause