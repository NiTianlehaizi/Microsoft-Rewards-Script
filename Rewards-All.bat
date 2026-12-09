@echo off
call "%~dp0local-progress\run-all-with-progress.bat" %*
exit /b %ERRORLEVEL%
