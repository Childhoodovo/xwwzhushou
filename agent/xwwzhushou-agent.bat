@echo off
chcp 65001 >nul
cd /d "%~dp0"
REM 双击不带参数时直接进配对向导（以前只打印帮助，用户以为没地方填配对码）
if "%~1"=="" (
  node bin\xwwzhushou-agent.js install
  echo.
  pause
) else (
  node bin\xwwzhushou-agent.js %*
  if errorlevel 1 (
    echo.
    echo 出错了，把上面的信息发给管理员。
    pause
  )
)
