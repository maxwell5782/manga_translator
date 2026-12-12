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


def light_background(gray, mask, box):
    """框裡扣掉文字之後，是不是白底（對話框）。網點、畫面上的字（多半是音效）擦了只會補出一塊髒污。"""
    H, W = gray.shape
    x, y, w, h = box
    x0, y0, x1, y1 = max(0, int(x)), max(0, int(y)), min(W, int(x + w)), min(H, int(y + h))
    bg = gray[y0:y1, x0:x1][mask[y0:y1, x0:x1] == 0]
    return bg.size > 0 and (bg > 200).mean() > 0.85


def regions_of(img, mask, blocks):
    """每個框要擦掉的文字像素（往外多擦 3 像素）。
    框互相重疊時（例如 Claude 另外框的音效字把對話框包在裡面），一個像素只歸最小的那個框，
    不然大框的圖層會把小框寫好的譯文擦掉。不在白底上的額外框不擦，只寫譯文。"""
    H, W = mask.shape
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    owner = np.full(mask.shape, -1, np.int32)
    # 擦的範圍：一般是框本身；一個框被拆成幾個對話框時（erase），第一段負責擦整個原本的框
    area = lambda b: b.get('erase') or b['box']  # noqa: E731
    order = sorted(range(len(blocks)), key=lambda k: -area(blocks[k])[2] * area(blocks[k])[3])
    for k in order:  # 大的先放，小的後放蓋過去
        b = blocks[k]
        if b.get('extra') and not light_background(gray, mask, b['box']):
            continue
        x, y, w, h = area(b)
        x0, y0 = max(0, int(x) - 3), max(0, int(y) - 3)
        x1, y1 = min(W, int(x + w) + 4), min(H, int(y + h) + 4)
        owner[y0:y1, x0:x1] = k
    out = []
    kernel = np.ones((7, 7), np.uint8)
    for k in range(len(blocks)):
        r = np.where((owner == k) & (mask > 0), 255, 0).astype(np.uint8)
        out.append(cv2.dilate(r, kernel) if r.any() else r)
    return out


def erase(img, regions):
    """擦掉文字像素，用周圍的顏色補起來。"""
    region = np.zeros(img.shape[:2], np.uint8)
    for r in regions:
        region |= r
    return cv2.inpaint(img, region, 3, cv2.INPAINT_TELEA) if region.any() else img


def inside(blocks, img):
    """把框裁到圖片範圍內（AI 回報的框可能超出圖片邊緣）。"""
    H, W = img.shape[:2]
    out = []
    for b in blocks:
        x, y, w, h = b['box']
        x0, y0 = min(max(0, x), W - 1), min(max(0, y), H - 1)
        x1, y1 = min(max(x0 + 1, x + w), W), min(max(y0 + 1, y + h), H)
        out.append({**b, 'box': [x0, y0, x1 - x0, y1 - y0]})
    return out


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
    # 填到的只是框裡的一小塊白色（例如畫面上的字，中心剛好落在白色的地方）：不是包住原文的對話框
    if (bx1 - bx0) < w * 0.6 or (by1 - by0) < h * 0.6:
        return box
    bw, bh = bx1 - bx0, by1 - by0
    # 對話框多半是橢圓：取內側的方形，再跟原文的框合起來（原文本來就在對話框裡）
    ix0, iy0 = bx0 + bw * 0.15, by0 + bh * 0.12
    ix1, iy1 = bx1 - bw * 0.15, by1 - bh * 0.12
    ux0, uy0 = max(bx0, min(ix0, x)), max(by0, min(iy0, y))
    ux1, uy1 = min(bx1, max(ix1, x + w)), min(by1, max(iy1, y + h))
    return [float(ux0), float(uy0), float(ux1 - ux0), float(uy1 - uy0)]


def separate(area, box, others):
    """兩個對話框連在一起時（例如用尾巴相連），往外找到的範圍會把隔壁的框也包進來，兩句譯文就疊在一起。
    碰到別的框就從兩框中間切開，只留自己這一側。"""
    ax0, ay0, aw, ah = area
    ax1, ay1 = ax0 + aw, ay0 + ah
    x, y, w, h = box
    for ox, oy, ow, oh in others:
        if ox >= ax1 or ox + ow <= ax0 or oy >= ay1 or oy + oh <= ay0:
            continue
        cuts = []
        if ox + ow <= x:          # 別的框在左邊
            cuts.append((max(ax0, (ox + ow + x) / 2), ay0, ax1, ay1))
        if ox >= x + w:           # 右邊
            cuts.append((ax0, ay0, min(ax1, (x + w + ox) / 2), ay1))
        if oy + oh <= y:          # 上面
            cuts.append((ax0, max(ay0, (oy + oh + y) / 2), ax1, ay1))
        if oy >= y + h:           # 下面
            cuts.append((ax0, ay0, ax1, min(ay1, (y + h + oy) / 2)))
        if not cuts:
            # 兩個框本身就重疊（大框把小框包住）：大的那個避開小框，小的不動
            if ow * oh >= w * h:
                continue
            cuts = [(ax0, ay0, ox, ay1), (ox + ow, ay0, ax1, ay1), (ax0, ay0, ax1, oy), (ax0, oy + oh, ax1, ay1)]
            cuts = [c for c in cuts if c[2] - c[0] > 8 and c[3] - c[1] > 8]
            if not cuts:
                continue
        ax0, ay0, ax1, ay1 = max(cuts, key=lambda c: (c[2] - c[0]) * (c[3] - c[1]))
    return [ax0, ay0, ax1 - ax0, ay1 - ay0]


def trim(gray, area, box):
    """範圍的邊緣如果不是白底（伸出對話框、蓋到人物），往內縮；最多縮到原文的框。"""
    H, W = gray.shape
    x0, y0 = max(0, int(area[0])), max(0, int(area[1]))
    x1, y1 = min(W, int(area[0] + area[2])), min(H, int(area[1] + area[3]))
    bx0, by0, bx1, by1 = int(box[0]), int(box[1]), int(box[0] + box[2]), int(box[1] + box[3])
    # 最多縮到原文的框；範圍被切過、不包含原文的框時，最多縮到一半
    bx0, bx1 = min(bx0, int(x0 + (x1 - x0) * 0.25)), max(bx1, int(x1 - (x1 - x0) * 0.25))
    by0, by1 = min(by0, int(y0 + (y1 - y0) * 0.25)), max(by1, int(y1 - (y1 - y0) * 0.25))
    dark = gray < 160

    def bad(a):
        return a.size and a.mean() > 0.04

    for _ in range(4000):
        moved = False
        if y1 - 1 > by1 and bad(dark[y1 - 1, x0:x1]):
            y1 -= 1; moved = True
        if y0 < by0 and bad(dark[y0, x0:x1]):
            y0 += 1; moved = True
        if x1 - 1 > bx1 and bad(dark[y0:y1, x1 - 1]):
            x1 -= 1; moved = True
        if x0 < bx0 and bad(dark[y0:y1, x0]):
            x0 += 1; moved = True
        if not moved:
            break
    return [float(x0), float(y0), float(x1 - x0), float(y1 - y0)]


def areas_of(clean, boxes):
    """每個框的譯文範圍：彼此不重疊，也不伸出白底。"""
    gray = cv2.cvtColor(clean, cv2.COLOR_BGR2GRAY)
    return [trim(gray, separate(text_area(clean, b), b, boxes[:k] + boxes[k + 1:]), b) for k, b in enumerate(boxes)]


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


def layers(img, mask, blocks):
    """每個有譯文的框各做一塊透明圖：擦掉原文的地方加上譯文，其他地方透明。
    回傳 [(blocks 裡的編號, x, y, RGBA 的 PIL 圖)]，疊在原圖的 (x, y) 就跟嵌好字的整張圖一樣。"""
    blocks = inside(blocks, img)
    idx = [i for i, b in enumerate(blocks) if b.get('zh')]
    if not idx:
        return []
    regions = regions_of(img, mask, [blocks[i] for i in idx])
    clean = erase(img, regions)
    H, W = img.shape[:2]
    max_size = max(14, round(min(W, H) * 0.035))
    clean_rgb = cv2.cvtColor(clean, cv2.COLOR_BGR2RGB)
    areas = areas_of(clean, [blocks[i]['box'] for i in idx])
    out = []
    for i, area, region in zip(idx, areas, regions):
        b = blocks[i]
        text = Image.new('RGBA', (W, H), (0, 0, 0, 0))
        put_text(text, area, b['zh'], max_size)
        talpha = np.array(text)[:, :, 3]
        ys, xs = np.nonzero((region > 0) | (talpha > 0))
        if not len(xs):
            continue
        x0, y0, x1, y1 = xs.min(), ys.min(), xs.max() + 1, ys.max() + 1
        rgba = np.dstack([clean_rgb[y0:y1, x0:x1], np.where(region[y0:y1, x0:x1] > 0, 255, 0).astype(np.uint8)])
        patch = Image.alpha_composite(Image.fromarray(rgba, 'RGBA'), text.crop((x0, y0, x1, y1)))
        out.append((i, int(x0), int(y0), patch))
    return out


def typeset(img, mask, blocks):
    """img：BGR 圖；blocks：[{'box': [x,y,w,h], 'zh': '…'}]。回傳嵌好字的 BGR 圖。"""
    todo = [b for b in inside(blocks, img) if b.get('zh')]
    clean = erase(img, regions_of(img, mask, todo))
    H, W = img.shape[:2]
    max_size = max(14, round(min(W, H) * 0.035))
    areas = areas_of(clean, [b['box'] for b in todo])
    pil = Image.fromarray(cv2.cvtColor(clean, cv2.COLOR_BGR2RGB))
    for b, a in zip(todo, areas):
        put_text(pil, a, b['zh'], max_size)
    return cv2.cvtColor(np.array(pil), cv2.COLOR_RGB2BGR)
