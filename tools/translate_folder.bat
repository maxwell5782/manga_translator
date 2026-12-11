@echo off
rem 雙擊執行：選資料夾，本地翻譯裡面的漫畫圖片，存到「翻譯」子資料夾
chcp 65001 >nul
"%~dp0.venv\Scripts\python.exe" "%~dp0translate_folder.py" %*
pause
