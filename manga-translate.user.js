// ==UserScript==
// @name         漫畫 AI 翻譯（Gemini）
// @namespace    manga-ai-translate
// @version      2.2.5
// @description  把漫畫圖片裡的日文翻成繁體中文，直接蓋在對話框上
// @match        *://*/*
// @grant        GM.xmlHttpRequest
// @grant        GM.getValue
// @grant        GM.setValue
// @connect      generativelanguage.googleapis.com
// @connect      *
// @run-at       document-idle
// @noframes
// ==/UserScript==

(async () => {
  'use strict';
  if (window.top !== window.self) return;
  if (document.getElementById('mt-ui')) return;

  // ---------- 設定 ----------
  const DEFAULT_MODEL = 'gemini-flash-latest';
  const MIN_SIDE = 250;      // 畫面上至少這麼大的圖才當作漫畫頁
  const MAX_UPLOAD = 1600;   // 上傳前縮到最長邊 1600px，省流量也省額度
  const MAX_PAGES_PER_TAP = 2;

  const cfg = {
    apiKey: await GM.getValue('apiKey', ''),
    model: await GM.getValue('model', DEFAULT_MODEL),
  };

  const results = new Map(); // element -> { layer, src, shown, lastW, lastH }
  const boxViews = new Map(); // element -> { layer, src, shown, lastW, lastH }：「框」按鈕畫出的偵測範圍
  const busy = new Set();
  const history = [];        // 前幾頁的譯文，讓 AI 記得角色名字和劇情

  // ---------- 樣式 ----------
  const style = document.createElement('style');
  style.textContent = `
    #mt-root{position:fixed;left:0;top:0;width:0;height:0;z-index:2147483646;pointer-events:none}
    .mt-layer{position:fixed;left:0;top:0;pointer-events:none}
    .mt-bubble{position:absolute;box-sizing:border-box;display:flex;align-items:center;justify-content:center;
      background:#fff;color:#111;border-radius:6px;padding:2px 3px;text-align:center;
      font-family:"PingFang TC","Heiti TC","Noto Sans TC",sans-serif;font-weight:600;line-height:1.22;
      word-break:break-all;overflow:hidden;box-shadow:0 0 0 1px rgba(0,0,0,.08)}
    .mt-bubble[data-snap]{box-shadow:none}
    .mt-bubble[data-shape="ellipse"]{border-radius:50%}
    .mt-v{writing-mode:vertical-rl;-webkit-writing-mode:vertical-rl;text-orientation:mixed;line-height:1.3;padding:3px 2px}
    .mt-status{position:absolute;left:50%;top:8px;transform:translateX(-50%);background:rgba(0,0,0,.75);
      color:#fff;font:600 13px/1.2 -apple-system,sans-serif;padding:6px 12px;border-radius:999px;white-space:nowrap}
    #mt-ui{position:fixed;right:12px;bottom:calc(env(safe-area-inset-bottom,0px) + 90px);z-index:2147483647;
      display:none;flex-direction:column;align-items:center;gap:8px;-webkit-user-select:none;user-select:none;
      -webkit-touch-callout:none;touch-action:none}
    #mt-ui.mt-drag button{transform:scale(1.12);box-shadow:0 4px 16px rgba(0,0,0,.5)}
    #mt-ui button{all:unset;display:flex;align-items:center;justify-content:center;border-radius:50%;
      background:rgba(30,30,30,.82);color:#fff;font-family:-apple-system,"PingFang TC",sans-serif;
      box-shadow:0 2px 8px rgba(0,0,0,.35);cursor:pointer;-webkit-tap-highlight-color:transparent}
    #mt-ui #mt-go{width:calc(52px*var(--mt-s,1));height:calc(52px*var(--mt-s,1));font-size:calc(22px*var(--mt-s,1));font-weight:700}
    #mt-ui #mt-box.mt-on{background:rgba(210,30,30,.9);opacity:1}
    .mt-box{position:absolute;box-sizing:border-box;border:2px solid rgba(230,0,0,.9)}
    .mt-box.mt-split{border-color:rgba(255,140,0,.95)}
    .mt-fill{position:absolute;box-sizing:border-box;border:1.5px dashed rgba(0,110,255,.9);background:rgba(0,110,255,.08)}
    .mt-num{position:absolute;left:-2px;top:-2px;transform:translate(-35%,-35%);background:rgb(220,0,0);color:#fff;
      font:700 12px/1 -apple-system,sans-serif;padding:2px 4px;border-radius:4px}
    #mt-ui #mt-set,#mt-ui #mt-box{width:calc(34px*var(--mt-s,1));height:calc(34px*var(--mt-s,1));font-size:calc(16px*var(--mt-s,1));opacity:.8}
    #mt-ui #mt-go.mt-busy{background:rgba(40,90,200,.9)}
    #mt-menu{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:2147483647;width:min(300px,86vw);
      background:rgba(28,28,30,.96);color:#fff;border-radius:16px;padding:14px;box-shadow:0 8px 30px rgba(0,0,0,.5);
      font:15px/1.4 -apple-system,"PingFang TC",sans-serif;display:flex;flex-direction:column;gap:8px}
    #mt-menu .mt-title{font-weight:700;font-size:16px;text-align:center;margin-bottom:2px}
    #mt-menu .mt-row{display:flex;gap:6px}
    #mt-menu button{all:unset;flex:1;text-align:center;padding:10px 6px;border-radius:10px;background:rgba(255,255,255,.12);
      cursor:pointer;-webkit-tap-highlight-color:transparent}
    #mt-menu button.mt-on{background:#2f6fde}
    #mt-menu .mt-label{font-size:13px;opacity:.7;margin-top:4px}
    #mt-toast{position:fixed;left:50%;bottom:calc(env(safe-area-inset-bottom,0px) + 160px);transform:translateX(-50%);
      max-width:80vw;background:rgba(0,0,0,.85);color:#fff;font:15px/1.4 -apple-system,"PingFang TC",sans-serif;
      padding:10px 14px;border-radius:12px;z-index:2147483647;text-align:center;white-space:pre-line;pointer-events:none;
      opacity:0;transition:opacity .2s}
  `;
  document.head.appendChild(style);

  const root = document.createElement('div');
  root.id = 'mt-root';
  document.body.appendChild(root);

  const ui = document.createElement('div');
  ui.id = 'mt-ui';
  ui.innerHTML = '<button id="mt-box" aria-label="框出文字範圍">框</button><button id="mt-set" aria-label="設定">⚙︎</button><button id="mt-go" aria-label="翻譯">譯</button>';
  document.body.appendChild(ui);
  const goBtn = ui.querySelector('#mt-go');
  const setBtn = ui.querySelector('#mt-set');
  const boxBtn = ui.querySelector('#mt-box');

  const toastEl = document.createElement('div');
  toastEl.id = 'mt-toast';
  document.body.appendChild(toastEl);
  let toastTimer;
  function toast(msg, ms = 3500) {
    toastEl.textContent = msg;
    toastEl.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.style.opacity = '0'), ms);
  }

  // ---------- 找漫畫圖片 ----------
  function isReady(el) {
    if (el.tagName === 'IMG') return el.complete && el.naturalWidth > 0;
    return el.width > 0 && el.height > 0;
  }
  function candidates() {
    return [...document.querySelectorAll('img, canvas')].filter((el) => {
      if (el.closest('#mt-root, #mt-ui')) return false;
      const r = el.getBoundingClientRect();
      return r.width >= MIN_SIDE * 0.6 && r.height >= MIN_SIDE && isReady(el);
    });
  }
  function visibleArea(el) {
    const r = contentRect(el);
    const w = Math.max(0, Math.min(r.left + r.width, innerWidth) - Math.max(r.left, 0));
    const h = Math.max(0, Math.min(r.top + r.height, innerHeight) - Math.max(r.top, 0));
    return w * h;
  }
  // 考慮 object-fit: contain，算出圖片實際畫在哪裡
  function contentRect(el) {
    const r = el.getBoundingClientRect();
    if (el.tagName === 'IMG' && el.naturalWidth) {
      const fit = getComputedStyle(el).objectFit;
      if (fit === 'contain' || fit === 'scale-down') {
        let s = Math.min(r.width / el.naturalWidth, r.height / el.naturalHeight);
        if (fit === 'scale-down') s = Math.min(s, 1);
        const w = el.naturalWidth * s, h = el.naturalHeight * s;
        return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, width: w, height: h };
      }
    }
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }
  function srcOf(el) {
    return el.tagName === 'IMG' ? el.currentSrc || el.src : null;
  }

  // 只有頁面上有大圖時才顯示按鈕
  function refreshButton() {
    ui.style.display = candidates().length ? 'flex' : 'none';
  }
  refreshButton();
  setInterval(refreshButton, 2000);

  // ---------- 讀取圖片 ----------
  function drawToBase64(source, w0, h0) {
    const s = Math.min(1, MAX_UPLOAD / Math.max(w0, h0));
    const c = document.createElement('canvas');
    c.width = Math.round(w0 * s);
    c.height = Math.round(h0 * s);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(source, 0, 0, c.width, c.height);
    return { b64: c.toDataURL('image/jpeg', 0.85).split(',')[1], canvas: c };
  }
  function gmFetchBlob(url) {
    return new Promise((resolve, reject) => {
      GM.xmlHttpRequest({
        method: 'GET',
        url,
        responseType: 'blob',
        headers: { Referer: location.href },
        onload: (r) => (r.status >= 200 && r.status < 300 && r.response ? resolve(r.response) : reject(new Error('下載圖片失敗'))),
        onerror: () => reject(new Error('下載圖片失敗')),
      });
    });
  }
  async function imageBase64(el) {
    const w0 = el.naturalWidth || el.width;
    const h0 = el.naturalHeight || el.height;
    try {
      return drawToBase64(el, w0, h0);
    } catch (e) {
      // 跨網域圖片會讓 canvas 無法讀取，改用擴充功能的權限直接下載
      const url = srcOf(el);
      if (!url || url.startsWith('blob:')) throw new Error('這張圖受網站保護，無法讀取');
      const blob = await gmFetchBlob(url);
      const bmp = await createImageBitmap(blob);
      return drawToBase64(bmp, bmp.width, bmp.height);
    }
  }

  // ---------- 呼叫 Gemini ----------
  function buildPrompt() {
    const ctx = history.slice(-3).join('\n---\n');
    return [
      'You are translating one page of a Japanese manga into Traditional Chinese as used in Taiwan (繁體中文、台灣用語).',
      'Find every piece of text a reader needs: speech bubbles, thought bubbles, narration boxes, signs, and handwritten lines.',
      'Ignore furigana (the small ruby text beside kanji), page numbers, and staff credits.',
      'Speech balloons and boxes that were detected automatically are outlined in red, with a red number label at their top-left corner. The red marks are not part of the manga: ignore them when reading.',
      'For each piece of text return, in this order:',
      '- id: the number of the red outline that contains this text, or 0 if the text is not inside any numbered outline. Read the number carefully.',
      '- box_2d: only when id is 0, [ymin, xmin, ymax, xmax] normalized to 0-1000 covering all of that text; when id is not 0, use [0, 0, 0, 0].',
      '- original: the Japanese text exactly as written (without furigana).',
      '- text: a natural, fluent translation that keeps each character\'s tone and is about as long as the original. Do not add explanations.',
      'One item per balloon or box: never split one balloon into several items, and never merge two balloons into one item. Two different items must never use the same id.',
      'Text written outside any balloon (inner monologue floating on the background, side notes) is its own separate item: never combine it with a nearby balloon, even when the same character says both.',
      'The translation must be entirely Traditional Chinese with no Japanese kana at all (e.g. translate えっ as 咦, あら as 哎呀).',
      'Only translate sound effects if they are large and important to the story; keep those very short.',
      'List the items in Japanese reading order (right to left, top to bottom).',
      `Page title (may contain the series name): ${document.title}`,
      ctx ? `Translations of the previous pages, for context and consistent names:\n${ctx}` : '',
    ].filter(Boolean).join('\n');
  }

  function apiError(status, body, model) {
    const msg = body?.error?.message || '';
    const detail = `\n（${model}，HTTP ${status}${msg ? '：' + msg.slice(0, 100) : ''}）`;
    let text;
    if (status === 400 && /API key/i.test(msg)) text = 'API 金鑰無效，請點 ⚙︎ 重新設定';
    else if (status === 403) text = 'API 金鑰沒有權限，請確認金鑰是否正確';
    else if (status === 404) text = `找不到模型「${model}」，請點 ⚙︎ 換一個模型名稱`;
    else if (status === 429) text = '免費額度暫時用完了，請等一下再試';
    else if (status >= 500) text = 'Gemini 伺服器忙碌中，請稍後再試';
    else text = '翻譯失敗';
    const err = new Error(text + detail);
    err.status = status;
    return err;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 伺服器忙碌（5xx）或額度暫滿（429）時自動重試，再不行就換備用模型
  const FALLBACK_MODELS = ['gemini-2.5-flash', 'gemini-flash-lite-latest']; // lite 最後才用：框的位置比較不準
  async function geminiWithRetry(b64, onRetry) {
    // 一律先用設定的模型；失敗了才依序試備用模型
    const models = [...new Set([cfg.model, ...FALLBACK_MODELS])];
    let lastErr;
    for (const model of models) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const items = await gemini(b64, model);
          return { items, model };
        } catch (e) {
          lastErr = e;
          const s = e.status || 0;
          if (s === 404) break;                          // 這個模型不存在，換下一個
          if (!(s >= 500 || s === 429 || s === 0)) throw e; // 金鑰錯誤等問題，重試也沒用
          if (attempt < 2) {
            onRetry(`伺服器忙碌，重試中（${attempt + 1}/2）…`);
            await sleep(attempt === 0 ? 2000 : 5000);
          }
        }
      }
      if (model !== models[models.length - 1]) onRetry('換備用模型重試中…');
    }
    throw lastErr;
  }

  // 通用的 Gemini 呼叫：送出內容，回傳解析好的 JSON 陣列
  function callGemini(model, parts, schema) {
    const body = {
      contents: [{ parts }],
      generationConfig: { temperature: 0.3, responseMimeType: 'application/json', responseSchema: schema },
    };
    return new Promise((resolve, reject) => {
      GM.xmlHttpRequest({
        method: 'POST',
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey },
        data: JSON.stringify(body),
        timeout: 120000,
        onload: (r) => {
          let j = null;
          try { j = JSON.parse(r.responseText); } catch (_) { /* ignore */ }
          if (r.status !== 200) return reject(apiError(r.status, j, model));
          const out = (j?.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('')
            .replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '');
          try {
            const arr = JSON.parse(out);
            if (!Array.isArray(arr)) throw 0;
            resolve(arr);
          } catch (_) {
            reject(new Error('AI 沒有回傳可用的結果，請再按一次'));
          }
        },
        onerror: () => reject(new Error('連線失敗，請檢查網路')),
        ontimeout: () => reject(new Error('等太久了，請再試一次')),
      });
    });
  }

  const PAGE_SCHEMA = {
    type: 'ARRAY',
    items: {
      type: 'OBJECT',
      properties: {
        id: { type: 'INTEGER' },
        box_2d: { type: 'ARRAY', items: { type: 'INTEGER' } },
        original: { type: 'STRING' },
        text: { type: 'STRING' },
      },
      required: ['id', 'box_2d', 'original', 'text'],
      propertyOrdering: ['id', 'box_2d', 'original', 'text'],
    },
  };
  async function gemini(b64, model) {
    const arr = await callGemini(
      model,
      [{ inline_data: { mime_type: 'image/jpeg', data: b64 } }, { text: buildPrompt() }],
      PAGE_SCHEMA
    );
    return arr.filter((b) => b && b.text && (Number(b.id) > 0 || validBox(b.box_2d)));
  }

  // AI 偶爾會把日文原封不動放進譯文：找出含假名的譯文，用純文字再翻一次
  const KANA = /[ぁ-ゖァ-ヺ]/; // 平假名、片假名（不含長音符號ー和中點・）
  async function fixKana(items, model) {
    const bad = items.filter((i) => KANA.test(i.text));
    if (!bad.length) return;
    const lines = bad.map((i) => i.original || i.text);
    const prompt = [
      'Translate each of these Japanese manga lines into natural Traditional Chinese as used in Taiwan (繁體中文、台灣用語).',
      'Keep the speaker\'s tone and keep each about as long as the original.',
      'The output must not contain any Japanese kana. Interjections become Chinese ones (えっ→咦、あら→哎呀、しっかり→振作點).',
      'Return a JSON array of strings, same order and same count as the input.',
      JSON.stringify(lines),
    ].join('\n');
    try {
      const out = await callGemini(model, [{ text: prompt }], { type: 'ARRAY', items: { type: 'STRING' } });
      bad.forEach((it, k) => {
        const t = out[k];
        if (typeof t === 'string' && t.trim() && !KANA.test(t)) it.text = t.trim();
      });
    } catch (_) {
      /* 補翻失敗就保留原本的結果 */
    }
  }

  // ---------- 偵測對話框 ----------
  // AI 回報的座標常常不準，所以先在本機找出所有對話框並編號，
  // 把編號畫在送給 AI 的圖上，讓 AI 只要回答「這句在幾號框」。
  function validBox(b) {
    if (!Array.isArray(b) || b.length !== 4) return false;
    const [y0, x0, y1, x1] = b.map(Number);
    return Math.abs(y1 - y0) >= 3 && Math.abs(x1 - x0) >= 3;
  }
  function normBox(b) {
    let [y0, x0, y1, x1] = b.map((v) => Math.max(0, Math.min(1000, Number(v) || 0)));
    if (y1 < y0) [y0, y1] = [y1, y0];
    if (x1 < x0) [x0, x1] = [x1, x0];
    return [y0, x0, y1, x1];
  }

  function analyzePage(canvas) {
    const S = Math.min(1, 700 / Math.max(canvas.width, canvas.height));
    const w = Math.max(1, Math.round(canvas.width * S));
    const h = Math.max(1, Math.round(canvas.height * S));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.drawImage(canvas, 0, 0, w, h);
    let data;
    try { data = ctx.getImageData(0, 0, w, h).data; } catch (_) { return null; }

    const gray = new Uint8Array(w * h);
    const white = new Uint8Array(w * h);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = data[p] * 0.3 + data[p + 1] * 0.59 + data[p + 2] * 0.11;
      white[i] = gray[i] >= 215 ? 1 : 0;
    }
    // 修補分格線：對話框常常「破格」跨出分格線，裡面就會和頁面外圍的白邊連在一起。
    // 找出又長又細的直線（分格線），把它被對話框打斷的缺口補上，對話框就會在分格線處封閉。
    const DARK = 100;
    function repairLines(len, across, at, total) {
      for (let a = 3; a < across - 3; a++) {
        let cnt = 0, thin = 0, first = -1, last = -1;
        for (let b = 0; b < len; b++) {
          const i = at(a, b);
          if (gray[i] >= DARK) continue;
          cnt++;
          if (first < 0) first = b;
          last = b;
          if (gray[at(a - 3, b)] >= DARK || gray[at(a + 3, b)] >= DARK) thin++;
        }
        if (cnt < len * 0.35 || thin < cnt * 0.6) continue; // 不夠長，或是大片黑色背景而不是細線
        let gap = -1;
        for (let b = first; b <= last; b++) {
          if (gray[at(a, b)] < DARK) {
            if (gap >= 0 && b - gap < len * 0.3) for (let g = gap; g < b; g++) white[at(a, g)] = 0;
            gap = -1;
          } else if (gap < 0) gap = b;
        }
      }
    }
    repairLines(h, w, (x, y) => y * w + x); // 直的分格線
    repairLines(w, h, (y, x) => y * w + x); // 橫的分格線

    const label = new Int32Array(w * h); // 0 = 還沒處理
    const regions = [null];
    const queue = new Int32Array(w * h);
    const LIMIT = w * h * 0.3;

    // 從一個白色像素往外填滿，得到整塊相連的白色區域
    function flood(start) {
      const id = regions.length;
      let head = 0, tail = 0, n = 0, edge = false;
      let minX = w, minY = h, maxX = 0, maxY = 0;
      label[start] = id;
      queue[tail++] = start;
      while (head < tail) {
        const i = queue[head++];
        n++;
        const x = i % w, y = (i / w) | 0;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) edge = true;
        if (x > 0 && white[i - 1] && !label[i - 1]) { label[i - 1] = id; queue[tail++] = i - 1; }
        if (x < w - 1 && white[i + 1] && !label[i + 1]) { label[i + 1] = id; queue[tail++] = i + 1; }
        if (y > 0 && white[i - w] && !label[i - w]) { label[i - w] = id; queue[tail++] = i - w; }
        if (y < h - 1 && white[i + w] && !label[i + w]) { label[i + w] = id; queue[tail++] = i + w; }
      }
      // 碰到圖片邊緣或太大的白色區域是頁面背景，不是對話框
      regions.push({ n, minX, minY, maxX, maxY, bad: edge || n > LIMIT });
      return id;
    }
    for (let i = 0; i < w * h; i++) if (white[i] && !label[i]) flood(i);

    // 方形旁白框的四個角落是框內的白色；橢圓對話框的角落在框外
    // 回傳 [左上, 右上, 左下, 右下] 四個角落是不是在區域裡
    function cornersOf(id, r = regions[id]) {
      const dx = Math.max(1, Math.round((r.maxX - r.minX) * 0.06)), dy = Math.max(1, Math.round((r.maxY - r.minY) * 0.06));
      return [[r.minX, r.minY, 1, 1], [r.maxX, r.minY, -1, 1], [r.minX, r.maxY, 1, -1], [r.maxX, r.maxY, -1, -1]].map(([cx, cy, sx, sy]) => {
        for (let k = 0; k <= 2; k++) for (let m = 0; m <= 2; m++) {
          const x = cx + sx * (dx + k), y = cy + sy * (dy + m);
          if (label[y * w + x] === id) return true;
        }
        return false;
      });
    }
    function shapeOf(id) {
      return cornersOf(id).filter(Boolean).length >= 3 ? 'rect' : 'ellipse';
    }

    // 兩個方形旁白框疊在一起時會連成一塊 L 形的白色區域：拆回兩個框
    // （一組對角在區域裡、另一組對角在外面，就是 L 形）
    function splitL(cd) {
      const id = cd.region, r = regions[id];
      const bw = r.maxX - r.minX + 1, bh = r.maxY - r.minY + 1;
      if (r.n / (bw * bh) > 0.85) return null;
      const [tl, tr, bl, br] = cornersOf(id);
      if (!((tr && bl && !tl && !br) || (tl && br && !tr && !bl))) return null;
      const bx = Math.max(2, Math.round(bw * 0.04)), by = Math.max(2, Math.round(bh * 0.04));
      // 在一條帶狀範圍裡找區域像素的最左／最右／最上／最下
      const extent = (x0, y0, x1, y1, pick) => {
        let best = null;
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          if (label[y * w + x] !== id) continue;
          const v = pick === 'minX' || pick === 'maxX' ? x : y;
          if (best === null || (pick[1] === 'i' ? v < best : v > best)) best = v;
        }
        return best;
      };
      const top = [r.minY, r.minY + by], bottom = [r.maxY - by, r.maxY];
      const left = [r.minX, r.minX + bx], right = [r.maxX - bx, r.maxX];
      let a, b;
      if (tr) {
        // 右上一個框、左下一個框
        a = { minX: extent(r.minX, top[0], r.maxX, top[1], 'minX'), minY: r.minY, maxX: r.maxX, maxY: extent(right[0], r.minY, right[1], r.maxY, 'maxY') };
        b = { minX: r.minX, minY: extent(left[0], r.minY, left[1], r.maxY, 'minY'), maxX: extent(r.minX, bottom[0], r.maxX, bottom[1], 'maxX'), maxY: r.maxY };
      } else {
        // 左上一個框、右下一個框
        a = { minX: r.minX, minY: r.minY, maxX: extent(r.minX, top[0], r.maxX, top[1], 'maxX'), maxY: extent(left[0], r.minY, left[1], r.maxY, 'maxY') };
        b = { minX: extent(r.minX, bottom[0], r.maxX, bottom[1], 'minX'), minY: extent(right[0], r.minY, right[1], r.maxY, 'minY'), maxX: r.maxX, maxY: r.maxY };
      }
      if ([a, b].some((q) => Object.values(q).some((v) => v === null))) return null;
      // 拆出來的兩塊都要是完整的方框（四個角都在區域裡），尖角或不規則的對話框不拆
      if (![a, b].every((q) => cornersOf(id, q).every(Boolean))) return null;
      // 兩個框都要明顯比整塊小，才是真的 L 形，不是邊緣有點缺角的單一框
      const ok = (q) => q.maxX - q.minX + 1 < bw * 0.85 && q.maxY - q.minY + 1 < bh * 0.85 && q.maxX - q.minX >= 12 && q.maxY - q.minY >= 12;
      if (!ok(a) || !ok(b)) return null;
      return [a, b].map((q) => ({ region: id, ...q, shape: 'rect', split: true }));
    }

    // 計算區域裡有幾個被它完全包圍的非白色小塊（通常是字），
    // 以及外輪廓有多曲折：輪廓長度²／面積，再除以同樣長寬的矩形的值，細長的直式框才不會被當成曲折
    // （方框、橢圓約 1，尖角對話框約 1.4；頭髮、臉這種鋸齒狀的輪廓會到 2 以上）
    function holesOf(id, r) {
      const bw = r.maxX - r.minX + 1, bh = r.maxY - r.minY + 1;
      const seen = new Uint8Array(bw * bh);
      const stack = [];
      let opened = 0, hx0 = 0, hy0 = 0, hx1 = 0, hy1 = 0;
      const open = (x, y) => {
        const j = y * bw + x;
        if (seen[j] || label[(r.minY + y) * w + r.minX + x] === id) return;
        seen[j] = 1;
        opened++;
        if (x < hx0) hx0 = x;
        if (x > hx1) hx1 = x;
        if (y < hy0) hy0 = y;
        if (y > hy1) hy1 = y;
        stack.push(j);
      };
      const fill = () => {
        while (stack.length) {
          const j = stack.pop(), x = j % bw, y = (j / bw) | 0;
          if (x > 0) open(x - 1, y);
          if (x < bw - 1) open(x + 1, y);
          if (y > 0) open(x, y - 1);
          if (y < bh - 1) open(x, y + 1);
        }
      };
      // 先把跟外框相連的非白色部分標掉，剩下的就是洞
      for (let x = 0; x < bw; x++) { open(x, 0); open(x, bh - 1); }
      for (let y = 0; y < bh; y++) { open(0, y); open(bw - 1, y); }
      fill();
      const outside = opened;
      // 外輪廓：區域像素旁邊就是外面（或框的邊界）
      let per = 0;
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
        if (label[(r.minY + y) * w + r.minX + x] !== id) continue;
        if (x === 0 || y === 0 || x === bw - 1 || y === bh - 1 || seen[y * bw + x - 1] || seen[y * bw + x + 1] || seen[(y - 1) * bw + x] || seen[(y + 1) * bw + x]) per++;
      }
      // 一個個的洞；太小的（1、2 個像素）通常是網點或雜訊，不是字
      // 被區域包住的部分（字、陰影）裡有多少黑色、灰色；框外的背景不算
      let inDark = 0, inMid = 0;
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
        if (seen[y * bw + x] || label[(r.minY + y) * w + r.minX + x] === id) continue;
        const g = gray[(r.minY + y) * w + r.minX + x];
        if (g < 128) inDark++; else if (g < 215) inMid++;
      }
      // 像字的洞：不能太小（雜點），也不能又細又長或太大（線條、圖案）
      let holes = 0, textHoles = 0, glyphs = 0, holeArea = 0;
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
        if (seen[y * bw + x] || label[(r.minY + y) * w + r.minX + x] === id) continue;
        const before = opened;
        hx0 = hx1 = x; hy0 = hy1 = y;
        open(x, y);
        fill();
        const size = opened - before;
        holes++;
        holeArea += size;
        if (size >= 3) textHoles++;
        const hw = hx1 - hx0 + 1, hh = hy1 - hy0 + 1;
        if (size >= 3 && Math.max(hw, hh) <= 24 && Math.max(hw, hh) <= Math.min(hw, hh) * 4) glyphs++;
      }
      const rectPer = 2 * (bw + bh);
      return {
        holes, textHoles, glyphs, holeRatio: holeArea / Math.max(1, r.n + holeArea),
        inDark: inDark / Math.max(1, r.n + holeArea), inMid: inMid / Math.max(1, r.n + holeArea),
        jagged: (per * per * bw * bh) / (Math.max(1, bw * bh - outside) * rectPer * rectPer),
      };
    }

    // 篩出像對話框的區域：大小適中、大部分是白色、中間有字
    const cands = [];
    const minArea = w * h * 0.002, maxArea = w * h * 0.3;
    for (let id = 1; id < regions.length; id++) {
      const r = regions[id];
      if (r.bad) continue;
      const bw = r.maxX - r.minX + 1, bh = r.maxY - r.minY + 1, area = bw * bh;
      if (area < minArea || area > maxArea || bw < 12 || bh < 12) continue;
      const fill = r.n / area;
      if (fill < 0.45) continue;
      const hs = holesOf(id, r);
      // 中間的黑色不能太多（大片黑色是頭髮、衣服，不是字）。只看區域本身和被它包住的部分，框外的背景不算
      if (hs.inDark > 0.45) continue;
      // 對話框裡是白底黑字，灰色只有字的邊緣一點點；臉、背景這類畫出來的白色區域有大量灰色的陰影和網點
      if (hs.inMid > 0.1 && hs.inMid > hs.inDark * 1.5) continue;
      // 字會留下像字的洞（不太小、不細長），而且洞大多是字；
      // 牆壁、門板、衣服的皺褶這類區域，洞多半是雜點或線條
      // （半透明的對話框看得到後面的線條，雜點很多，但像字的洞夠多就算）
      if (hs.glyphs < 2 || (hs.glyphs < 20 && hs.glyphs < hs.holes * 0.6) || hs.holeRatio < 0.022) continue;
      // 輪廓太曲折的是頭髮、臉或分格背景，不是對話框
      // （小的方形旁白框除外：貼著框線的字會在輪廓上咬出缺口，但四個角還是完整的；整格分格背景太大，不算）
      if (hs.jagged > 1.7 && !(shapeOf(id) === 'rect' && area < w * h * 0.05)) continue;
      cands.push({ region: id });
    }
    // 大部分落在另一個較大候選框裡的小區域（對話框旁邊的縫隙）拿掉，避免編號疊在一起
    const area = (r) => (r.maxX - r.minX + 1) * (r.maxY - r.minY + 1);
    const kept = cands.filter((a) => {
      const ra = regions[a.region];
      return !cands.some((b) => {
        if (b === a) return false;
        const rb = regions[b.region];
        if (area(rb) <= area(ra)) return false;
        const ox = Math.max(0, Math.min(ra.maxX, rb.maxX) - Math.max(ra.minX, rb.minX) + 1);
        const oy = Math.max(0, Math.min(ra.maxY, rb.maxY) - Math.max(ra.minY, rb.minY) + 1);
        return ox * oy >= area(ra) * 0.7;
      });
    });
    cands.length = 0;
    cands.push(...kept);
    // 每個候選框記下自己的範圍（下面合併、拆開時會改）
    for (const cd of cands) {
      const r = regions[cd.region];
      Object.assign(cd, { minX: r.minX, minY: r.minY, maxX: r.maxX, maxY: r.maxY });
    }
    // 對話框跨過分格線時，修補的分格線會把它切開，線的另一邊剩下一小條：併回旁邊的大框
    for (const a of [...cands]) {
      const aw = a.maxX - a.minX + 1, ah = a.maxY - a.minY + 1;
      const big = cands.find((b) => {
        if (b === a || area(b) < area(a) * 3) return false;
        const ox = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX) + 1;
        const oy = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY) + 1;
        const gapY = Math.max(a.minY - b.maxY, b.minY - a.maxY);
        const gapX = Math.max(a.minX - b.maxX, b.minX - a.maxX);
        return (ox >= aw * 0.8 && gapY <= 4 && ah < (b.maxY - b.minY + 1) * 0.25) ||
          (oy >= ah * 0.8 && gapX <= 4 && aw < (b.maxX - b.minX + 1) * 0.25);
      });
      if (!big) continue;
      big.minX = Math.min(big.minX, a.minX);
      big.minY = Math.min(big.minY, a.minY);
      big.maxX = Math.max(big.maxX, a.maxX);
      big.maxY = Math.max(big.maxY, a.maxY);
      cands.splice(cands.indexOf(a), 1);
    }
    // L 形的區域拆成兩個框
    for (let k = cands.length - 1; k >= 0; k--) {
      const parts = splitL(cands[k]);
      if (parts) cands.splice(k, 1, ...parts);
    }
    // 照日漫閱讀順序編號（大致由上到下、由右到左），最多 60 個
    cands.sort((ra, rb) => {
      const rowA = Math.round(ra.minY / (h / 12)), rowB = Math.round(rb.minY / (h / 12));
      return rowA - rowB || rb.maxX - ra.maxX;
    });
    cands.splice(60);

    // 區域換成 0-1000 的框；往內縮一點才不會蓋到外框
    function regionBox(cd) {
      let { minX, minY, maxX, maxY } = cd;
      const shape = cd.shape || shapeOf(cd.region);
      // 方形旁白框：貼著外框的那一行字會把一小條白色切出去，往外延伸到外框線為止
      // （拆開的 L 形框不往外延伸，不然會延伸進另一個框）
      if (shape === 'rect' && !cd.split) {
        const strip = (x0, y0, x1, y1) => {
          let wt = 0, dk = 0, t = 0;
          for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
            const g = gray[y * w + x];
            t++;
            if (g >= 215) wt++; else if (g < DARK) dk++;
          }
          return t && dk < t * 0.6 && wt >= t * 0.2 && wt + dk >= t * 0.6; // 白底黑字，不是外框線或灰色的圖
        };
        // 框線：一整條幾乎都是深色的直線或橫線（細的框線縮小後會變灰，所以門檻比較寬）
        const isBorder = (x0, y0, x1, y1) => {
          let dk = 0, t = 0;
          for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { t++; if (gray[y * w + x] < 170) dk++; }
          return t && dk >= t * 0.8;
        };
        // 字貼著框線（或背景的直線被補進框裡）時，框會被切掉一大塊：一個框寬以內找得到框線，就直接延伸到框線
        const toBorder = (from, step, limit, at) => {
          for (let k = 1; k <= limit; k++) {
            const v = from + step * k;
            if (v < 0 || v >= (at === 'x' ? w : h)) return from;
            if (at === 'x' ? isBorder(v, minY, v, maxY) : isBorder(minX, v, maxX, v)) return v - step;
          }
          return from;
        };
        const fx = maxX - minX + 1, fy = maxY - minY + 1;
        minX = toBorder(minX, -1, fx, 'x');
        maxX = toBorder(maxX, 1, fx, 'x');
        minY = toBorder(minY, -1, fy, 'y');
        maxY = toBorder(maxY, 1, fy, 'y');
        const mx = Math.ceil((maxX - minX) * 0.15), my = Math.ceil((maxY - minY) * 0.15);
        for (let k = 0; k < mx && minX > 0 && strip(minX - 1, minY, minX - 1, maxY); k++) minX--;
        for (let k = 0; k < mx && maxX < w - 1 && strip(maxX + 1, minY, maxX + 1, maxY); k++) maxX++;
        for (let k = 0; k < my && minY > 0 && strip(minX, minY - 1, maxX, minY - 1); k++) minY--;
        for (let k = 0; k < my && maxY < h - 1 && strip(minX, maxY + 1, maxX, maxY + 1); k++) maxY++;
      }
      const ry0 = (minY / (h - 1)) * 1000, ry1 = (maxY / (h - 1)) * 1000;
      const rx0 = (minX / (w - 1)) * 1000, rx1 = (maxX / (w - 1)) * 1000;
      const k = shape === 'rect' ? 0.015 : 0.02;
      const ix = (rx1 - rx0) * k, iy = (ry1 - ry0) * k;
      return { box: [ry0 + iy, rx0 + ix, ry1 - iy, rx1 - ix], shape, outer: { minX, minY, maxX, maxY } };
    }

    // 沒有編號的文字：用 AI 給的框找附近的對話框（條件比較嚴格，避免對錯）
    function snapText(b) {
      const [y0, x0, y1, x1] = normBox(b);
      const bx0 = (x0 / 1000) * (w - 1), bx1 = (x1 / 1000) * (w - 1);
      const by0 = (y0 / 1000) * (h - 1), by1 = (y1 / 1000) * (h - 1);
      const boxArea = Math.max(1, (bx1 - bx0) * (by1 - by0));
      const votes = new Map();
      for (let gy = 1; gy <= 7; gy++) {
        for (let gx = 1; gx <= 7; gx++) {
          const x = Math.round(bx0 + ((bx1 - bx0) * gx) / 8);
          const y = Math.round(by0 + ((by1 - by0) * gy) / 8);
          const id = label[y * w + x];
          if (id) votes.set(id, (votes.get(id) || 0) + 1);
        }
      }
      const cx = (bx0 + bx1) / 2, cy = (by0 + by1) / 2;
      let best = 0, bestV = 0;
      for (const [id, v] of votes) {
        const r = regions[id];
        if (r.bad) continue;
        const rArea = (r.maxX - r.minX + 1) * (r.maxY - r.minY + 1);
        if (rArea < boxArea * 0.15 || rArea > boxArea * 6) continue;
        if (cx < r.minX || cx > r.maxX || cy < r.minY || cy > r.maxY) continue;
        const ox = Math.max(0, Math.min(bx1, r.maxX) - Math.max(bx0, r.minX));
        const oy = Math.max(0, Math.min(by1, r.maxY) - Math.max(by0, r.minY));
        if (ox * oy < boxArea * 0.5) continue;
        if (v > bestV) { best = id; bestV = v; }
      }
      return best;
    }

    // 每個候選框延伸到外框線之後的完整範圍（畫給 AI 看的紅框用這個）
    for (const cd of cands) cd.outer = regionBox(cd).outer;

    // 找到的區域對應到哪個候選框；一個區域拆成兩個框時，選跟 AI 給的框重疊最多的
    const extra = new Map();
    function candFor(id, b) {
      let list = cands.filter((cd) => cd.region === id);
      // 不是候選框的區域，如果整塊落在某個候選框延伸後的範圍裡（例如被切出去的一行字），就算那個框的
      if (!list.length) {
        const r = regions[id];
        list = cands.filter((cd) => r.minX >= cd.outer.minX - 1 && r.maxX <= cd.outer.maxX + 1 && r.minY >= cd.outer.minY - 1 && r.maxY <= cd.outer.maxY + 1);
      }
      if (!list.length) {
        if (!extra.has(id)) {
          const r = regions[id];
          extra.set(id, { region: id, minX: r.minX, minY: r.minY, maxX: r.maxX, maxY: r.maxY });
        }
        return extra.get(id);
      }
      const [y0, x0, y1, x1] = normBox(b);
      const bx0 = (x0 / 1000) * (w - 1), bx1 = (x1 / 1000) * (w - 1);
      const by0 = (y0 / 1000) * (h - 1), by1 = (y1 / 1000) * (h - 1);
      const overlap = (cd) => Math.max(0, Math.min(bx1, cd.maxX) - Math.max(bx0, cd.minX)) * Math.max(0, Math.min(by1, cd.maxY) - Math.max(by0, cd.minY));
      return list.reduce((p, q) => (overlap(q) > overlap(p) ? q : p));
    }

    return { cands, w, h, regionBox, snapText, candFor };
  }

  // 在要送給 AI 的圖上畫出候選對話框的紅框和編號
  function markedBase64(canvas, A) {
    const c = document.createElement('canvas');
    c.width = canvas.width;
    c.height = canvas.height;
    const ctx = c.getContext('2d');
    ctx.drawImage(canvas, 0, 0);
    if (A && A.cands.length) {
      const sx = canvas.width / A.w, sy = canvas.height / A.h;
      const fs = Math.max(14, Math.round(Math.max(canvas.width, canvas.height) * 0.016));
      ctx.lineWidth = Math.max(2, Math.round(fs / 7));
      ctx.font = `bold ${fs}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      A.cands.forEach((cd, k) => {
        const o = cd.outer || cd;
        const x0 = o.minX * sx, y0 = o.minY * sy, x1 = (o.maxX + 1) * sx, y1 = (o.maxY + 1) * sy;
        ctx.strokeStyle = 'rgba(230,0,0,.9)';
        ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
        const num = String(k + 1);
        const bw = fs * (0.75 + 0.6 * num.length), bh = fs * 1.25;
        const lx = Math.max(0, Math.min(x0 - bw * 0.35, c.width - bw));
        const ly = Math.max(0, Math.min(y0 - bh * 0.35, c.height - bh));
        ctx.fillStyle = 'rgb(220,0,0)';
        ctx.fillRect(lx, ly, bw, bh);
        ctx.fillStyle = '#fff';
        ctx.fillText(num, lx + bw / 2, ly + bh / 2 + 1);
      });
    }
    return c.toDataURL('image/jpeg', 0.85).split(',')[1];
  }

  // 依 AI 回答的編號擺放譯文；同一個框的多段合併，沒編號的照 AI 的框放
  function placeItems(items, A) {
    const out = [];
    const byRegion = new Map();
    for (const it of items) {
      const id = Number(it.id) || 0;
      let region = A && id > 0 && A.cands[id - 1] ? A.cands[id - 1] : null;
      if (!region && A && validBox(it.box_2d)) {
        const rid = A.snapText(it.box_2d);
        if (rid) region = A.candFor(rid, it.box_2d);
      }
      if (!region) {
        if (validBox(it.box_2d)) out.push({ ...it, box_2d: normBox(it.box_2d) });
        continue;
      }
      if (byRegion.has(region)) {
        const prev = byRegion.get(region);
        prev.text += (/[…！？。，、—!?.,]$/.test(prev.text) ? '' : '，') + it.text;
        continue;
      }
      const { box, shape } = A.regionBox(region);
      const ni = { ...it, box_2d: box, snapped: true, shape };
      byRegion.set(region, ni);
      out.push(ni);
    }

    // 沒對齊到對話框的（例如飄在背景上的內心獨白），不要壓到已經對齊好的對話框：從重疊的那一側切掉
    const snappedBoxes = out.filter((i) => i.snapped).map((i) => i.box_2d);
    for (const it of out) {
      if (it.snapped) continue;
      let [y0, x0, y1, x1] = it.box_2d;
      for (const [sy0, sx0, sy1, sx1] of snappedBoxes) {
        if (sx1 <= x0 || sx0 >= x1 || sy1 <= y0 || sy0 >= y1) continue;
        const cuts = [
          [sy1, x0, y1, x1],
          [y0, x0, sy0, x1],
          [y0, sx1, y1, x1],
          [y0, x0, y1, sx0],
        ].filter(([a, b, c, d]) => c - a > 5 && d - b > 5);
        if (!cuts.length) continue;
        cuts.sort((p, q) => (q[2] - q[0]) * (q[3] - q[1]) - (p[2] - p[0]) * (p[3] - p[1]));
        [y0, x0, y1, x1] = cuts[0];
      }
      it.box_2d = [y0, x0, y1, x1];
    }
    return out;
  }

  // ---------- 蓋上譯文 ----------
  function makeLayer() {
    const layer = document.createElement('div');
    layer.className = 'mt-layer';
    root.appendChild(layer);
    return layer;
  }
  function setStatus(layer, msg) {
    let s = layer.querySelector('.mt-status');
    if (!msg) return s && s.remove();
    if (!s) { s = document.createElement('div'); s.className = 'mt-status'; layer.appendChild(s); }
    s.textContent = msg;
  }
  function addBubbles(layer, items) {
    for (const it of items) {
      let [y0, x0, y1, x1] = it.box_2d.map((v) => Math.max(0, Math.min(1000, Number(v) || 0)));
      if (y1 < y0) [y0, y1] = [y1, y0];
      if (x1 < x0) [x0, x1] = [x1, x0];
      if (y1 - y0 < 5 || x1 - x0 < 5) continue;
      const b = document.createElement('div');
      b.className = 'mt-bubble';
      b.dataset.box = [y0, x0, y1, x1].join(',');
      if (it.snapped) { b.dataset.snap = '1'; b.dataset.shape = it.shape; }
      b.textContent = it.text;
      layer.appendChild(b);
    }
  }
  // 依圖片目前大小擺放對話框並調整字級
  function layoutBubbles(layer, W, H) {
    for (const b of layer.querySelectorAll('.mt-bubble')) {
      const [y0, x0, y1, x1] = b.dataset.box.split(',').map(Number);
      let left = (x0 / 1000) * W, top = (y0 / 1000) * H;
      let w = ((x1 - x0) / 1000) * W, h = ((y1 - y0) / 1000) * H;
      // 一律直排（上到下、右到左）；只有明顯橫長的框（標題、橫書旁白）才橫排
      b.classList.toggle('mt-v', w < h * 1.8);
      // AI 給的框常常比實際文字小一點，往外多蓋一些，確保原文被遮住
      // （已經對齊到實際對話框的就不用再加大）
      if (!b.dataset.snap) {
        const padX = Math.max(4, w * 0.08), padY = Math.max(4, h * 0.06);
        left -= padX; top -= padY; w += padX * 2; h += padY * 2;
      }
      left = Math.max(0, Math.min(left, W - w));
      top = Math.max(0, Math.min(top, H - h));
      Object.assign(b.style, { left: left + 'px', top: top + 'px', width: w + 'px', height: h + 'px' });
      // 橢圓對話框：文字留在橢圓內側的方形範圍
      if (b.dataset.shape === 'ellipse') b.style.padding = `${h * 0.14}px ${w * 0.14}px`;
      fitText(b, w, h);
    }
  }
  function fitText(b, w, h) {
    let lo = 6, hi = Math.max(8, Math.min(30, h * 0.9, w * 0.9));
    b.style.fontSize = hi + 'px';
    if (b.scrollHeight <= h + 1 && b.scrollWidth <= w + 1) return;
    for (let i = 0; i < 7; i++) {
      const mid = (lo + hi) / 2;
      b.style.fontSize = mid + 'px';
      if (b.scrollHeight <= h + 1 && b.scrollWidth <= w + 1) lo = mid; else hi = mid;
    }
    b.style.fontSize = lo + 'px';
  }

  // 每一幀跟著圖片移動（捲動、翻頁、縮放都能對齊）
  function tick() {
    for (const map of [results, boxViews]) {
      for (const [el, st] of map) {
        if (!el.isConnected || (st.src && srcOf(el) !== st.src)) {
          st.layer.remove();
          map.delete(el);
          continue;
        }
        const r = contentRect(el);
        const onScreen = r.width > 0 && r.height > 0 && r.left < innerWidth && r.left + r.width > 0 &&
          r.top < innerHeight && r.top + r.height > 0;
        if (!st.shown || !onScreen) { st.layer.style.display = 'none'; continue; }
        st.layer.style.display = '';
        st.layer.style.transform = `translate(${r.left}px, ${r.top}px)`;
        if (Math.abs(r.width - st.lastW) > 0.5 || Math.abs(r.height - st.lastH) > 0.5) {
          st.layer.style.width = r.width + 'px';
          st.layer.style.height = r.height + 'px';
          st.lastW = r.width;
          st.lastH = r.height;
          if (map === results) layoutBubbles(st.layer, r.width, r.height);
        }
      }
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  // ---------- 主流程 ----------
  async function translate(el) {
    busy.add(el);
    updateBusy();
    const st = { layer: makeLayer(), src: srcOf(el), shown: true, lastW: 0, lastH: 0 };
    results.set(el, st);
    setStatus(st.layer, '翻譯中…');
    try {
      const { canvas } = await imageBase64(el);
      const A = analyzePage(canvas);
      const b64 = markedBase64(canvas, A);
      let { items, model } = await geminiWithRetry(b64, (msg) => setStatus(st.layer, msg));
      if (items.some((i) => KANA.test(i.text))) {
        setStatus(st.layer, '補翻漏掉的日文…');
        await fixKana(items, model);
      }
      items = placeItems(items, A);
      setStatus(st.layer, null);
      if (!items.length) toast('這頁沒有找到需要翻譯的文字');
      else toast(`翻譯完成（${model}）`, 1500);
      addBubbles(st.layer, items);
      if (model !== cfg.model) offerModel(model);
      st.lastW = st.lastH = 0; // 觸發重新排版
      history.push(items.map((i) => i.text).join(' / '));
      if (history.length > 10) history.shift();
    } catch (e) {
      st.layer.remove();
      results.delete(el);
      toast(e.message || String(e), 9000);
    } finally {
      busy.delete(el);
      updateBusy();
    }
  }
  function updateBusy() {
    goBtn.classList.toggle('mt-busy', busy.size > 0);
    goBtn.textContent = busy.size ? '…' : '譯';
  }

  async function askKey() {
    const key = prompt(
      '請貼上 Gemini API 金鑰\n（到 aistudio.google.com 免費申請）' + (cfg.apiKey ? '\n\n目前已設定：' + cfg.apiKey.slice(0, 6) + '…' : ''),
      ''
    );
    if (key !== null && key.trim()) {
      cfg.apiKey = key.trim();
      await GM.setValue('apiKey', cfg.apiKey);
      toast('金鑰已儲存');
    }
  }
  async function askModel() {
    const model = prompt('模型名稱（通常不用改）', cfg.model);
    if (model !== null && model.trim()) {
      cfg.model = model.trim();
      await GM.setValue('model', cfg.model);
      toast('模型已儲存');
    }
  }

  // 設定的模型失敗、改用備用模型成功時，問要不要把設定換成它
  // 同一個頁面裡每個模型只問一次，避免同時翻譯多頁時連續跳出
  const offeredModels = new Set();
  function offerModel(model) {
    if (offeredModels.has(model)) return;
    offeredModels.add(model);
    setTimeout(async () => {
      if (model === cfg.model) return;
      if (!confirm(`設定的模型「${cfg.model}」這次失敗了，改用「${model}」翻譯成功。\n\n要把設定換成「${model}」嗎？`)) return;
      cfg.model = model;
      await GM.setValue('model', cfg.model);
      toast(`已改用「${model}」`);
    }, 300); // 等譯文先畫出來再跳出詢問
  }

  // ---------- 按鈕大小與位置 ----------
  const SIZES = [['小', 0.8], ['中', 1], ['大', 1.3], ['特大', 1.6]];
  let uiScale = Number(await GM.getValue('uiScale', '1')) || 1;
  let uiPos = null; // { rx, ry }：左上角在畫面中的比例位置
  try { uiPos = JSON.parse(await GM.getValue('uiPos', '') || 'null'); } catch (_) { uiPos = null; }

  function uiSize() {
    return { w: 52 * uiScale, h: (52 + (34 + 8) * 2) * uiScale };
  }
  function applyUi() {
    ui.style.setProperty('--mt-s', uiScale);
    if (!uiPos) {
      Object.assign(ui.style, { left: '', top: '', right: '', bottom: '' });
      return;
    }
    const { w, h } = uiSize();
    const x = Math.max(4, Math.min(uiPos.rx * innerWidth, innerWidth - w - 4));
    const y = Math.max(4, Math.min(uiPos.ry * innerHeight, innerHeight - h - 4));
    Object.assign(ui.style, { left: x + 'px', top: y + 'px', right: 'auto', bottom: 'auto' });
  }
  applyUi();
  addEventListener('resize', applyUi);

  // 按住按鈕拖曳就能移動；放開後記住位置
  let drag = null;
  let justDragged = false;
  ui.addEventListener('pointerdown', (e) => {
    const r = ui.getBoundingClientRect();
    drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top, moved: false };
  });
  ui.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) < 8) return;
    if (!drag.moved) {
      drag.moved = true;
      ui.classList.add('mt-drag');
      try { ui.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    }
    e.preventDefault();
    uiPos = { rx: (drag.ox + dx) / innerWidth, ry: (drag.oy + dy) / innerHeight };
    applyUi();
  });
  const endDrag = async (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const moved = drag.moved;
    drag = null;
    ui.classList.remove('mt-drag');
    if (moved) {
      justDragged = true;
      setTimeout(() => (justDragged = false), 350);
      await GM.setValue('uiPos', JSON.stringify(uiPos));
    }
  };
  ui.addEventListener('pointerup', endDrag);
  ui.addEventListener('pointercancel', endDrag);

  // ---------- 設定選單 ----------
  function closeMenu() {
    document.getElementById('mt-menu')?.remove();
  }
  function openMenu() {
    if (document.getElementById('mt-menu')) return closeMenu();
    const m = document.createElement('div');
    m.id = 'mt-menu';
    m.innerHTML = `
      <div class="mt-title">漫畫翻譯設定</div>
      <div class="mt-label">按鈕大小</div>
      <div class="mt-row">${SIZES.map(([n, v]) => `<button data-size="${v}" class="${v === uiScale ? 'mt-on' : ''}">${n}</button>`).join('')}</div>
      <div class="mt-label">按鈕位置：按住「譯」直接拖曳就能移動</div>
      <button data-act="resetpos">按鈕放回右下角</button>
      <div class="mt-label">翻譯</div>
      <button data-act="key">${cfg.apiKey ? '更換' : '設定'} API 金鑰</button>
      <button data-act="model">更換模型（目前：${cfg.model}）</button>
      <button data-act="close">關閉</button>`;
    m.addEventListener('click', async (e) => {
      e.stopPropagation();
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.size) {
        uiScale = Number(b.dataset.size);
        await GM.setValue('uiScale', String(uiScale));
        applyUi();
        m.querySelectorAll('[data-size]').forEach((x) => x.classList.toggle('mt-on', x === b));
        return;
      }
      const act = b.dataset.act;
      closeMenu();
      if (act === 'resetpos') {
        uiPos = null;
        await GM.setValue('uiPos', '');
        applyUi();
      } else if (act === 'key') await askKey();
      else if (act === 'model') await askModel();
    });
    document.body.appendChild(m);
  }

  // ---------- 「框」按鈕：只在本機偵測，框出可能是文字的範圍（不呼叫 AI） ----------
  // 紅框（方形旁白框是實線）：偵測到的區域和送給 AI 的編號；橘框：從 L 形拆開的框
  // 藍色虛線：譯文實際會放的範圍
  async function showBoxes(el) {
    const st = { layer: makeLayer(), src: srcOf(el), shown: true, lastW: 0, lastH: 0 };
    boxViews.set(el, st);
    try {
      const { canvas } = await imageBase64(el);
      const A = analyzePage(canvas);
      if (!A) throw new Error('這張圖無法分析');
      const pct = (v, total) => (v / total) * 100 + '%';
      A.cands.forEach((cd, k) => {
        const b = document.createElement('div');
        b.className = 'mt-box' + (cd.split ? ' mt-split' : '');
        const o = cd.outer || cd;
        Object.assign(b.style, {
          left: pct(o.minX, A.w), top: pct(o.minY, A.h),
          width: pct(o.maxX - o.minX + 1, A.w), height: pct(o.maxY - o.minY + 1, A.h),
        });
        const n = document.createElement('span');
        n.className = 'mt-num';
        n.textContent = k + 1;
        b.appendChild(n);
        const [y0, x0, y1, x1] = A.regionBox(cd).box;
        const f = document.createElement('div');
        f.className = 'mt-fill';
        Object.assign(f.style, { left: x0 / 10 + '%', top: y0 / 10 + '%', width: (x1 - x0) / 10 + '%', height: (y1 - y0) / 10 + '%' });
        st.layer.append(f, b);
      });
      return A.cands.length;
    } catch (e) {
      st.layer.remove();
      boxViews.delete(el);
      throw e;
    }
  }
  async function onBox() {
    // 已經框過：清掉
    if (boxViews.size) {
      for (const st of boxViews.values()) st.layer.remove();
      boxViews.clear();
      boxBtn.classList.remove('mt-on');
      return;
    }
    const vis = visiblePages();
    if (!vis.length) return toast('畫面上找不到漫畫圖片');
    boxBtn.classList.add('mt-on');
    let total = 0;
    for (const el of vis) {
      try { total += await showBoxes(el); } catch (e) { toast(e.message || String(e), 6000); }
    }
    if (!boxViews.size) boxBtn.classList.remove('mt-on');
    else toast(`找到 ${total} 個可能的文字範圍\n紅框＝偵測範圍，藍虛線＝譯文位置`, 3000);
  }

  function visiblePages() {
    return candidates()
      .map((el) => ({ el, a: visibleArea(el) }))
      .filter((o) => o.a > innerWidth * innerHeight * 0.15)
      .sort((p, q) => q.a - p.a)
      .slice(0, MAX_PAGES_PER_TAP)
      .map((o) => o.el);
  }

  async function onGo() {
    if (!cfg.apiKey) {
      await askKey();
      if (!cfg.apiKey) return;
    }
    const vis = visiblePages();
    if (!vis.length) return toast('畫面上找不到漫畫圖片');

    const todo = vis.filter((el) => !results.has(el) && !busy.has(el));
    if (todo.length) {
      todo.forEach(translate);
      return;
    }
    // 畫面上的頁面都翻好了：切換顯示譯文／原文
    const anyShown = vis.some((el) => results.get(el)?.shown);
    vis.forEach((el) => { const st = results.get(el); if (st) st.shown = !anyShown; });
    toast(anyShown ? '顯示原文' : '顯示譯文', 1200);
  }

  goBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (!justDragged) onGo(); });
  boxBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (!justDragged) onBox(); });
  setBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (!justDragged) openMenu(); });
})();
