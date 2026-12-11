"""看漫畫網頁：書庫根目錄（例如 E:/manga）只放一個「看漫畫.html」。
打開先看到書庫（每部漫畫、每一話），點進去就在同一頁讀：原圖上疊每個對話框的譯文圖層，可以整話或單一對話框開關。

每一話每種翻譯（claude、sakura）各一個資料檔「翻譯/<翻譯方式>/_看漫畫.js」（每頁的大小和圖層位置），
閱讀時可以切換看哪一種的譯文；書庫清單在根目錄的「_書庫.js」。
用 <script> 載入資料（不是 fetch），所以直接雙擊用 file:// 打開也能用。
"""
import html
import json
import re
import sys
from pathlib import Path
from urllib.parse import quote

NAME = '看漫畫.html'
DATA = '_看漫畫.js'
LIB = '_書庫.js'
OUT_DIR = '翻譯'
LABELS = {'claude': 'Claude', 'sakura': '本地'}


def library_root(folder):
    """書庫的根目錄：磁碟下的第一層資料夾（例如 E:/manga/某漫畫/第1話 → E:/manga）。"""
    folder = folder.resolve()
    parts = folder.parents
    return parts[len(parts) - 2] if len(parts) >= 2 else folder


def url(rel):
    return '/'.join(quote(p) for p in Path(rel).parts)


def write(eng, folder, files, pages, engine):
    """eng：翻譯/<翻譯方式> 資料夾；原圖在 folder。寫這一話這種翻譯的資料檔和封面，再更新書庫。回傳書庫網頁路徑。"""
    root = library_root(folder)
    folder = folder.resolve()
    rel = folder.relative_to(root)
    base = url(rel) + '/' if rel.parts else ''
    data = []
    for f in files:
        p = pages.get(f.name, {})
        w, h = p.get('size') or [0, 0]
        if not w:  # 還沒找字的頁：讀圖拿大小
            from PIL import Image
            with Image.open(f) as im:
                w, h = im.size
        blocks = p.get('blocks', [])
        layers = []
        for l in p.get('layers', []):
            b = blocks[l['block']] if l['block'] < len(blocks) else {}
            layers.append({'src': base + quote(OUT_DIR) + '/' + quote(engine) + '/layers/' + quote(l['file']),
                           'x': l['x'], 'y': l['y'], 'w': l['w'], 'h': l['h'],
                           'ja': b.get('ja', ''), 'zh': b.get('zh', '')})
        data.append({'src': base + quote(f.name), 'w': w, 'h': h, 'layers': layers})
    js = json.dumps(data, ensure_ascii=False).replace('</', '<\\/')
    key = json.dumps(rel.as_posix() + '#' + engine, ensure_ascii=False)
    (eng / DATA).write_text(f'MT_EPISODE({key}, {js});\n', encoding='utf-8')
    cover(files[0], eng.parent / '_work' / 'cover.jpg')
    for old in (eng.parent / NAME, eng.parent / DATA):  # 舊版的網頁、資料檔：不用了
        old.unlink(missing_ok=True)
    return library(root)


def cover(src, dst):
    from PIL import Image
    with Image.open(src) as im:
        im = im.convert('RGB')
        im.thumbnail((360, 520))
        dst.parent.mkdir(parents=True, exist_ok=True)
        im.save(dst, quality=82)


def natural_key(s):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r'(\d+)', s)]


def library(root):
    """在根目錄寫看漫畫.html 和 _書庫.js：找出底下所有翻好的話（有 翻譯/_看漫畫.js 的資料夾）。"""
    found = {}
    for d in root.rglob(f'{OUT_DIR}/*/{DATA}'):
        engine = d.parent.name
        if engine not in LABELS:
            continue
        ep = d.parent.parent.parent
        rel = ep.relative_to(root)
        base = url(rel) + '/' if rel.parts else ''
        e = found.get(ep)
        if e is None:
            parts = rel.parts or (root.name,)
            e = found[ep] = {
                'path': rel.as_posix(),
                'series': parts[0],
                'title': ' / '.join(parts[1:]) or parts[0],
                'cover': base + quote(OUT_DIR) + '/_work/cover.jpg',
                'pages': 0,
                'time': 0,
                'engines': {},
            }
        e['engines'][engine] = base + quote(OUT_DIR) + '/' + quote(engine) + '/' + quote(DATA)
        e['time'] = max(e['time'], int(d.stat().st_mtime))
        try:
            e['pages'] = max(e['pages'], len(json.loads((d.parent / 'pages.json').read_text(encoding='utf-8'))))
        except (OSError, ValueError):
            pass
    eps = list(found.values())
    for e in eps:  # Claude 排前面
        e['engines'] = {k: e['engines'][k] for k in LABELS if k in e['engines']}
    eps.sort(key=lambda e: natural_key(e['path']))
    js = 'window.LIBRARY = ' + json.dumps(eps, ensure_ascii=False, indent=0).replace('</', '<\\/') + ';\n'
    (root / LIB).write_text(js, encoding='utf-8')
    dst = root / NAME
    dst.write_text(PAGE.replace('__TITLE__', html.escape(root.name or str(root)))
                   .replace('__LABELS__', json.dumps(LABELS, ensure_ascii=False)), encoding='utf-8')
    return dst


PAGE = '''<!DOCTYPE html>
<html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>看漫畫 - __TITLE__</title>
<style>
  body { margin: 0; background: #1e1e1e; color: #eee; font-family: "Microsoft JhengHei", sans-serif; }
  a { color: #ffb066; text-decoration: none; cursor: pointer; }
  a:hover { text-decoration: underline; }
  /* 書庫 */
  header { padding: 18px 24px 4px; display: flex; gap: 16px; align-items: baseline; flex-wrap: wrap; }
  h1 { margin: 0; font-size: 24px; }
  #q { font: inherit; padding: 6px 12px; border-radius: 16px; border: 1px solid #555; background: #2a2a2a; color: #eee; }
  .sort { color: #aaa; font-size: 14px; }
  .sort button { font: inherit; background: none; border: 0; color: #aaa; cursor: pointer; padding: 2px 6px; }
  .sort button.on { color: #ffb066; }
  section { padding: 8px 24px 16px; }
  h2 { font-size: 19px; margin: 12px 0 10px; color: #ffb066; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 16px; }
  a.ep { color: #ddd; font-size: 14px; text-decoration: none; }
  a.ep img { width: 100%; aspect-ratio: 360 / 520; object-fit: cover; border-radius: 6px; display: block;
    background: #333; transition: transform .12s; }
  a.ep:hover img { transform: scale(1.03); }
  a.ep .n { margin-top: 6px; }
  a.ep .m { color: #888; font-size: 12px; }
  .tag { display: inline-block; font-size: 11px; padding: 0 6px; border-radius: 8px; margin-right: 4px;
    background: #3a3a3a; color: #ffb066; }
  #eng { display: inline-flex; border: 1px solid #555; border-radius: 14px; overflow: hidden; }
  #eng button { font: inherit; font-size: 13px; border: 0; padding: 3px 10px; background: none; color: #bbb; cursor: pointer; }
  #eng button.on { background: #ff7a00; color: #fff; }
  .empty { color: #888; padding: 24px; }
  /* 閱讀 */
  #reader { background: #2b2b2b; min-height: 100vh; }
  #nav { position: sticky; top: 0; z-index: 5; display: flex; gap: 16px; align-items: center; justify-content: center;
    flex-wrap: wrap; padding: 8px; background: rgba(20,20,20,.92); font-size: 15px; }
  #nav .t { color: #fff; }
  .pg { position: relative; max-width: 900px; margin: 0 auto 6px; line-height: 0; }
  .pg > img.base { width: 100%; display: block; background: #444; }
  /* 整頁顯示：每頁縮到剛好一個畫面高 */
  body.fit .pg { max-width: min(900px, calc((100vh - var(--navh, 44px) - 6px) * var(--ar, .7))); }
  #pages { cursor: pointer; }
  .ly { position: absolute; cursor: pointer; transition: opacity .12s; }
  .ly.off { opacity: 0; }
  .ly:hover { outline: 2px solid rgba(255, 120, 0, .7); }
  #end { display: flex; justify-content: center; gap: 24px; padding: 24px; font-size: 17px; }
  #bar { position: fixed; right: 16px; bottom: 16px; display: flex; gap: 8px; align-items: center; }
  #bar button { font: inherit; font-size: 16px; padding: 10px 16px; border: 0; border-radius: 22px;
    background: #ff7a00; color: #fff; cursor: pointer; box-shadow: 0 2px 8px rgba(0,0,0,.4); }
  #bar button.off { background: #666; }
  #tip { color: #ccc; font-size: 13px; background: rgba(0,0,0,.55); padding: 4px 10px; border-radius: 12px; }
</style></head>
<body>
<div id="home">
  <header><h1>漫畫書庫</h1><input id="q" placeholder="搜尋漫畫"><span class="sort">排序
    <button data-s="name" class="on">名稱</button><button data-s="time">最近翻譯</button></span></header>
  <div id="list"></div>
</div>
<div id="reader" hidden>
  <div id="nav"></div>
  <div id="pages"></div>
  <div id="end"></div>
  <div id="bar"><span id="tip">點畫面上半／下半：上一頁／下一頁　點對話框：切換原文　T：全部開關</span><button id="fit">整頁</button><button id="all">譯：開</button></div>
</div>
<script src="_書庫.js"></script>
<script>
const lib = window.LIBRARY || [];
const LABELS = __LABELS__;
// 要看哪一種翻譯：記住上次選的；這一話沒有那種就用有的那種
let engine = localStorage.getItem('mt-engine') || 'claude';
function engineOf(e) {
  return e.engines[engine] ? engine : Object.keys(e.engines)[0];
}
const $ = (id) => document.getElementById(id);

// ---------- 書庫 ----------
let sortBy = 'name';
function renderHome() {
  const q = $('q').value.trim().toLowerCase();
  const list = $('list');
  list.textContent = '';
  const groups = new Map();
  for (const e of lib) {
    if (q && !e.path.toLowerCase().includes(q)) continue;
    if (!groups.has(e.series)) groups.set(e.series, []);
    groups.get(e.series).push(e);
  }
  const names = [...groups.keys()];
  if (sortBy === 'time') {
    const last = (n) => Math.max(...groups.get(n).map((e) => e.time));
    names.sort((a, b) => last(b) - last(a));
  }
  if (!names.length) {
    list.innerHTML = '<div class="empty">還沒有翻好的漫畫。用 translate_folder.bat 翻譯一話之後，這裡就會出現。</div>';
    return;
  }
  for (const name of names) {
    const sec = document.createElement('section');
    const h = document.createElement('h2');
    h.textContent = name + '（' + groups.get(name).length + ' 話）';
    const grid = document.createElement('div');
    grid.className = 'grid';
    for (const e of groups.get(name)) {
      const a = document.createElement('a');
      a.className = 'ep';
      a.href = '#' + encodeURIComponent(e.path);
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.src = e.cover;
      img.alt = '';
      const n = document.createElement('div');
      n.className = 'n';
      n.textContent = e.title;
      const m = document.createElement('div');
      m.className = 'm';
      m.textContent = e.pages + ' 頁・' + new Date(e.time * 1000).toLocaleDateString();
      const tags = document.createElement('div');
      for (const k of Object.keys(e.engines)) {
        const t = document.createElement('span');
        t.className = 'tag';
        t.textContent = LABELS[k] || k;
        tags.appendChild(t);
      }
      a.append(img, n, m, tags);
      grid.appendChild(a);
    }
    sec.append(h, grid);
    list.appendChild(sec);
  }
}
$('q').addEventListener('input', renderHome);
for (const b of document.querySelectorAll('.sort button')) {
  b.addEventListener('click', () => {
    sortBy = b.dataset.s;
    for (const x of document.querySelectorAll('.sort button')) x.classList.toggle('on', x === b);
    renderHome();
  });
}

// ---------- 閱讀 ----------
const loaded = new Map();   // 每一話的資料：用 <script> 載入 翻譯/_看漫畫.js，它會呼叫 MT_EPISODE
const waiting = new Map();
window.MT_EPISODE = (path, pages) => {  // path：「漫畫/話#翻譯方式」
  loaded.set(path, pages);
  (waiting.get(path) || []).forEach((f) => f(pages));
  waiting.delete(path);
};
function loadEpisode(e, eng) {
  const key = e.path + '#' + eng;
  if (loaded.has(key)) return Promise.resolve(loaded.get(key));
  return new Promise((resolve, reject) => {
    if (!waiting.has(key)) waiting.set(key, []);
    waiting.get(key).push(resolve);
    const s = document.createElement('script');
    s.src = e.engines[eng];
    s.onerror = () => reject(new Error('讀不到這一話的資料，可能被搬走或刪掉了'));
    document.head.appendChild(s);
  });
}
function link(text, href) {
  const a = document.createElement('a');
  a.textContent = text;
  a.href = href;
  return a;
}
let on = true;
function setAll(v) {
  on = v;
  for (const e of document.querySelectorAll('.ly')) e.classList.toggle('off', !on);
  $('all').textContent = on ? '譯：開' : '譯：關';
  $('all').classList.toggle('off', !on);
}
$('all').addEventListener('click', () => setAll(!on));
addEventListener('keydown', (ev) => {
  if ($('reader').hidden || ev.target === $('q')) return;
  if ((ev.key === 't' || ev.key === 'T') && !ev.ctrlKey && !ev.metaKey && !ev.altKey) setAll(!on);
});

// ---------- 翻頁：點畫面上半到上一頁、下半到下一頁 ----------
// 一頁比畫面高時，先把這一頁沒看到的部分捲出來，再到下一頁
function navH() {
  return $('nav').getBoundingClientRect().height;
}
function flip(dir) {
  const top = navH(), bottom = innerHeight;
  const pgs = [...document.querySelectorAll('.pg')];
  if (!pgs.length) return;
  const rects = pgs.map((p) => p.getBoundingClientRect());
  // 目前這頁：畫面上方（導覽列下面）所在的那一頁
  let i = rects.findIndex((r) => r.bottom > top + 4);
  if (i < 0) i = pgs.length - 1;
  const r = rects[i];
  let y = null;  // 要把哪個位置捲到導覽列下面（相對於畫面）
  if (dir > 0) {
    if (r.bottom > bottom + 4) y = Math.min(top + (bottom - top) * 0.9, r.bottom - (bottom - top));
    else if (i + 1 < pgs.length) y = rects[i + 1].top;
    else return $('end').scrollIntoView();
  } else {
    if (r.top < top - 4) y = Math.max(top - (bottom - top) * 0.9, r.top);
    else if (i > 0) {
      const p = rects[i - 1];  // 上一頁：比畫面高就停在它的最後一段
      y = p.height > bottom - top ? p.bottom - (bottom - top) : p.top;
    } else y = r.top;
  }
  scrollBy(0, y - top);
}
$('pages').addEventListener('click', (ev) => {
  if (ev.target.classList.contains('ly')) return;  // 點對話框是切換原文／譯文
  flip(ev.clientY < (navH() + innerHeight) / 2 ? -1 : 1);
});
addEventListener('keydown', (ev) => {
  if ($('reader').hidden || ev.target === $('q') || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (ev.key === 'ArrowRight' || ev.key === 'PageDown' || ev.key === ' ' && !ev.shiftKey) { ev.preventDefault(); flip(1); }
  else if (ev.key === 'ArrowLeft' || ev.key === 'PageUp' || ev.key === ' ' && ev.shiftKey) { ev.preventDefault(); flip(-1); }
});
// 整頁顯示（記住）
function setFit(v) {
  document.body.classList.toggle('fit', v);
  $('fit').classList.toggle('off', !v);
  localStorage.setItem('mt-fit', v ? '1' : '');
  document.body.style.setProperty('--navh', navH() + 'px');
}
$('fit').addEventListener('click', () => {
  const pg = [...document.querySelectorAll('.pg')].find((p) => p.getBoundingClientRect().bottom > navH() + 4);
  setFit(!document.body.classList.contains('fit'));
  if (pg) scrollBy(0, pg.getBoundingClientRect().top - navH());  // 切換後停在同一頁
});
setFit(!!localStorage.getItem('mt-fit'));

async function openEpisode(e, keepScroll) {
  $('home').hidden = true;
  $('reader').hidden = false;
  const eps = lib.filter((x) => x.series === e.series);
  const i = eps.indexOf(e);
  const prev = eps[i - 1], next = eps[i + 1];
  document.title = e.path.replaceAll('/', ' / ');
  const nav = $('nav'), end = $('end');
  nav.textContent = '';
  end.textContent = '';
  nav.append(link('← 書庫', '#'));
  if (prev) nav.append(link('‹ ' + prev.title, '#' + encodeURIComponent(prev.path)));
  const t = document.createElement('span');
  t.className = 't';
  t.textContent = e.path.replaceAll('/', ' / ');
  nav.append(t);
  if (next) nav.append(link(next.title + ' ›', '#' + encodeURIComponent(next.path)));
  const cur = engineOf(e);
  const sw = document.createElement('span');
  sw.id = 'eng';
  for (const k of Object.keys(e.engines)) {
    const b = document.createElement('button');
    b.textContent = LABELS[k] || k;
    b.className = k === cur ? 'on' : '';
    b.title = Object.keys(e.engines).length > 1 ? '切換譯文' : '這一話只有這種譯文';
    b.addEventListener('click', () => {
      if (k === cur) return;
      engine = k;
      localStorage.setItem('mt-engine', k);
      const y = scrollY;
      openEpisode(e, y);
    });
    sw.appendChild(b);
  }
  nav.append(sw);
  if (prev) end.append(link('‹ 上一話：' + prev.title, '#' + encodeURIComponent(prev.path)));
  if (next) end.append(link('下一話：' + next.title + ' ›', '#' + encodeURIComponent(next.path)));
  end.append(link('回書庫', '#'));
  const root = $('pages');
  root.textContent = '載入中…';
  if (keepScroll == null) scrollTo(0, 0);
  let pages;
  try {
    pages = await loadEpisode(e, cur);
  } catch (err) {
    root.textContent = err.message;
    return;
  }
  root.textContent = '';
  for (const p of pages) {
    const pg = document.createElement('div');
    pg.className = 'pg';
    const img = document.createElement('img');
    img.className = 'base';
    img.loading = 'lazy';
    img.src = p.src;
    img.style.aspectRatio = p.w + ' / ' + p.h;
    pg.style.setProperty('--ar', p.w / p.h);
    pg.appendChild(img);
    for (const l of p.layers) {
      const ly = document.createElement('img');
      ly.className = 'ly' + (on ? '' : ' off');
      ly.loading = 'lazy';
      ly.src = l.src;
      ly.title = (l.ja ? l.ja + '\\n→ ' : '') + l.zh;
      Object.assign(ly.style, {
        left: (l.x / p.w * 100) + '%', top: (l.y / p.h * 100) + '%',
        width: (l.w / p.w * 100) + '%', height: (l.h / p.h * 100) + '%',
      });
      ly.addEventListener('click', () => ly.classList.toggle('off'));
      pg.appendChild(ly);
    }
    root.appendChild(pg);
  }
  if (keepScroll != null) scrollTo(0, keepScroll);  // 切換譯文：停在同一個地方
}

// 網址 #漫畫/第幾話：重新整理或上一頁也會停在同一話
function route() {
  const path = decodeURIComponent(location.hash.slice(1));
  const e = path && lib.find((x) => x.path === path);
  if (e) return openEpisode(e);
  $('reader').hidden = true;
  $('home').hidden = false;
  document.title = '看漫畫 - __TITLE__';
  renderHome();
}
addEventListener('hashchange', route);
route();
</script>
</body></html>
'''


if __name__ == '__main__':
    # 只重建書庫：python viewer.py E:/manga
    print(library(Path(sys.argv[1]).resolve()))
