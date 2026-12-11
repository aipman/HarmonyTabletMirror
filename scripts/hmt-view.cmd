@echo off
setlocal
set "ELECTRON_RUN_AS_NODE=1"
"%~dp0HarmonyTabletMirror.exe" "%~dp0resources\app.asar\desktop\view-cli-client.cjs" %*
exit /b %errorlevel%
