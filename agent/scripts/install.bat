@echo off
chcp 65001 >nul
cd /d "%~dp0.."

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   [ERROR] Node.js not found. Install Node.js 18 or newer first:
  echo   https://nodejs.org/dist/v20.18.1/node-v20.18.1-x64.msi
  echo.
  pause
  exit /b 1
)

node bin\xwwzhushou-agent.js install
echo.
pause
