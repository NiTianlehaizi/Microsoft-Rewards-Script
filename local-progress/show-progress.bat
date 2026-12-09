@echo off
setlocal
chcp 65001 >nul
node "%~dp0single-run.cjs" query
pause
