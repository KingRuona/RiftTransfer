@echo off
cd /d "%~dp0"
title RiftTransfer
if not exist ".venv\Scripts\python.exe" (
  echo First time setup: creating the virtual environment...
  python -m venv .venv
  ".venv\Scripts\python.exe" -m pip install -r requirements.txt
)
".venv\Scripts\python.exe" main.py
pause
