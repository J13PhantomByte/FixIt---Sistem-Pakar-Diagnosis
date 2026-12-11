@echo off
setlocal

echo [1/4] Menyiapkan environment build Windows untuk FixIt Diagnostic Agent...
if not exist ".venv-agent" (
  python -m venv .venv-agent
)
call .venv-agent\Scripts\activate.bat

echo [2/4] Menginstal dependensi Agent...
pip install --upgrade pip
pip install -r agent\requirements.txt

echo [3/4] Menjalankan pengujian unit Agent...
python -m unittest backend\tests\test_agent.py -v
if errorlevel 1 (
  echo Pengujian gagal! Build dibatalkan.
  exit /b 1
)

echo [4/4] Menyiapkan konfigurasi publik & membangun FixIt-Diagnostic-Agent.exe...
if not "%FIXIT_SUPABASE_URL%"=="" (
  python -c "import json, os; json.dump({'supabase_url': os.getenv('FIXIT_SUPABASE_URL',''), 'supabase_publishable_key': os.getenv('FIXIT_SUPABASE_PUBLISHABLE_KEY',''), 'web_dashboard_url': os.getenv('FIXIT_WEB_URL','https://fixit-ten-orcin.vercel.app')}, open('agent/build_config.json','w',encoding='utf-8'), indent=2)"
)
pyinstaller --clean --noconfirm agent\build_windows.spec --distpath agent\dist --workpath agent\build
if errorlevel 1 (
  echo Build PyInstaller gagal!
  exit /b 1
)

echo Menguji executable hasil build (--self-check)...
agent\dist\FixIt-Diagnostic-Agent.exe --self-check
if errorlevel 1 (
  echo Verifikasi executable gagal!
  exit /b 1
)

echo Build portable selesai: agent\dist\FixIt-Diagnostic-Agent.exe
echo Jika Inno Setup (ISCC.exe) terpasang, jalankan: iscc agent\installer\fixit_agent.iss
endlocal
