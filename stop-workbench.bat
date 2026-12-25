@echo off
title Stop tikOn Workbench
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0workbench-control.ps1" -Action stop
echo.
pause
