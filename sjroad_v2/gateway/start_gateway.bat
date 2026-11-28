@echo off
rem AcciSense camera gateway: double-click this file, or run it from any terminal.
rem Windows blocks .ps1 scripts by default; this runs start_gateway.ps1 with that check bypassed for this run only.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start_gateway.ps1" %*
if errorlevel 1 pause
