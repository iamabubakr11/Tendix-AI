@echo off
setlocal
cd /d "%~dp0"
echo ==========================================
echo  Tendix AI - установка зависимостей
echo ==========================================
where py >nul 2>nul
if errorlevel 1 (
  echo Python Launcher не найден. Установите Python 3.11+ и включите Add Python to PATH.
  pause
  exit /b 1
)
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js не найден. Установите Node.js 20.19+ или 22.12+.
  pause
  exit /b 1
)
py -3.12 --version >nul 2>nul
if errorlevel 1 (
  echo Python 3.12 не найден. Установите Python 3.12 x64 с python.org и включите Add Python to PATH.
  pause
  exit /b 1
)
if not exist "backend\.venv" py -3.12 -m venv "backend\.venv"
if errorlevel 1 goto :failed
if not exist "backend\.env" copy "backend\.env.example" "backend\.env" >nul
if not exist "backend\data" mkdir "backend\data"
if not exist "backend\data\uploads" mkdir "backend\data\uploads"
echo.
echo [1/2] Установка Python-зависимостей...
"backend\.venv\Scripts\python.exe" -m pip install --upgrade pip
"backend\.venv\Scripts\python.exe" -m pip install -r "backend\requirements.txt"
if errorlevel 1 goto :failed
echo.
echo [2/2] Установка Frontend-зависимостей...
cd /d "%~dp0frontend"
npm install
if errorlevel 1 goto :failed
echo.
echo Установка завершена. Для запуска используйте run_windows.bat.
pause
exit /b 0
:failed
echo.
echo Установка завершилась с ошибкой. Проверьте сообщения выше.
pause
exit /b 1
