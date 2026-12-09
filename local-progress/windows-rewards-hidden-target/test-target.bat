@echo off
setlocal
chcp 65001 >nul
node "%~dp0..\single-run.cjs" target %*
set "REWARDS_MODULE_EXIT=%ERRORLEVEL%"
pause
exit /b %REWARDS_MODULE_EXIT%
