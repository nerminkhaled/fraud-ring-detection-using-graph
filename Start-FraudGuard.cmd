@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
    echo Install Node.js 20 or newer and try again.
    goto failed
)
where python >nul 2>nul
if errorlevel 1 (
    echo Install Python 3.11 or 3.12 and enable Add Python to PATH.
    goto failed
)
if not exist node_modules\express\package.json goto install
if not exist node_modules\mongoose\package.json goto install
goto python
:install
call npm install --omit=dev --no-audit --no-fund
if errorlevel 1 goto failed
:python
python -c "import numpy, pandas, networkx, scipy, sklearn, xgboost"
if not errorlevel 1 goto launch
if not exist ".venv\Scripts\python.exe" python -m venv .venv
if errorlevel 1 goto failed
".venv\Scripts\python.exe" -m pip install -r requirements.txt
if errorlevel 1 goto failed
".venv\Scripts\python.exe" start-local.py
if errorlevel 1 goto failed
exit /b 0
:launch
python start-local.py
if errorlevel 1 goto failed
exit /b 0
:failed
echo FraudGuard could not start. See the message above.
pause
exit /b 1
