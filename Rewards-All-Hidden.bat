@echo off
call "%~dp0local-progress\run-all-hidden-with-progress.bat" %*
exit /b %ERRORLEVEL%
