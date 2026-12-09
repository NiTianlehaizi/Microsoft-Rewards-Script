@echo off
setlocal
chcp 65001 >nul
node "%~dp0..\single-run.cjs" pc-check %*
set "REWARDS_MODULE_EXIT=%ERRORLEVEL%"
pause
exit /b %REWARDS_MODULE_EXIT%
