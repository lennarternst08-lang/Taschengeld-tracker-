@echo off
rem Baut TrinkgeldSync.exe nach D:\Games\claude\TrinkgeldSync
cd /d "%~dp0"
python -m PyInstaller --noconfirm --clean --onefile --noconsole --name TrinkgeldSync ^
  --add-data "%~dp0setup.html;." --distpath "%~dp0..\..\TrinkgeldSync" --workpath "%TEMP%\tgsync-build" --specpath "%TEMP%\tgsync-build" ^
  trinkgeld_sync.py
