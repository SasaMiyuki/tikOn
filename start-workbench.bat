@echo off
title Start tikOn Workbench (with Video Tab)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0workbench-control.ps1" -Action start
echo.
pause
