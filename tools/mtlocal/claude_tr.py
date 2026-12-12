"""第 3 步 翻譯（Claude 版）：整頁圖連同紅框編號送給 Claude，它認字和翻譯一起做，回傳「幾號框 → 日文 → 繁中」。

跟網頁腳本送 Gemini 的做法一樣（tools/translate_folder.py 用的是本地找字的框）。
金鑰：環境變數 ANTHROPIC_API_KEY，沒有的話讀 tools/claude_key.json，再沒有就跳視窗問（存進那個檔案，不進 git）。
"""
import base64
import json
import os
import time

import cv2
import numpy as np

from . import TOOLS

KEY_FILE = TOOLS / 'claude_key.json'
DEFAULT_MODEL = 'claude-opus-5-5'
EFFORT = 'medium'
MAX_SIDE = 1568            # Claude 看圖的建議最長邊；再大也會被縮小，只是多花錢
FALLBACK_BETA = 'server-side-fallback-2026-07-01'
# 每百萬 token 的美金價格（輸入, 輸出），用來估算花費
PRICES = {
    'claude-opus-5-5': (4.0, 20.0),
    'claude-sonnet-5-5': (2.0, 10.0),
    'claude-haiku-5-5': (0.10, 0.50),
    'claude-fable-5-2': (8.0, 40.0),
}
KANA = set(chr(c) for c in list(range(0x3041, 0x3097)) + list(range(0x30a1, 0x30fb)))

ITEM = {
    'type': 'object',
    'properties': {
        'id': {'type': 'integer'},
        'box_2d': {'type': 'array', 'items': {'type': 'integer'}},
        'original': {'type': 'string'},
        'text': {'type': 'string'},
    },
    'required': ['id', 'box_2d', 'original', 'text'],
    'additionalProperties': False,
}
TERM = {
    'type': 'object',
    'properties': {
        'ja': {'type': 'string'},
        'zh': {'type': 'string'},
        'kind': {'type': 'string'},
    },
    'required': ['ja', 'zh', 'kind'],
    'additionalProperties': False,
}
PAGE_SCHEMA = {
    'type': 'object',
    'properties': {'items': {'type': 'array', 'items': ITEM}, 'terms': {'type': 'array', 'items': TERM}},
    'required': ['items', 'terms'],
    'additionalProperties': False,
}
TERMS_SCHEMA = {
    'type': 'object',
    'properties': {'terms': {'type': 'array', 'items': TERM}},
    'required': ['terms'],
    'additionalProperties': False,
}
TERMS_RULE = ('terms: every proper noun on this page: character names (full names, given names, nicknames and '
              'forms of address that work as names), place names, organization names, and special terms of this '
              "story (powers, creatures, titles). For each give ja (as written), zh (the Chinese you used) and kind "
              "(one of 人名, 地名, 組織, 用語). Do not list ordinary words or sound effects. If a term is in the "
              'glossary, use the glossary translation exactly.')

# ---------- 自動術語表 ----------
GLOSSARY = '術語表.txt'
AUTO_MARK = '# ---- 以下是 Claude 翻譯時自動加的，可以直接改譯法或刪掉；改了之後都會照新的翻 ----'


def term_key(line):
    return line.split('->', 1)[0].strip()


def add_terms(path, terms, known):
    """把還沒有的名詞加到術語表檔案的自動區塊。known：已經有的日文（會一起更新）。回傳新加的行。"""
    new = []
    for t in terms:
        ja, zh = (t.get('ja') or '').strip(), (t.get('zh') or '').strip()
        if not ja or not zh or ja in known or '->' in ja or any(ch in KANA for ch in zh) or len(ja) > 20:
            continue
        known.add(ja)
        kind = (t.get('kind') or '').strip()
        new.append(f'{ja}->{zh}' + (f' #{kind}' if kind else ''))
    if new:
        old = path.read_text(encoding='utf-8-sig') if path.exists() else (
            '# 術語表：一行一個「日文->中文 #備註」，翻譯時名字一律照這裡翻\n')
        if AUTO_MARK not in old:
            old = old.rstrip('\n') + '\n\n' + AUTO_MARK + '\n'
        path.write_text(old.rstrip('\n') + '\n' + '\n'.join(new) + '\n', encoding='utf-8')
    return new
LINES_SCHEMA = {
    'type': 'object',
    'properties': {'lines': {'type': 'array', 'items': {'type': 'string'}}},
    'required': ['lines'],
    'additionalProperties': False,
}


def load_settings():
    try:
        return json.loads(KEY_FILE.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}


def get_key():
    if os.environ.get('ANTHROPIC_API_KEY'):
        return os.environ['ANTHROPIC_API_KEY']
    s = load_settings()
    if s.get('apiKey'):
        return s['apiKey']
    import tkinter as tk
    from tkinter import simpledialog
    root = tk.Tk()
    root.withdraw()
    root.attributes('-topmost', True)
    k = simpledialog.askstring('Claude API 金鑰', '請貼上 Claude API 金鑰\n（到 platform.claude.com/keys/api-keys 建立）', show='*', parent=root)
    root.destroy()
    k = (k or '').strip()
    if k:
        s['apiKey'] = k
        KEY_FILE.write_text(json.dumps(s, ensure_ascii=False, indent=2), encoding='utf-8')
    return k


def sent_size(img):
    """送給 Claude 的圖（縮到最長邊 MAX_SIDE）的寬、高。"""
    h, w = img.shape[:2]
    s = min(1.0, MAX_SIDE / max(w, h))
    return (round(w * s), round(h * s)) if s < 1 else (w, h)


def to_normalized(items, size):
    """Claude 用送出那張圖的像素回報框外文字的位置（比例座標很不準）；換成 0-1000，apply_items 再換回原圖。"""
    W, H = size
    for it in items:
        bx = it.get('box_2d') or []
        if len(bx) == 4 and any(bx):
            it['box_2d'] = [round(bx[0] * 1000 / H), round(bx[1] * 1000 / W), round(bx[2] * 1000 / H), round(bx[3] * 1000 / W)]
    return items


def marked_jpeg(img, boxes):
    """在圖上畫紅框和編號（跟網頁腳本的 markedBase64 一樣），縮到最長邊 1568，回傳 base64 JPEG。"""
    h, w = img.shape[:2]
    s = min(1.0, MAX_SIDE / max(w, h))
    c = cv2.resize(img, (round(w * s), round(h * s)), interpolation=cv2.INTER_AREA) if s < 1 else img.copy()
    H, W = c.shape[:2]
    fs = max(14, round(max(W, H) * 0.016))
    lw = max(2, round(fs / 7))
    for k, (x, y, bw, bh) in enumerate(boxes):
        x0, y0, x1, y1 = x * s, y * s, (x + bw) * s, (y + bh) * s
        cv2.rectangle(c, (int(x0), int(y0)), (int(x1), int(y1)), (0, 0, 230), lw)
        num = str(k + 1)
        lbw, lbh = fs * (0.75 + 0.6 * len(num)), fs * 1.25
        lx = max(0, min(x0 - lbw * 0.35, W - lbw))
        ly = max(0, min(y0 - lbh * 0.35, H - lbh))
        cv2.rectangle(c, (int(lx), int(ly)), (int(lx + lbw), int(ly + lbh)), (0, 0, 220), -1)
        scale = fs / 30
        (tw, th), _ = cv2.getTextSize(num, cv2.FONT_HERSHEY_SIMPLEX, scale, 2)
        cv2.putText(c, num, (int(lx + (lbw - tw) / 2), int(ly + (lbh + th) / 2)), cv2.FONT_HERSHEY_SIMPLEX, scale, (255, 255, 255), 2)
    ok, buf = cv2.imencode('.jpg', c, [cv2.IMWRITE_JPEG_QUALITY, 85])
    return base64.standard_b64encode(buf.tobytes()).decode('ascii')


def build_prompt(title, history, glossary, size=(1000, 1000)):
    ctx = '\n---\n'.join(history[-3:])
    lines = [
        'You are translating one page of a Japanese manga into Traditional Chinese as used in Taiwan (繁體中文、台灣用語).',
        'Find every piece of text a reader needs: speech bubbles, thought bubbles, narration boxes, signs, and handwritten lines.',
        'Ignore furigana (the small ruby text beside kanji), page numbers, and staff credits.',
        'Areas of text that were detected automatically are outlined in red, with a red number label at their top-left corner. '
        'The red marks are not part of the manga: ignore them when reading.',
        'For each piece of text return, in this order:',
        '- id: the number of the red outline around this text, or 0 if the text has no numbered outline. Read the number carefully.',
        f'- box_2d: when id is 0 (or for balloons sharing one outline, see below), [ymin, xmin, ymax, xmax] in pixels of this image, which is {size[0]} px wide and {size[1]} px tall, '
        'tightly covering all of that text; otherwise use [0, 0, 0, 0].',
        '- original: the Japanese text exactly as written (without furigana).',
        "- text: a natural, fluent translation that keeps each character's tone and is about as long as the original. Do not add explanations.",
        'One item per balloon or box: never split one balloon into several items, and never merge two balloons into one item. '
        'Two different items must never use the same id, with one exception: if one red outline covers two or more '
        'separate balloons, give one item per balloon, each with that same id, and for those items also fill in box_2d '
        'for that balloon\'s text.',
        'Text written outside any balloon (inner monologue floating on the background, side notes) is its own separate item: '
        'never combine it with a nearby balloon, even when the same character says both.',
        'The translation must be entirely Traditional Chinese with no Japanese kana at all (e.g. translate えっ as 咦, あら as 哎呀).',
        'Only translate sound effects if they are large and important to the story; keep those very short.',
        'List the items in Japanese reading order (right to left, top to bottom).',
        TERMS_RULE,
        f'Series / chapter (from the folder names): {title}',
    ]
    if glossary:
        lines.append('Always translate these names and terms this way (Japanese->Chinese #note):\n' + '\n'.join(glossary))
    if ctx:
        lines.append(f'Translations of the previous pages, for context and consistent names:\n{ctx}')
    return '\n'.join(lines)


class ClaudeTranslator:
    def __init__(self, title, glossary=(), log=print, glossary_file=None):
        import anthropic
        key = get_key()
        if not key:
            raise RuntimeError('沒有 Claude API 金鑰')
        self.anthropic = anthropic
        self.client = anthropic.Anthropic(api_key=key)
        self.model = load_settings().get('model') or DEFAULT_MODEL
        self.title = title
        self.glossary = list(glossary)
        self.glossary_file = glossary_file
        self.known = {term_key(g) for g in self.glossary}
        self.history = []
        self.log = log
        self.spent = 0.0

    # ---- 花費 ----
    def cost(self, usage, batch=False):
        pin, pout = PRICES.get(self.model, PRICES[DEFAULT_MODEL])
        cache_w = getattr(usage, 'cache_creation_input_tokens', 0) or 0
        cache_r = getattr(usage, 'cache_read_input_tokens', 0) or 0
        usd = (usage.input_tokens * pin + cache_w * pin * 1.25 + cache_r * pin * 0.1 + usage.output_tokens * pout) / 1e6
        return usd * (0.5 if batch else 1.0)

    # ---- 一次請求的內容 ----
    def params(self, b64, size, with_history=True):
        prompt = build_prompt(self.title, self.history if with_history else [], self.glossary, size)
        return dict(
            model=self.model,
            max_tokens=16000,
            output_config={'effort': EFFORT, 'format': {'type': 'json_schema', 'schema': PAGE_SCHEMA}},
            messages=[{'role': 'user', 'content': [
                {'type': 'image', 'source': {'type': 'base64', 'media_type': 'image/jpeg', 'data': b64}},
                {'type': 'text', 'text': prompt},
            ]}],
        )

    @staticmethod
    def parse(msg):
        if msg.stop_reason == 'refusal':
            raise RuntimeError('Claude 拒絕翻譯這一頁')
        if msg.stop_reason == 'max_tokens':
            raise RuntimeError('回答太長被截斷')
        text = next((b.text for b in msg.content if b.type == 'text'), '')
        data = json.loads(text)
        return data['items'], data.get('terms', [])

    def learn(self, terms):
        """這頁出現的新名詞：存進術語表檔案，後面的頁也照這個翻。回傳新加的行。"""
        if not self.glossary_file:
            return []
        new = add_terms(self.glossary_file, terms, self.known)
        self.glossary += new
        return new

    def _create(self, **kw):
        # 遇到安全拒答時，伺服器自動換別的模型重跑（只有即時呼叫能用，批次不行）
        return self.client.beta.messages.create(betas=[FALLBACK_BETA], fallbacks='default', **kw)

    def fix_kana(self, items):
        """譯文裡還有假名的，用純文字再翻一次。"""
        bad = [i for i in items if any(ch in KANA for ch in i['text'])]
        if not bad:
            return 0.0
        prompt = '\n'.join([
            'Translate each of these Japanese manga lines into natural Traditional Chinese as used in Taiwan (繁體中文、台灣用語).',
            "Keep the speaker's tone and keep each about as long as the original.",
            'The output must not contain any Japanese kana. Interjections become Chinese ones (えっ→咦、あら→哎呀、しっかり→振作點).',
            'Return the lines in the same order and the same count as the input.',
            json.dumps([i['original'] or i['text'] for i in bad], ensure_ascii=False),
        ])
        msg = self._create(model=self.model, max_tokens=4000,
                           output_config={'effort': 'low', 'format': {'type': 'json_schema', 'schema': LINES_SCHEMA}},
                           messages=[{'role': 'user', 'content': prompt}])
        try:
            out = json.loads(next(b.text for b in msg.content if b.type == 'text'))['lines']
            for it, t in zip(bad, out):
                if t.strip() and not any(ch in KANA for ch in t):
                    it['text'] = t.strip()
        except (StopIteration, ValueError, KeyError):
            pass
        return self.cost(msg.usage)

    def translate_page(self, img, boxes):
        """即時翻一頁。回傳 (items, 美金)。"""
        size = sent_size(img)
        msg = self._create(**self.params(marked_jpeg(img, boxes), size))
        items, terms = self.parse(msg)
        to_normalized(items, size)
        self.new_terms = self.learn(terms)
        usd = self.cost(msg.usage) + self.fix_kana(items)
        self.spent += usd
        self.history.append(' / '.join(i['text'] for i in items))
        return items, usd

    def translate_batch(self, pages, poll=30):
        """批次翻多頁（半價，但各頁同時翻，沒有前幾頁的上下文）。pages：[(custom_id, img, boxes)]。回傳 {custom_id: (items, 美金) 或 Exception}。"""
        from anthropic.types.message_create_params import MessageCreateParamsNonStreaming
        from anthropic.types.messages.batch_create_params import Request
        sizes = {cid: sent_size(img) for cid, img, _ in pages}
        reqs = [Request(custom_id=cid, params=MessageCreateParamsNonStreaming(**self.params(marked_jpeg(img, boxes), sizes[cid], with_history=False)))
                for cid, img, boxes in pages]
        batch = self.client.messages.batches.create(requests=reqs)
        self.log(f'    已送出批次 {batch.id}（{len(reqs)} 頁），通常幾分鐘到一小時內完成…')
        t0 = time.time()
        while True:
            b = self.client.messages.batches.retrieve(batch.id)
            if b.processing_status == 'ended':
                break
            n = b.request_counts
            self.log(f'    處理中：完成 {n.succeeded + n.errored}/{len(reqs)}（{int(time.time() - t0) // 60} 分鐘）')
            time.sleep(poll)
        out = {}
        for r in self.client.messages.batches.results(batch.id):
            if r.result.type == 'succeeded':
                try:
                    items, terms = self.parse(r.result.message)
                    to_normalized(items, sizes[r.custom_id])
                    self.learn(terms)
                    usd = self.cost(r.result.message.usage, batch=True) + self.fix_kana(items)
                    self.spent += usd
                    out[r.custom_id] = (items, usd)
                except Exception as e:  # noqa: BLE001
                    out[r.custom_id] = e
            else:
                out[r.custom_id] = RuntimeError(f'批次結果：{r.result.type}')
        return out


def extract_terms(client, model, title, lines, glossary):
    """從已經翻好的「日文 → 譯文」整理出名詞和最常用的譯法（建立初始術語表用）。回傳 (terms, usage)。"""
    prompt = '\n'.join([
        f'These are lines from the manga "{title}" with the Traditional Chinese (Taiwan) translations already made, in reading order.',
        'Build a glossary of the proper nouns: character names (full names, given names, nicknames and forms of address '
        'that work as names), place names, organization names, and special terms of this story (powers, creatures, titles).',
        'The same name was sometimes translated in different ways. For each term choose the one translation that should be '
        'used from now on: the most frequent one, unless another is clearly more correct.',
        'For each term give ja (as written in Japanese), zh (the chosen translation) and kind (one of 人名, 地名, 組織, 用語).',
        'Do not list ordinary words or sound effects.',
        ('Terms already in the glossary (keep these, do not list them again):\n' + '\n'.join(glossary)) if glossary else '',
        'Lines (Japanese => Chinese):',
        '\n'.join(lines),
    ])
    msg = client.beta.messages.create(
        betas=[FALLBACK_BETA], fallbacks='default', model=model, max_tokens=16000,
        output_config={'effort': 'low', 'format': {'type': 'json_schema', 'schema': TERMS_SCHEMA}},
        messages=[{'role': 'user', 'content': prompt}])
    text = next((b.text for b in msg.content if b.type == 'text'), '{}')
    return json.loads(text).get('terms', []), msg.usage


def apply_items(page, items):
    """把 Claude 的回答放進 pages.json 的框裡：有編號的放進那個框，沒編號的照它給的位置加一個框。"""
    W, H = page['size']
    page['blocks'] = [b for b in page['blocks'] if not b.get('extra')]  # 重翻：上次加的框先拿掉
    blocks = page['blocks']
    for b in blocks:
        b.pop('zh', None)
        if b.get('erase'):  # 上次拆過：框換回原本找到的
            b['box'] = b.pop('erase')

    def box_of(it):
        bx = it.get('box_2d') or []
        if len(bx) == 4 and bx[2] > bx[0] and bx[3] > bx[1]:
            y0, x0, y1, x1 = (min(1000, max(0, v)) for v in bx)
            return [x0 * W / 1000, y0 * H / 1000, (x1 - x0) * W / 1000, (y1 - y0) * H / 1000]
        return None

    # 一個框裡有好幾個對話框、Claude 分開回報各自的位置：拆成一個對話框一段
    texts = [it for it in items if (it.get('text') or '').strip()]
    count = {}
    for it in texts:
        count[int(it.get('id') or 0)] = count.get(int(it.get('id') or 0), 0) + 1
    first = set()
    for it in texts:
        i = int(it.get('id') or 0)
        if not (1 <= i <= len(blocks)) or count[i] < 2:
            continue
        group = [x for x in texts if int(x.get('id') or 0) == i]
        if not all(box_of(x) for x in group):
            continue  # 沒給位置：照舊合併成一段
        it['split'] = True
        if i not in first:
            first.add(i)
            it['first'] = True
    for it in items:
        text = (it.get('text') or '').strip()
        if not text:
            continue
        i = int(it.get('id') or 0)
        if it.pop('split', False):
            b = blocks[i - 1]
            if it.pop('first', False):  # 第一段：用它自己的位置，擦字範圍還是整個原本的框
                b['erase'] = b.get('erase') or list(b['box'])
                b['box'], b['zh'], b['ja'] = box_of(it), text, it.get('original', '')
            else:
                blocks.append({'box': box_of(it), 'ja': it.get('original', ''), 'zh': text, 'extra': True, 'split': True})
            continue
        if 1 <= i <= len(blocks):
            b = blocks[i - 1]
            if b.get('zh'):  # 同一個框有兩段：合併
                b['zh'] += ('' if b['zh'][-1] in '…！？。，、—!?.,' else '，') + text
                b['ja'] = b.get('ja', '') + it.get('original', '')
            else:
                b['zh'], b['ja'] = text, it.get('original', '')
            continue
        bx = it.get('box_2d') or []
        if len(bx) == 4 and bx[2] > bx[0] and bx[3] > bx[1]:
            y0, x0, y1, x1 = (min(1000, max(0, v)) for v in bx)
            blocks.append({'box': [x0 * W / 1000, y0 * H / 1000, (x1 - x0) * W / 1000, (y1 - y0) * H / 1000],
                           'ja': it.get('original', ''), 'zh': text, 'extra': True})
