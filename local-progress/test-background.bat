@echo off
setlocal
chcp 65001 >nul
node "%~dp0test-background.cjs"
set "REWARDS_EXIT=%ERRORLEVEL%"
pause
exit /b %REWARDS_EXIT%
