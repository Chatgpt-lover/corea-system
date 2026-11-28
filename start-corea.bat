@echo off
cd /d "C:\Users\Ambat\Desktop\System"

:: Start the backend
start "Corea Backend" python Backend\run_server.py

:: Wait for backend to be ready
:wait
timeout /t 2 /nobreak >nul
curl -s http://localhost:8000/ >nul 2>&1
if errorlevel 1 goto wait

:: Open the monitor in the default browser
start "" "http://localhost:8000/monitor"

echo Corea is running on http://localhost:8000/monitor