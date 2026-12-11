"""翻譯一整個資料夾的漫畫圖片：找字 → （認字）→ 翻譯 → 嵌字。

翻譯有兩種（--engine）：
  claude   預設。整頁圖送給 Claude，認字和翻譯一起做，看得到圖，品質最好；用 Claude API credits
  sakura   全部在本地：manga-ocr 認字 + Sakura 模型翻譯，不用網路、不用錢

用法（雙擊 translate_folder.bat 最簡單）：
  tools/.venv/Scripts/python.exe tools/translate_folder.py [資料夾] [--engine claude|sakura] [--batch] [--step 步驟] [--redo] [--full]

  資料夾    沒給就跳出視窗選
  --batch   （claude）用批次 API：半價，通常幾分鐘到一小時內全部翻好；各頁同時翻，沒有前幾頁的上下文
  --step    只做某幾步，用逗號分開：detect（找字）、ocr（認字，只有 sakura 需要）、translate（翻譯）、typeset（嵌字）。預設全部
  --redo    指定的步驟已經做過的頁也重做
  --full    另外存一份嵌好字的整張圖

看漫畫：書庫根目錄（磁碟下第一層資料夾，例如 E:/manga）的「看漫畫.html」，列出所有翻好的話，點進去讀：
原圖上疊譯文，點對話框單獨切換原文／譯文，T 或右下角按鈕整話開關。每次嵌字完會自動更新。

結果都在「資料夾/翻譯/」：
  _看漫畫.js       這一話給看漫畫網頁用的資料
  layers/*.png     每個對話框一塊透明圖（擦掉原文＋譯文）
  pages.json       每頁的文字框、日文原文（ja）、譯文（zh）。可以直接改 zh，再用 --step typeset 重新嵌字
  _work/*.png      每頁的文字像素遮罩（嵌字時用來擦掉原文）
  1.jpg、2.png…    加 --full 才有：嵌好字的整張圖，檔名跟原圖一樣（png 存 png，其他存 jpg）

術語表：在這一話或漫畫名稱的資料夾放「術語表.txt」，一行一個「日文->中文 #備註」，例如 フリーレン->芙莉蓮
"""
import json
import re
import sys
import time
from pathlib import Path

import cv2
import numpy as np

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


def translate_claude(files, pages, folder, save, redo, batch):
    import anthropic
    from mtlocal import claude_tr
    todo = [f for f in files if f.name in pages and (redo or pages[f.name].get('translated') != 'claude')]
    if not todo:
        return
    glossary = translate.load_glossary(folder, folder.parent)
    tr = claude_tr.ClaudeTranslator(f'{folder.parent.name} / {folder.name}', glossary)
    print(f'== 翻譯（Claude {tr.model}，{len(todo)} 張）' + (f'，術語表 {len(glossary)} 條' if glossary else ''))
    # 接著上次翻：前面已經翻好的頁當上下文
    first = files.index(todo[0])
    for f in files[:first][-3:]:
        zh = [b['zh'] for b in pages.get(f.name, {}).get('blocks', []) if b.get('zh')]
        if zh:
            tr.history.append(' / '.join(zh))

    def boxes_of(f):
        return [b['box'] for b in pages[f.name]['blocks'] if not b.get('extra')]

    def done(f, items, usd):
        claude_tr.apply_items(pages[f.name], items)
        pages[f.name]['translated'] = 'claude'
        pages[f.name]['cost_usd'] = round(usd, 4)
        save()
        print(f'  {f.name}：{len(items)} 段，約 ${usd:.3f}')
        for it in items:
            print(f'      [{it["id"]}] {it["original"]} → {it["text"]}')

    fatal = (anthropic.AuthenticationError, anthropic.PermissionDeniedError, anthropic.BadRequestError,
             anthropic.RateLimitError, anthropic.APIConnectionError)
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
    print(f'  這次翻譯約花 ${tr.spent:.3f}（估算）')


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
    files = sorted((p for p in folder.iterdir() if p.is_file() and p.suffix.lower() in EXTS), key=natural_key)
    if not files:
        sys.exit(f'「{folder}」裡沒有圖片')

    out = folder / OUT
    work = out / '_work'
    work.mkdir(parents=True, exist_ok=True)
    pj = out / 'pages.json'
    pages = json.loads(pj.read_text(encoding='utf-8')) if pj.exists() else {}

    def save():
        pj.write_text(json.dumps(pages, ensure_ascii=False, indent=1), encoding='utf-8')

    mask_of = lambda f: work / (f.stem + '.png')  # noqa: E731
    print(f'{folder}：{len(files)} 張圖，步驟：{"、".join(NAMES[s] for s in steps)}，翻譯用 {engine}{"（批次）" if batch and engine == "claude" else ""}')

    if 'detect' in steps:
        todo = [f for f in files if redo or f.name not in pages or not mask_of(f).exists()]
        if todo:
            print(f'== 找字（{len(todo)} 張）')
            det = detect.Detector()
            for k, f in enumerate(todo, 1):
                img = imread(f)
                boxes, mask = det.run(img)
                imwrite(mask_of(f), mask)
                pages[f.name] = {'size': [img.shape[1], img.shape[0]], 'blocks': [{'box': b} for b in boxes]}
                save()
                print(f'  [{k}/{len(todo)}] {f.name}：{len(boxes)} 個框')

    if 'ocr' in steps:
        todo = [f for f in files if f.name in pages and any(redo or 'ja' not in b for b in pages[f.name]['blocks'])]
        if todo:
            print(f'== 認字（{len(todo)} 張，第一次要載入模型）')
            from PIL import Image
            reader = ocr.Reader()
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
        translate_claude(files, pages, folder, save, redo, batch)

    if 'translate' in steps and engine == 'sakura':
        def need(b):
            return b.get('ja') and ocr.has_japanese(b['ja']) and (redo or not b.get('zh'))
        todo = [f for f in files if f.name in pages and any(need(b) for b in pages[f.name]['blocks'])]
        if todo:
            print(f'== 翻譯（{len(todo)} 張）')
            glossary = translate.load_glossary(folder, folder.parent)
            if glossary:
                print(f'  術語表 {len(glossary)} 條')
            tr = translate.Translator(glossary)
            # 接著上次翻：前面已經翻好的頁當上下文
            first = files.index(todo[0])
            for f in files[:first][-3:]:
                tr.history += [tr.t2s.convert(b['zh']) for b in pages.get(f.name, {}).get('blocks', []) if b.get('zh')]
            server = translate.Server()
            try:
                for k, f in enumerate(todo, 1):
                    blocks = [b for b in pages[f.name]['blocks'] if need(b)]
                    t = time.time()
                    for b, zh in zip(blocks, tr.translate([b['ja'] for b in blocks])):
                        b['zh'] = zh
                    save()
                    print(f'  [{k}/{len(todo)}] {f.name}：{len(blocks)} 段（{time.time() - t:.1f} 秒）')
                    for b in blocks:
                        print(f'      {b["ja"]} → {b["zh"]}')
            finally:
                server.close()

    if 'typeset' in steps:
        # 每個對話框各存一塊透明圖（擦掉原文＋譯文），看漫畫網頁把它們疊在原圖上，可以整頁或單一對話框開關
        lay = out / 'layers'
        lay.mkdir(exist_ok=True)
        todo = [f for f in files if f.name in pages and any(b.get('zh') for b in pages[f.name]['blocks'])]
        if todo:
            print(f'== 嵌字（{len(todo)} 張）')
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
                    dst = out / (f.stem + ('.png' if f.suffix.lower() == '.png' else '.jpg'))
                    pil.convert('RGB').save(dst, quality=92)
                print(f'  [{k}/{len(todo)}] {f.name}：{len(patches)} 塊')
        for f in files:  # 這次沒有譯文的頁：清掉舊的圖層
            if f.name in pages and not any(b.get('zh') for b in pages[f.name]['blocks']):
                pages[f.name].pop('layers', None)
                for old in lay.glob(f'{f.stem}_*.png'):
                    old.unlink()
                if full:  # 整張圖也不要缺頁：原圖照放
                    dst = out / (f.stem + ('.png' if f.suffix.lower() == '.png' else '.jpg'))
                    imwrite(dst, imread(f))
        save()
        html = viewer.write(out, folder, files, pages)
        print(f'== 看漫畫：用瀏覽器打開「{html}」（書庫裡點這一話）')
    print(f'完成，結果在「{out}」')


if __name__ == '__main__':
    main()
