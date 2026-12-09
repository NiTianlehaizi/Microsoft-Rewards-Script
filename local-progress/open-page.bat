@echo off
setlocal
chcp 65001 >nul
echo Open http://127.0.0.1:3218 in your browser. Keep this window open.
node "%~dp0server.cjs"
pause
