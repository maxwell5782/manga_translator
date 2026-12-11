"""第 4 步 嵌字：用文字像素遮罩擦掉原文，找出對話框內側，把譯文直排（上到下、右到左）放進去。"""
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

FONTS = ['C:/Windows/Fonts/msjhbd.ttc', 'C:/Windows/Fonts/msjh.ttc', 'C:/Windows/Fonts/mingliu.ttc']
FONT = next((f for f in FONTS if Path(f).exists()), None)
# 直排時要轉 90 度的字：括號、破折號、刪節號、長音
ROTATE = set('「」『』（）《》〈〉【】〔〕()[]<>—―─…‥ー～~-－')
# 不能放在一欄開頭的標點（放到上一欄的最後）
NO_START = set('，。、！？：；」』）》〉】…‥ー～!?,.')
LINE = 1.05   # 直排字距（字級的倍數）
COL = 1.25    # 欄距


def erase(img, mask, boxes):
    """只擦掉框裡的文字像素（往外多擦 3 像素），用周圍的顏色補起來。"""
    region = np.zeros(mask.shape, np.uint8)
    H, W = mask.shape
    for x, y, w, h in boxes:
        x0, y0 = max(0, int(x) - 3), max(0, int(y) - 3)
        x1, y1 = min(W, int(x + w) + 4), min(H, int(y + h) + 4)
        region[y0:y1, x0:x1] = mask[y0:y1, x0:x1]
    region = cv2.dilate(region, np.ones((7, 7), np.uint8))
    return cv2.inpaint(img, region, 3, cv2.INPAINT_TELEA) if region.any() else img


def text_area(img, box):
    """譯文可以放的範圍：對話框（從框中心往外填同色的區域）內側；找不到對話框就用原文的框。"""
    x, y, w, h = box
    H, W = img.shape[:2]
    cx, cy = int(x + w / 2), int(y + h / 2)
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    if gray[cy, cx] < 200:  # 中心不是淺色：不是白底對話框
        return box
    ff = np.zeros((H + 2, W + 2), np.uint8)
    cv2.floodFill(gray.copy(), ff, (cx, cy), 0, 25, 25, cv2.FLOODFILL_MASK_ONLY | cv2.FLOODFILL_FIXED_RANGE | 4)
    ys, xs = np.nonzero(ff[1:-1, 1:-1])
    if not len(xs):
        return box
    bx0, bx1, by0, by1 = xs.min(), xs.max(), ys.min(), ys.max()
    # 填到圖的邊、或大得不像對話框：當作沒有對話框
    if bx0 <= 1 or by0 <= 1 or bx1 >= W - 2 or by1 >= H - 2 or len(xs) > w * h * 8:
        return box
    bw, bh = bx1 - bx0, by1 - by0
    # 對話框多半是橢圓：取內側的方形，再跟原文的框合起來（原文本來就在對話框裡）
    ix0, iy0 = bx0 + bw * 0.15, by0 + bh * 0.12
    ix1, iy1 = bx1 - bw * 0.15, by1 - bh * 0.12
    ux0, uy0 = max(bx0, min(ix0, x)), max(by0, min(iy0, y))
    ux1, uy1 = min(bx1, max(ix1, x + w)), min(by1, max(iy1, y + h))
    return [float(ux0), float(uy0), float(ux1 - ux0), float(uy1 - uy0)]


def columns(text, rows):
    cols, cur = [], ''
    for ch in text:
        if len(cur) >= rows:
            if ch in NO_START:   # 標點不放欄首：擠在這一欄最後
                cur += ch
                continue
            cols.append(cur)
            cur = ''
        cur += ch
    if cur:
        cols.append(cur)
    return cols


def lines_h(text, font, width):
    out, cur = [], ''
    for ch in text:
        if cur and font.getlength(cur + ch) > width and ch not in NO_START:
            out.append(cur)
            cur = ''
        cur += ch
    return out + ([cur] if cur else [])


def draw_char(img, draw, ch, cx, cy, size, font, stroke):
    if ch in ROTATE:
        t = Image.new('RGBA', (size * 2, size * 2), (0, 0, 0, 0))
        ImageDraw.Draw(t).text((size, size), ch, font=font, fill='black', anchor='mm', stroke_width=stroke, stroke_fill='white')
        t = t.rotate(-90)
        img.paste(t, (int(cx - size), int(cy - size)), t)
    else:
        draw.text((cx, cy), ch, font=font, fill='black', anchor='mm', stroke_width=stroke, stroke_fill='white')


def put_text(img, area, text, max_size):
    """img：PIL 圖（直接畫上去）；area：[x, y, w, h]。"""
    x, y, w, h = area
    text = text.strip()
    if not text or w < 6 or h < 6:
        return
    vertical = w < h * 1.8   # 一律直排；明顯橫長的框才橫排（跟網頁版一樣）
    hi = int(max(8, min(max_size, w, h)))
    for size in range(hi, 7, -1):
        font = ImageFont.truetype(FONT, size)
        if vertical:
            rows = max(1, int(h // (size * LINE)))
            cols = columns(text, rows)
            longest = max(len(c) for c in cols)
            if len(cols) * size * COL <= w and longest * size * LINE <= h + size * LINE:
                break
        else:
            ls = lines_h(text, font, w)
            if len(ls) * size * 1.2 <= h:
                break
    draw = ImageDraw.Draw(img)
    stroke = max(1, size // 9)  # 白邊：背景不是白色時也看得清楚
    if vertical:
        step = size * LINE
        total = len(cols) * size * COL
        right = x + w / 2 + total / 2 - size * COL / 2   # 第一欄（最右邊）的中心
        for c, col in enumerate(cols):
            cx = right - c * size * COL
            top = y + (h - len(col) * step) / 2
            for k, ch in enumerate(col):
                draw_char(img, draw, ch, cx, top + k * step + step / 2, size, font, stroke)
    else:
        top = y + (h - len(ls) * size * 1.2) / 2
        for k, ln in enumerate(ls):
            draw.text((x + w / 2, top + k * size * 1.2 + size * 0.6), ln, font=font, fill='black', anchor='mm',
                      stroke_width=stroke, stroke_fill='white')


def typeset(img, mask, blocks):
    """img：BGR 圖；blocks：[{'box': [x,y,w,h], 'zh': '…'}]。回傳嵌好字的 BGR 圖。"""
    todo = [b for b in blocks if b.get('zh')]
    clean = erase(img, mask, [b['box'] for b in todo])
    H, W = img.shape[:2]
    max_size = max(14, round(min(W, H) * 0.035))
    areas = [text_area(clean, b['box']) for b in todo]
    pil = Image.fromarray(cv2.cvtColor(clean, cv2.COLOR_BGR2RGB))
    for b, a in zip(todo, areas):
        put_text(pil, a, b['zh'], max_size)
    return cv2.cvtColor(np.array(pil), cv2.COLOR_RGB2BGR)
