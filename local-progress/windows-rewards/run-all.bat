@echo off
setlocal
chcp 65001 >nul
node "%~dp0..\run-complete.cjs" --windows-only %*
set "REWARDS_MODULE_EXIT=%ERRORLEVEL%"
pause
exit /b %REWARDS_MODULE_EXIT%
