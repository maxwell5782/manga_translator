"""翻譯一整個資料夾的漫畫圖片：找字 → （認字）→ 翻譯 → 嵌字。

翻譯有兩種（--engine）：
  claude   預設。整頁圖送給 Claude，認字和翻譯一起做，看得到圖，品質最好；用 Claude API credits
  sakura   全部在本地：manga-ocr 認字 + Sakura 模型翻譯，不用網路、不用錢

用法（雙擊 translate_folder.bat 最簡單）：
  tools/.venv/Scripts/python.exe tools/translate_folder.py [資料夾] [--engine claude|sakura] [--batch] [--step 步驟] [--redo] [--full]
  tools/.venv/Scripts/python.exe tools/translate_folder.py 漫畫資料夾 --glossary

  資料夾    沒給就跳出視窗選。可以選一話，也可以選漫畫的資料夾：底下每個子資料夾當一話依序跑，
            模型只載入一次，已經做好的話會跳過
  --batch   （claude）用批次 API：半價，通常幾分鐘到一小時內全部翻好；各頁同時翻，沒有前幾頁的上下文
  --step    只做某幾步，用逗號分開：detect（找字）、ocr（認字，只有 sakura 需要）、translate（翻譯）、typeset（嵌字）。預設全部
  --redo    指定的步驟已經做過的頁也重做
  --full    另外存一份嵌好字的整張圖
  --glossary  不翻譯，只從這部漫畫已經用 Claude 翻好的話整理出術語表（只送文字，很便宜）

看漫畫：書庫根目錄（磁碟下第一層資料夾，例如 E:/manga）的「看漫畫.html」，列出所有翻好的話，點進去讀：
原圖上疊譯文，點畫面上半／下半翻到上一頁／下一頁，點對話框單獨切換原文／譯文，T 或右下角按鈕整話開關；兩種翻譯都有的話，上方可以切換看哪一種。
每次嵌字完會自動更新。

結果都在「資料夾/翻譯/」。找字兩種翻譯共用，譯文各放各的，互不影響：
  _work/detect.json    每頁的文字框
  _work/*.png          每頁的文字像素遮罩（嵌字時用來擦掉原文）
  claude/、sakura/     各自的翻譯結果：
    pages.json         每頁的文字框、日文原文（ja）、譯文（zh）。可以直接改 zh，再用 --step typeset 重新嵌字
    layers/*.png       每個對話框一塊透明圖（擦掉原文＋譯文）
    _看漫畫.js         給看漫畫網頁用的資料
    1.jpg、2.png…      加 --full 才有：嵌好字的整張圖，檔名跟原圖一樣（png 存 png，其他存 jpg）
  舊版放在「翻譯/」的結果，第一次執行時會依每頁是誰翻的自動分過去（原本的 pages.json 備份在 _work/pages.old.json）

術語表：Claude 翻譯時會把每頁出現的人名、地名、專有名詞和譯法自動加進漫畫名稱資料夾的「術語表.txt」，
之後每一頁、每一話都照它翻，名字才會前後一致；譯法不喜歡就直接改那一行，之後都照改過的翻。
也可以自己在這一話或漫畫名稱的資料夾放「術語表.txt」，一行一個「日文->中文 #備註」，例如 フリーレン->芙莉蓮
"""
import json
import re
import shutil
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import requests

sys.path.insert(0, str(Path(__file__).resolve().parent))
from mtlocal import detect, ocr, translate, typeset, viewer  # noqa: E402

EXTS = {'.jpg', '.jpeg', '.png', '.webp', '.bmp'}
OUT = '翻譯'
STEPS = ['detect', 'ocr', 'translate', 'typeset']
NAMES = {'detect': '找字', 'ocr': '認字', 'translate': '翻譯', 'typeset': '嵌字'}


def natural_key(p):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r'(\d+)', p.name)]


def imread(p, flags=cv2.IMREAD_COLOR):
    return cv2.imdecode(np.fromfile(str(p), np.uint8), flags)  # cv2.imread 讀不了中文路徑


def imwrite(p, img, quality=92):
    ext = p.suffix.lower()
    ok, buf = cv2.imencode(ext, img, [cv2.IMWRITE_JPEG_QUALITY, quality] if ext == '.jpg' else [])
    buf.tofile(str(p))


def ask_folder():
    import tkinter as tk
    from tkinter import filedialog
    root = tk.Tk()
    root.withdraw()
    root.attributes('-topmost', True)
    d = filedialog.askdirectory(title='選擇要翻譯的漫畫資料夾')
    root.destroy()
    return d


def series_of(folder):
    """漫畫名稱的資料夾（自動術語表放這裡）：書庫根目錄下第一層；一話直接放在根目錄下就是它自己。"""
    root = viewer.library_root(folder)
    rel = folder.relative_to(root).parts
    return root / rel[0] if rel else folder


def build_glossary(folder):
    """從這部漫畫已經用 Claude 翻好的話，整理出初始術語表（只送文字）。"""
    from mtlocal import claude_tr
    import anthropic
    series = series_of(folder)
    lines = []
    for ep in episodes_of(series):
        P = load_json(ep / OUT / 'claude' / 'pages.json')
        for f in images_in(ep):
            for b in P.get(f.name, {}).get('blocks', []):
                if b.get('zh') and b.get('ja'):
                    lines.append(f'{b["ja"]} => {b["zh"]}')
    if not lines:
        print('這部漫畫還沒有用 Claude 翻好的話，沒有東西可以整理')
        return
    path = series / claude_tr.GLOSSARY
    glossary = translate.load_glossary(series)
    model = claude_tr.load_settings().get('model') or claude_tr.DEFAULT_MODEL
    print(f'== 整理術語表：{len(lines)} 句譯文送給 Claude {model}…')
    client = anthropic.Anthropic(api_key=claude_tr.get_key())
    terms, usage = claude_tr.extract_terms(client, model, series.name, lines, glossary)
    tr = claude_tr.ClaudeTranslator.__new__(claude_tr.ClaudeTranslator)
    tr.model = model
    new = claude_tr.add_terms(path, terms, {claude_tr.term_key(g) for g in glossary})
    for t in new:
        print(f'  {t}')
    print(f'術語表新增 {len(new)} 條，存在「{path}」，約花 ${tr.cost(usage):.3f}')


def translate_claude(files, pages, folder, save, redo, batch):
    import anthropic
    from mtlocal import claude_tr
    todo = [f for f in files if f.name in pages and (redo or pages[f.name].get('translated') != 'claude')]
    if not todo:
        return True, 0.0
    series = series_of(folder)
    glossary = translate.load_glossary(*dict.fromkeys([folder, folder.parent, series]))
    tr = claude_tr.ClaudeTranslator(f'{folder.parent.name} / {folder.name}', glossary,
                                    glossary_file=series / claude_tr.GLOSSARY)
    print(f'== 翻譯（Claude {tr.model}，{len(todo)} 張）' + (f'，術語表 {len(glossary)} 條' if glossary else ''))
    # 接著上次翻：前面已經翻好的頁當上下文
    first = files.index(todo[0])
    for f in files[:first][-3:]:
        zh = [b['zh'] for b in pages.get(f.name, {}).get('blocks', []) if b.get('zh')]
        if zh:
            tr.history.append(' / '.join(zh))

    def boxes_of(f):
        return [b.get('erase') or b['box'] for b in pages[f.name]['blocks'] if not b.get('extra')]

    def done(f, items, usd):
        claude_tr.apply_items(pages[f.name], items)
        pages[f.name]['translated'] = 'claude'
        pages[f.name]['cost_usd'] = round(usd, 4)
        save()
        print(f'  {f.name}：{len(items)} 段，約 ${usd:.3f}')
        for it in items:
            print(f'      [{it["id"]}] {it["original"]} → {it["text"]}')
        for t in getattr(tr, 'new_terms', []):
            print(f'      術語表新增：{t}')
        tr.new_terms = []

    fatal = (anthropic.AuthenticationError, anthropic.PermissionDeniedError, anthropic.BadRequestError,
             anthropic.RateLimitError, anthropic.APIConnectionError)
    ok = False
    try:
        if batch:
            res = tr.translate_batch([(str(i), imread(f), boxes_of(f)) for i, f in enumerate(todo)])
            for i, f in enumerate(todo):
                r = res.get(str(i))
                if isinstance(r, tuple):
                    done(f, *r)
                else:
                    print(f'  {f.name}：翻譯失敗：{r}')
        else:
            for k, f in enumerate(todo, 1):
                print(f'  [{k}/{len(todo)}] {f.name} 翻譯中…')
                try:
                    done(f, *tr.translate_page(imread(f), boxes_of(f)))
                except fatal:
                    raise
                except Exception as e:  # noqa: BLE001  這一頁的問題（例如拒答、回答被截斷）：跳過，繼續下一頁
                    print(f'    翻譯失敗：{e}')
        ok = True
    except anthropic.AuthenticationError:
        print('Claude API 金鑰無效：刪掉 tools/claude_key.json 再執行一次會重新問')
    except anthropic.PermissionDeniedError as e:
        print(f'金鑰沒有權限：{e.message}')
    except anthropic.BadRequestError as e:
        print(f'請求被拒絕（credits 不夠時也是這個錯誤）：{e.message}')
    except anthropic.RateLimitError:
        print('請求太頻繁，重試後還是被限制，等一下再執行（會從沒翻的頁接著翻）')
    except anthropic.APIConnectionError:
        print('連不上 Claude API，請檢查網路')
    print(f'  這一話翻譯約花 ${tr.spent:.3f}（估算）')
    return ok, tr.spent  # ok 是 False：金鑰、credits、網路這類問題，後面的話也會一樣失敗


class Models:
    """模型只在第一次用到時載入，一次跑好幾話時共用，不用每一話重新載入。"""

    def __init__(self):
        self._det = self._reader = self._server = None

    def detector(self):
        if self._det is None:
            self._det = detect.Detector()
        return self._det

    def reader(self):
        if self._reader is None:
            print('  載入認字模型…')
            self._reader = ocr.Reader()
        return self._reader

    def server(self):
        if self._server is None:
            self._server = translate.Server()
        return self._server

    def close(self):
        if self._server:
            self._server.close()
            self._server = None

    def restart_server(self):
        self.close()
        return self.server()


def images_in(folder):
    return sorted((p for p in folder.iterdir() if p.is_file() and p.suffix.lower() in EXTS), key=natural_key)


def episodes_of(folder):
    """資料夾裡有圖：就是一話。沒有圖、底下的子資料夾有圖：選的是漫畫資料夾，每個子資料夾是一話。"""
    if images_in(folder):
        return [folder]
    subs = [d for d in folder.iterdir() if d.is_dir() and d.name != OUT and not d.name.startswith(('_', '.'))]
    return [d for d in sorted(subs, key=natural_key) if images_in(d)]


def main():
    for s in (sys.stdout, sys.stderr):
        # 視窗裡照常顯示；輸出導到檔案時用 UTF-8，日文才不會變亂碼
        s.reconfigure(errors='replace', **({} if s.isatty() else {'encoding': 'utf-8'}))
    argv = sys.argv[1:]
    redo = '--redo' in argv
    batch = '--batch' in argv
    full = '--full' in argv
    engine = argv[argv.index('--engine') + 1] if '--engine' in argv else 'claude'
    if engine not in ('claude', 'sakura'):
        sys.exit(f'不認得的翻譯方式：{engine}（可以用 claude、sakura）')
    # Claude 自己看圖認字，不需要認字那一步
    steps = [s for s in STEPS if not (engine == 'claude' and s == 'ocr')]
    if '--step' in argv:
        steps = [s.strip() for s in argv[argv.index('--step') + 1].split(',')]
        bad = [s for s in steps if s not in STEPS]
        if bad:
            sys.exit(f'不認得的步驟：{bad}（可以用 {", ".join(STEPS)}）')
    pos = [a for i, a in enumerate(argv) if not a.startswith('--') and (i == 0 or argv[i - 1] not in ('--step', '--engine'))]
    folder = Path(pos[0] if pos else ask_folder() or '')
    if not str(folder) or str(folder) == '.' or not folder.is_dir():
        sys.exit('沒有選資料夾')
    if '--glossary' in argv:
        return build_glossary(folder)
    eps = episodes_of(folder)
    if not eps:
        sys.exit(f'「{folder}」和它的子資料夾裡都沒有圖片')
    opts = {'steps': steps, 'engine': engine, 'redo': redo, 'batch': batch, 'full': full,
            'explicit': '--step' in argv, 'single': len(eps) == 1 and eps[0] == folder}
    if not opts['single']:
        print(f'{folder}：{len(eps)} 話（{"、".join(e.name for e in eps)}），已經做好的步驟會跳過')
    models = Models()
    spent = 0.0
    try:
        for k, ep in enumerate(eps, 1):
            if not opts['single']:
                print(f'\n======== [{k}/{len(eps)}] {ep.name} ========')
            ok, usd = run_episode(ep, opts, models)
            spent += usd
            if not ok:
                print('翻譯出了問題，後面的話先不跑；解決後再執行一次會接著做')
                break
    finally:
        models.close()
    if engine == 'claude' and not opts['single'] and spent:
        print(f'\n這次總共約花 ${spent:.3f}（估算）')


ENGINES = ('claude', 'sakura')


def load_json(p):
    return json.loads(p.read_text(encoding='utf-8')) if p.exists() else {}


def save_json(p, data):
    p.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding='utf-8')


def migrate(out):
    """舊版把兩種翻譯混在「翻譯/pages.json」：依每頁是誰翻的，分到 翻譯/claude/、翻譯/sakura/。
    回傳搬了哪幾種翻譯（要重新嵌字）。"""
    old = out / 'pages.json'
    if not old.exists():
        return []
    P = load_json(old)
    work = out / '_work'
    det = load_json(work / 'detect.json')
    split = {e: {} for e in ENGINES}
    for name, page in P.items():
        det.setdefault(name, {'size': page['size'], 'boxes': [b['box'] for b in page['blocks'] if not b.get('extra')]})
        page.pop('layers', None)
        if page.get('translated') == 'claude':
            split['claude'][name] = page
        elif any(b.get('zh') for b in page['blocks']):
            split['sakura'][name] = page
        elif any('ja' in b for b in page['blocks']):  # 本地版認過字、還沒翻：留著認好的字
            split['sakura'][name] = page
    save_json(work / 'detect.json', det)
    moved = []
    for e, pages in split.items():
        if not pages:
            continue
        pj = out / e / 'pages.json'
        pj.parent.mkdir(exist_ok=True)
        cur = load_json(pj)
        save_json(pj, {**pages, **cur})
        if any(any(b.get('zh') for b in p['blocks']) for p in pages.values()):
            moved.append(e)
    shutil.rmtree(out / 'layers', ignore_errors=True)
    (out / viewer.DATA).unlink(missing_ok=True)
    old.replace(work / 'pages.old.json')  # 留一份備份
    return moved


def typeset_engine(folder, files, eng, engine, pages, mask_of, full, save):
    """嵌字：每個對話框各存一塊透明圖（擦掉原文＋譯文）到 翻譯/<翻譯方式>/layers/，再更新看漫畫網頁。"""
    lay = eng / 'layers'
    lay.mkdir(exist_ok=True)
    todo = [f for f in files if f.name in pages and any(b.get('zh') for b in pages[f.name]['blocks'])]
    if todo:
        print(f'== 嵌字（{LABEL[engine]}，{len(todo)} 張）')
        for k, f in enumerate(todo, 1):
            if not mask_of(f).exists():
                print(f'  [{k}/{len(todo)}] {f.name}：沒有遮罩，先跑找字')
                continue
            for old in lay.glob(f'{f.stem}_*.png'):
                old.unlink()
            img = imread(f)
            page = pages[f.name]
            page['layers'] = []
            patches = typeset.layers(img, imread(mask_of(f), cv2.IMREAD_GRAYSCALE), page['blocks'])
            for i, x, y, patch in patches:
                name = f'{f.stem}_{i}.png'
                patch.save(lay / name, optimize=True)
                page['layers'].append({'block': i, 'file': name, 'x': x, 'y': y, 'w': patch.width, 'h': patch.height})
            save()
            if full:  # 也要整張嵌好字的圖：把每一塊貼回原圖
                from PIL import Image
                pil = Image.open(f).convert('RGBA')
                for _, x, y, patch in patches:
                    pil.alpha_composite(patch, (x, y))
                dst = eng / (f.stem + ('.png' if f.suffix.lower() == '.png' else '.jpg'))
                pil.convert('RGB').save(dst, quality=92)
            print(f'  [{k}/{len(todo)}] {f.name}：{len(patches)} 塊')
    for f in files:  # 這次沒有譯文的頁：清掉舊的圖層
        if f.name in pages and not any(b.get('zh') for b in pages[f.name]['blocks']):
            pages[f.name].pop('layers', None)
            for old in lay.glob(f'{f.stem}_*.png'):
                old.unlink()
            if full:  # 整張圖也不要缺頁：原圖照放
                dst = eng / (f.stem + ('.png' if f.suffix.lower() == '.png' else '.jpg'))
                imwrite(dst, imread(f))
    save()
    if not todo:  # 這種翻譯還沒有任何譯文：不要在書庫裡出現一個空的選項
        (eng / viewer.DATA).unlink(missing_ok=True)
        return viewer.library(viewer.library_root(folder))
    return viewer.write(eng, folder, files, pages, engine)


LABEL = {'claude': 'Claude', 'sakura': '本地'}


def run_episode(folder, opts, models):
    """跑一話。回傳 (能不能繼續跑下一話, 這一話 Claude 花了多少)。
    找字的結果兩種翻譯共用（翻譯/_work/）；譯文和圖層各自放在 翻譯/claude/、翻譯/sakura/，互不影響。"""
    steps, engine, redo, batch, full = opts['steps'], opts['engine'], opts['redo'], opts['batch'], opts['full']
    files = images_in(folder)
    changed = False
    ok, usd = True, 0.0

    out = folder / OUT
    work = out / '_work'
    work.mkdir(parents=True, exist_ok=True)
    mask_of = lambda f: work / (f.stem + '.png')  # noqa: E731
    moved = migrate(out)
    if moved:
        print(f'舊版的結果已經分到 {"、".join(f"翻譯/{e}" for e in moved)}')
        for e in moved:
            if e != engine:  # 另一種翻譯也要重新嵌字，網頁才看得到
                eng_e = out / e
                pages_e = load_json(eng_e / 'pages.json')
                typeset_engine(folder, files, eng_e, e, pages_e, mask_of, full,
                               lambda: save_json(eng_e / 'pages.json', pages_e))
    dj = work / 'detect.json'
    det = load_json(dj)
    eng = out / engine
    eng.mkdir(exist_ok=True)
    pj = eng / 'pages.json'
    pages = load_json(pj)

    def save():
        save_json(pj, pages)

    print(f'{folder}：{len(files)} 張圖，步驟：{"、".join(NAMES[s] for s in steps)}，翻譯用 {LABEL[engine]}{"（批次）" if batch and engine == "claude" else ""}')

    if 'detect' in steps:
        todo = [f for f in files if redo or f.name not in det or not mask_of(f).exists()]
        if todo:
            changed = True
            print(f'== 找字（{len(todo)} 張）')
            dmodel = models.detector()
            for k, f in enumerate(todo, 1):
                img = imread(f)
                boxes, mask = dmodel.run(img)
                imwrite(mask_of(f), mask)
                det[f.name] = {'size': [img.shape[1], img.shape[0]], 'boxes': boxes}
                pages.pop(f.name, None)  # 框變了，這種翻譯的這頁要重來
                save_json(dj, det)
                print(f'  [{k}/{len(todo)}] {f.name}：{len(boxes)} 個框')
    # 找好字、這種翻譯還沒碰過的頁：從找字的結果開始
    for f in files:
        if f.name in det and f.name not in pages:
            pages[f.name] = {'size': det[f.name]['size'], 'blocks': [{'box': b} for b in det[f.name]['boxes']]}
    save()

    if 'ocr' in steps:
        todo = [f for f in files if f.name in pages and any(redo or 'ja' not in b for b in pages[f.name]['blocks'])]
        if todo:
            changed = True
            print(f'== 認字（{len(todo)} 張）')
            from PIL import Image
            reader = models.reader()
            for k, f in enumerate(todo, 1):
                img = Image.open(f).convert('RGB')
                mask = imread(mask_of(f), cv2.IMREAD_GRAYSCALE) if mask_of(f).exists() else None
                t = time.time()
                for b in pages[f.name]['blocks']:
                    if redo or 'ja' not in b:
                        b['ja'] = reader.read(img, b['box'], mask)
                        b.pop('zh', None)
                save()
                n = sum(1 for b in pages[f.name]['blocks'] if b['ja'])
                print(f'  [{k}/{len(todo)}] {f.name}：{n} 段（{time.time() - t:.1f} 秒）')

    if 'translate' in steps and engine == 'claude':
        before = sum(1 for p in pages.values() if p.get('translated') == 'claude')
        ok, usd = translate_claude(files, pages, folder, save, redo, batch)
        changed |= sum(1 for p in pages.values() if p.get('translated') == 'claude') != before

    if 'translate' in steps and engine == 'sakura':
        def need(b):
            return (b.get('ja') and ocr.has_japanese(b['ja']) and len(b['ja']) <= translate.MAX_LEN
                    and (redo or not b.get('zh')))
        todo = [f for f in files if f.name in pages and any(need(b) for b in pages[f.name]['blocks'])]
        if todo:
            changed = True
            print(f'== 翻譯（{len(todo)} 張）')
            glossary = translate.load_glossary(folder, folder.parent)
            if glossary:
                print(f'  術語表 {len(glossary)} 條')
            tr = translate.Translator(glossary)
            # 接著上次翻：前面已經翻好的頁當上下文
            first = files.index(todo[0])
            for f in files[:first][-3:]:
                tr.history += [tr.t2s.convert(b['zh']) for b in pages.get(f.name, {}).get('blocks', []) if b.get('zh')]
            models.server()  # 第一次才啟動，之後的話共用
            for k, f in enumerate(todo, 1):
                blocks = [b for b in pages[f.name]['blocks'] if need(b)]
                t = time.time()
                try:
                    zhs = tr.translate([b['ja'] for b in blocks])
                except requests.RequestException as e:
                    # llama-server 卡住或掛了：重開再試一次，還是不行就跳過這頁（再執行一次會補翻）
                    print(f'  [{k}/{len(todo)}] {f.name}：翻譯模型沒有回應（{type(e).__name__}），重新啟動再試一次…')
                    models.restart_server()
                    try:
                        zhs = tr.translate([b['ja'] for b in blocks])
                    except requests.RequestException as e2:
                        print(f'    還是失敗（{type(e2).__name__}），先跳過這頁')
                        continue
                for b, zh in zip(blocks, zhs):
                    b['zh'] = zh
                save()
                print(f'  [{k}/{len(todo)}] {f.name}：{len(blocks)} 段（{time.time() - t:.1f} 秒）')
                for b in blocks:
                    print(f'      {b["ja"]} → {b["zh"]}')

    # 一次跑好幾話時，沒有變動、已經嵌好字的話不用重嵌（單獨選一話、或指定 --step typeset 就一律重嵌）
    need_typeset = opts['single'] or opts['explicit'] or redo or changed or not (eng / viewer.DATA).exists()
    if 'typeset' in steps and not need_typeset:
        print('沒有變動，已經嵌好字，跳過')
    if 'typeset' in steps and need_typeset:
        html = typeset_engine(folder, files, eng, engine, pages, mask_of, full, save)
        print(f'== 看漫畫：用瀏覽器打開「{html}」（書庫裡點這一話）')
    print(f'完成，結果在「{eng}」')
    return ok, usd


if __name__ == '__main__':
    main()
