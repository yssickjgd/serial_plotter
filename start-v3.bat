@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
where python.exe >nul 2>&1
if errorlevel 1 (
    >&2 echo [V3] Install Python 3.12 or newer and add it to PATH.
    exit /b 1
)
python.exe -m backend.bootstrap %*
exit /b %errorlevel%
