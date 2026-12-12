@echo off
setlocal
cd /d "%~dp0"
title Building RiftTransfer.exe

echo.
echo === RiftTransfer: building RiftTransfer.exe ===
echo.

where python >nul 2>nul
if errorlevel 1 (
  echo Python was not found. Install it from python.org and tick "Add Python to PATH".
  pause
  exit /b 1
)

if not exist ".venv\Scripts\python.exe" (
  echo Creating the virtual environment...
  python -m venv .venv
  if errorlevel 1 goto :failed
)

echo Installing what the build needs...
".venv\Scripts\python.exe" -m pip install --quiet -r requirements.txt -r requirements-build.txt
if errorlevel 1 goto :failed

echo Building. This takes a minute or two...
".venv\Scripts\python.exe" -m PyInstaller --noconfirm --clean --onefile ^
  --name RiftTransfer ^
  --icon rift.ico ^
  --add-data "web;web" ^
  --collect-submodules uvicorn ^
  --collect-submodules anyio ^
  main.py
if errorlevel 1 goto :failed

echo.
echo Done!  Your app is here:  dist\RiftTransfer.exe
echo Copy it anywhere you like. Your received files and pairings are
echo saved in the same folder as the .exe, so keep it in its own folder.
echo.
pause
exit /b 0

:failed
echo.
echo Something went wrong. Scroll up to read the error, and send it to me.
pause
exit /b 1
