@echo off
setlocal
title AI Workbench - FLUX and Kokoro
set "PYTHONUTF8=1"
set "HF_HUB_OFFLINE=1"
set "FLUX_PYTHON=%~dp0venvs\flux-gpu\Scripts\python.exe"
if not exist "%FLUX_PYTHON%" set "FLUX_PYTHON=%~dp0..\venvs\flux-gpu\Scripts\python.exe"
if not exist "%FLUX_PYTHON%" (
  echo FLUX Python environment not found.
  pause
  exit /b 1
)
"%FLUX_PYTHON%" "%~dp0app.py" --open
if errorlevel 1 pause
