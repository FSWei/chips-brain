@echo off
setlocal
chcp 65001 >nul
where python >nul 2>&1
if errorlevel 1 (
  echo 请先安装 Python 3.11 到 3.14，并将它加入 PATH。
  pause
  exit /b 1
)
python -I -B -X utf8 "%~dp0start.py" demo
set "rc=%ERRORLEVEL%"
pause
exit /b %rc%
