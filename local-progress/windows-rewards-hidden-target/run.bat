@echo off
setlocal
chcp 65001 >nul
node "%~dp0..\single-run.cjs" hidden %*
set "REWARDS_MODULE_EXIT=%ERRORLEVEL%"
pause
exit /b %REWARDS_MODULE_EXIT%
