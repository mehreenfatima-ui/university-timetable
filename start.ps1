# One-command start: builds the React app (first run) and serves it together with the API.
#   .\start.ps1            -> http://127.0.0.1:8000
$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
if (-not (Test-Path "$root\backend\.env")) {
  Write-Host "Missing backend\.env - copy backend\.env.example to backend\.env and set DATABASE_URL." -ForegroundColor Red; exit 1
}
if (-not (Test-Path "$root\frontend\dist\index.html")) {
  Push-Location "$root\frontend"; npm install; npm run build; Pop-Location
}
Push-Location "$root\backend"
if (Test-Path ".\venv\Scripts\Activate.ps1") { . .\venv\Scripts\Activate.ps1 }
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
Pop-Location
