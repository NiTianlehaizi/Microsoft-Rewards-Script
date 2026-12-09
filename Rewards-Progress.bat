@echo off
call "%~dp0local-progress\show-progress.bat" %*
exit /b %ERRORLEVEL%
