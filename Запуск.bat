@echo off
setlocal
chcp 65001 >nul
set "PYTHONUTF8=1"
cd /d "%~dp0"

rem ============================================================
rem  Personal task tracker - launcher
rem  Double-click: starts the server and opens the browser.
rem  All Russian instructions are in README.md
rem ============================================================

rem ---- check Python ------------------------------------------------
python --version >nul 2>nul
if not errorlevel 1 goto :python_ok
py -3 --version >nul 2>nul
if errorlevel 1 goto :no_python
set "PY=py -3"
goto :flask_check
:python_ok
set "PY=python"

rem ---- check Flask -------------------------------------------------
:flask_check
%PY% -c "import flask" >nul 2>nul
if not errorlevel 1 goto :run
echo  [*] Flask not found - installing, please wait...
%PY% -m pip install flask
if errorlevel 1 goto :no_flask

:run
echo.
echo  ==================================================
echo    Personal task tracker
echo  --------------------------------------------------
echo    In browser:  http://127.0.0.1:5000
echo    From phone:  the server prints its address below
echo    To stop:     close this window  (or press Ctrl+C)
echo  ==================================================
echo.

rem ---- open the browser after 3 s (while the server starts) --------
start "" /b powershell -NoProfile -Command "Start-Sleep -Seconds 3; Start-Process 'http://127.0.0.1:5000'" >nul 2>nul

rem ---- the server itself -------------------------------------------
%PY% app.py
echo.
echo  [*] Server stopped.
pause
exit /b 0

:no_python
echo.
echo  [X] Python was not found.
echo      Install Python 3.12: https://www.python.org/downloads/
echo      And tick the checkbox "Add python.exe to PATH" during setup.
echo.
pause
exit /b 1

:no_flask
echo.
echo  [X] Could not install Flask. Check your internet connection.
echo      Or install manually:  python -m pip install flask
echo.
pause
exit /b 1
