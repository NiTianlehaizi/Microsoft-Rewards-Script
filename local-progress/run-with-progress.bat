@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0.."
node "%~dp0single-run.cjs" upstream
set "PROGRESS_EXIT=%ERRORLEVEL%"
popd
pause
exit /b %PROGRESS_EXIT%
