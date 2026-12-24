@echo off
setlocal
set "ELECTRON_RUN_AS_NODE=1"
"%~dp0VibeTesting.exe" "%~dp0resources\app.asar\desktop\cli\view-cli-client.cjs" %*
exit /b %errorlevel%
