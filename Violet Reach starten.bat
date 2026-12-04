@echo off
chcp 65001 >nul
title Violet Reach
netstat -an | findstr /C:":5199" | findstr /C:"LISTENING" >nul
if not errorlevel 1 (
  echo Violet Reach läuft bereits - öffne Browser.
  start http://localhost:5199/
  exit /b
)
cd /d "%~dp0"
echo Pruefe auf Updates...
git pull --ff-only
if errorlevel 1 echo Hinweis: Update uebersprungen - starte lokale Version.
cd web\explore
set "NEED_INSTALL=1"
if exist node_modules\.package-lock.json (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "if ((Get-Item 'node_modules\.package-lock.json').LastWriteTimeUtc -ge (Get-Item 'package-lock.json').LastWriteTimeUtc) { exit 0 } else { exit 1 }"
  if not errorlevel 1 set "NEED_INSTALL=0"
)
if "%NEED_INSTALL%"=="1" (
  echo Installiere oder aktualisiere lokale npm-Abhaengigkeiten...
  call npm install --no-audit --no-fund
  if errorlevel 1 goto npmfail
)
echo Starte Violet Reach - dieses Fenster offen lassen!
start "" powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "$deadline=(Get-Date).AddSeconds(15); while((Get-Date) -lt $deadline){ try { $r=Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:5199/' -TimeoutSec 1; if($r.StatusCode -eq 200){ Start-Process 'http://127.0.0.1:5199/'; exit 0 } } catch {}; Start-Sleep -Milliseconds 250 }; Start-Process 'http://127.0.0.1:5199/'"
set VR_GATE_CACHE_MS=300000
node node_modules\vite\bin\vite.js --port 5199 --strictPort --host 127.0.0.1
goto end
:npmfail
echo FEHLER: npm install fehlgeschlagen. Ist Node.js installiert?
:end
pause
