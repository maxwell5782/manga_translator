"""第 2 步 認字：manga-ocr 讀出每個框裡的日文。"""
import re

import numpy as np
from PIL import Image

from . import MODEL_DIR

MODEL = MODEL_DIR / 'manga-ocr-base'
MIN_INK = 0.01  # 框裡文字像素少於 1% 就當作沒有字（manga-ocr 遇到沒字的圖會硬掰一句）


class Reader:
    def __init__(self):
        if not (MODEL / 'config.json').exists():
            raise FileNotFoundError(f'找不到認字模型：{MODEL}')
        from loguru import logger
        logger.remove()  # manga-ocr 的載入訊息不用印
        from manga_ocr import MangaOcr
        self.mocr = MangaOcr(pretrained_model_name_or_path=str(MODEL), force_cpu=True)

    def read(self, img_rgb, box, mask=None):
        """img_rgb：PIL 圖；box：[x, y, w, h]；mask：文字像素（numpy，0/255），用來跳過沒字的框。"""
        x, y, w, h = box
        W, H = img_rgb.size
        if mask is not None:
            sub = mask[int(y):int(y + h), int(x):int(x + w)]
            if sub.size == 0 or (sub > 0).mean() < MIN_INK:
                return ''
        pad = max(4, int(min(w, h) * 0.06))
        crop = img_rgb.crop((max(0, int(x) - pad), max(0, int(y) - pad), min(W, int(x + w) + pad), min(H, int(y + h) + pad)))
        text = self.mocr(crop).strip()
        # manga-ocr 把「…」讀成「．．．」
        return re.sub(r'[．.・･]{2,}', lambda m: '…' * max(1, len(m.group()) // 3), text)


def has_japanese(s):
    return any('぀' <= c <= 'ヿ' or '一' <= c <= '鿿' for c in s)


def load_mask(path):
    import cv2
    m = cv2.imdecode(np.fromfile(str(path), np.uint8), cv2.IMREAD_GRAYSCALE)
    return m
