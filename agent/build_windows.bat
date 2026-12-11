@echo off
setlocal

echo [1/5] Menyiapkan environment build Windows untuk FixIt Diagnostic Agent...
if not exist ".venv-agent" (
  python -m venv .venv-agent
)
call .venv-agent\Scripts\activate.bat

echo [2/5] Menginstal dependensi Agent...
pip install --upgrade pip
pip install -r agent\requirements.txt

echo [3/5] Menjalankan pengujian unit Agent...
python -m unittest backend\tests\test_diagnosis.py backend\tests\test_agent.py backend\tests\test_local_diagnosis_sync.py -v
if errorlevel 1 (
  echo Pengujian gagal! Build dibatalkan.
  exit /b 1
)

echo [4/5] Menyiapkan & memvalidasi konfigurasi publik Supabase tertanam...
python agent\prepare_build_config.py --update-embedded
if errorlevel 1 (
  echo Konfigurasi publik Supabase tidak valid atau belum lengkap! Build dibatalkan.
  exit /b 1
)

echo [5/5] Membangun FixIt-Diagnostic-Agent.exe...
pyinstaller --clean --noconfirm agent\build_windows.spec --distpath agent\dist --workpath agent\build
if errorlevel 1 (
  echo Build PyInstaller gagal!
  exit /b 1
)

echo Menguji executable hasil build di folder bersih tanpa .env...
set "CLEAN_TEST_DIR=%TEMP%\fixit_exe_verify_%RANDOM%"
mkdir "%CLEAN_TEST_DIR%"
copy /Y "agent\dist\FixIt-Diagnostic-Agent.exe" "%CLEAN_TEST_DIR%\FixIt-Diagnostic-Agent.exe" >nul
pushd "%CLEAN_TEST_DIR%"
set "FIXIT_SUPABASE_URL="
set "FIXIT_SUPABASE_PUBLISHABLE_KEY="
set "FIXIT_WEB_DASHBOARD_URL="
set "FIXIT_WEB_URL="
set "VITE_SUPABASE_URL="
set "VITE_SUPABASE_PUBLISHABLE_KEY="
FixIt-Diagnostic-Agent.exe --check-config
if errorlevel 1 (
  popd
  rmdir /s /q "%CLEAN_TEST_DIR%"
  echo Verifikasi konfigurasi tertanam pada EXE gagal!
  exit /b 1
)
FixIt-Diagnostic-Agent.exe --self-check
if errorlevel 1 (
  popd
  rmdir /s /q "%CLEAN_TEST_DIR%"
  echo Verifikasi hardware self-check pada EXE gagal!
  exit /b 1
)
popd
rmdir /s /q "%CLEAN_TEST_DIR%"

echo Build portable selesai: agent\dist\FixIt-Diagnostic-Agent.exe
echo Jika Inno Setup (ISCC.exe) terpasang, jalankan: iscc agent\installer\fixit_agent.iss
endlocal
