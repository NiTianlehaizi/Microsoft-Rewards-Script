@echo off
setlocal
chcp 65001 >nul
node "%~dp0..\run-complete.cjs" --windows-only --hidden-target %*
set "REWARDS_MODULE_EXIT=%ERRORLEVEL%"
pause
exit /b %REWARDS_MODULE_EXIT%
