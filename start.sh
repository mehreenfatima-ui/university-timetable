#!/usr/bin/env bash
# One-command start (macOS/Linux): http://127.0.0.1:8000
set -e
root="$(cd "$(dirname "$0")" && pwd)"
[ -f "$root/backend/.env" ] || { echo "Copy backend/.env.example to backend/.env and set DATABASE_URL"; exit 1; }
if [ ! -f "$root/frontend/dist/index.html" ]; then (cd "$root/frontend" && npm install && npm run build); fi
cd "$root/backend"
[ -f venv/bin/activate ] && . venv/bin/activate
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
