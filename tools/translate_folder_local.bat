@echo off
chcp 65001 >nul
rem 雙擊執行：選資料夾，用本地模型（manga-ocr 認字 + Sakura 翻譯）翻譯裡面的漫畫圖片，不用網路、不花錢
"%~dp0.venv\Scripts\python.exe" "%~dp0translate_folder.py" --engine sakura %*
pause
