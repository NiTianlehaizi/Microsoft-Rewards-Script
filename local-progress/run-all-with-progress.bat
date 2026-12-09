@echo off
setlocal
chcp 65001 >nul
node "%~dp0run-complete.cjs" %*
set "REWARDS_EXIT=%ERRORLEVEL%"
pause
exit /b %REWARDS_EXIT%
