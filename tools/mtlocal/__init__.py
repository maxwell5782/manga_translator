"""本地漫畫翻譯：找字（comic-text-detector）→ 認字（manga-ocr）→ 翻譯（Sakura + OpenCC）→ 嵌字（Pillow）。

每一步讀上一步的結果檔、寫自己的結果檔，可以分開執行，見 tools/translate_folder.py。
"""
from pathlib import Path

TOOLS = Path(__file__).resolve().parent.parent
MODEL_DIR = TOOLS / 'model'
