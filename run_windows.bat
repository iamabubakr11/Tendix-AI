@echo off
setlocal
cd /d "%~dp0"
if not exist "backend\.venv\Scripts\python.exe" (
  echo Сначала запустите setup_windows.bat
  pause
  exit /b 1
)
if not exist "frontend\node_modules" (
  echo Сначала запустите setup_windows.bat
  pause
  exit /b 1
)
start "Tendix AI Backend" cmd /k "cd /d ""%~dp0backend"" && .venv\Scripts\python.exe -m uvicorn app.main:app --host 0.0.0.0 --reload --port 8000"
start "Tendix AI Frontend" cmd /k "cd /d ""%~dp0frontend"" && npm run dev"
timeout /t 4 >nul
start "" http://localhost:5173/
