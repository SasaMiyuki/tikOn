@echo off
setlocal
title Shut down AI Workbench
set "PYTHONUTF8=1"
set "WORKBENCH_PYTHON=%~dp0venvs\flux-gpu\Scripts\python.exe"
if not exist "%WORKBENCH_PYTHON%" set "WORKBENCH_PYTHON=%~dp0..\venvs\flux-gpu\Scripts\python.exe"
if not exist "%WORKBENCH_PYTHON%" (
  echo Workbench Python environment not found.
  pause
  exit /b 1
)
"%WORKBENCH_PYTHON%" -B "%~dp0work\shutdown.py"
if errorlevel 1 (
  pause
  exit /b 1
)
