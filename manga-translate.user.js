// ==UserScript==
// @name         漫畫 AI 翻譯（Gemini）
// @namespace    manga-ai-translate
// @version      1.9.0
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
    #mt-ui #mt-set{width:calc(34px*var(--mt-s,1));height:calc(34px*var(--mt-s,1));font-size:calc(16px*var(--mt-s,1));opacity:.8}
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
  ui.innerHTML = '<button id="mt-set" aria-label="設定">⚙︎</button><button id="mt-go" aria-label="翻譯">譯</button>';
  document.body.appendChild(ui);
  const goBtn = ui.querySelector('#mt-go');
  const setBtn = ui.querySelector('#mt-set');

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
      'For each one return, in this order:',
      '- balloon_2d: [ymin, xmin, ymax, xmax], normalized to 0-1000, of the whole speech balloon / thought balloon / narration box that contains the text, including its outline. For text that is not inside any balloon, use the same value as box_2d.',
      '- original: the Japanese text of that balloon exactly as written (without furigana).',
      '- box_2d: [ymin, xmin, ymax, xmax], normalized to 0-1000. It must cover ALL the Japanese text of that bubble, every column from the first to the last character, including small text and trailing dashes or ellipses. When in doubt make it slightly larger, but stay inside the balloon/box.',
      '- text: a natural, fluent translation that keeps each character\'s tone and is about as long as the original. Do not add explanations.',
      'One item per balloon or box: never split one balloon into several items, and never merge two balloons into one item.',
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
  // 記住上次成功的模型，下次先用它；超過 3 小時就再試一次主要模型（品質通常比較好）
  const REMEMBER_MS = 3 * 60 * 60 * 1000;
  async function rememberedModel() {
    let saved = null;
    try { saved = JSON.parse(await GM.getValue('goodModel2', '') || 'null'); } catch (_) { /* ignore */ }
    if (!saved || !saved.name || Date.now() - saved.at > REMEMBER_MS) return null;
    return saved.name;
  }
  async function geminiWithRetry(b64, onRetry) {
    const first = (await rememberedModel()) || cfg.model;
    const models = [...new Set([first, cfg.model, ...FALLBACK_MODELS])];
    let lastErr;
    for (const model of models) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const items = await gemini(b64, model);
          await GM.setValue('goodModel2', model === cfg.model ? '' : JSON.stringify({ name: model, at: Date.now() }));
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
        balloon_2d: { type: 'ARRAY', items: { type: 'INTEGER' } },
        box_2d: { type: 'ARRAY', items: { type: 'INTEGER' } },
        original: { type: 'STRING' },
        text: { type: 'STRING' },
      },
      required: ['balloon_2d', 'box_2d', 'original', 'text'],
      propertyOrdering: ['balloon_2d', 'box_2d', 'original', 'text'],
    },
  };
  async function gemini(b64, model) {
    const arr = await callGemini(
      model,
      [{ inline_data: { mime_type: 'image/jpeg', data: b64 } }, { text: buildPrompt() }],
      PAGE_SCHEMA
    );
    return arr.filter((b) => b && Array.isArray(b.box_2d) && b.box_2d.length === 4 && b.text);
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

  // ---------- 對齊到實際的對話框 ----------
  // AI 給的框位置常常不準：從框內的白色像素往外填滿，找出整個白色對話框，用它的範圍來放譯文。
  // 找不到封閉的白色對話框（例如文字直接寫在背景上）時，就沿用 AI 的框。
  function refineBoxes(items, canvas) {
    const S = Math.min(1, 700 / Math.max(canvas.width, canvas.height));
    const w = Math.max(1, Math.round(canvas.width * S));
    const h = Math.max(1, Math.round(canvas.height * S));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.drawImage(canvas, 0, 0, w, h);
    let data;
    try { data = ctx.getImageData(0, 0, w, h).data; } catch (_) { return items; }

    const white = new Uint8Array(w * h);
    for (let i = 0, p = 0; i < white.length; i++, p += 4) {
      white[i] = data[p] * 0.3 + data[p + 1] * 0.59 + data[p + 2] * 0.11 >= 215 ? 1 : 0;
    }
    const label = new Int32Array(w * h); // 0 = 還沒處理
    const regions = [null];
    const queue = new Int32Array(w * h);
    const LIMIT = w * h * 0.15;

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

    const out = [];
    const byRegion = new Map();
    // 把 0-1000 的框換成縮圖上的像素座標
    function toPx(b) {
      if (!Array.isArray(b) || b.length !== 4) return null;
      let [y0, x0, y1, x1] = b.map((v) => Math.max(0, Math.min(1000, Number(v) || 0)));
      if (y1 < y0) [y0, y1] = [y1, y0];
      if (x1 < x0) [x0, x1] = [x1, x0];
      if (y1 - y0 < 3 || x1 - x0 < 3) return null;
      return { x0: (x0 / 1000) * (w - 1), x1: (x1 / 1000) * (w - 1), y0: (y0 / 1000) * (h - 1), y1: (y1 / 1000) * (h - 1) };
    }
    // 在框裡取點投票，找出大部分點落在哪個封閉的白色區域，並檢查大小、位置是否合理
    function findRegion(b, { from, to, minR, maxR, overlap }) {
      if (!b) return 0;
      const boxArea = Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));
      const votes = new Map();
      for (let gy = 0; gy <= 6; gy++) {
        for (let gx = 0; gx <= 6; gx++) {
          const fx = from + ((to - from) * gx) / 6, fy = from + ((to - from) * gy) / 6;
          const x = Math.round(b.x0 + (b.x1 - b.x0) * fx);
          const y = Math.round(b.y0 + (b.y1 - b.y0) * fy);
          const i = y * w + x;
          if (!white[i]) continue;
          const id = label[i] || flood(i);
          votes.set(id, (votes.get(id) || 0) + 1);
        }
      }
      const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
      let best = 0, bestV = 0;
      for (const [id, v] of votes) {
        const r = regions[id];
        if (r.bad) continue;
        const rArea = (r.maxX - r.minX + 1) * (r.maxY - r.minY + 1);
        if (rArea < boxArea * minR || rArea > boxArea * maxR) continue;
        if (cx < r.minX || cx > r.maxX || cy < r.minY || cy > r.maxY) continue;
        const ox = Math.max(0, Math.min(b.x1, r.maxX) - Math.max(b.x0, r.minX));
        const oy = Math.max(0, Math.min(b.y1, r.maxY) - Math.max(b.y0, r.minY));
        if (ox * oy < boxArea * overlap) continue;
        if (v > bestV) { best = id; bestV = v; }
      }
      return best;
    }

    for (const it of items) {
      // 先用 AI 框的整個對話框來找（比較準），找不到再用文字的框
      const best =
        findRegion(toPx(it.balloon_2d), { from: 0.25, to: 0.75, minR: 0.3, maxR: 1.6, overlap: 0.6 }) ||
        findRegion(toPx(it.box_2d), { from: 0.125, to: 0.875, minR: 0.15, maxR: 6, overlap: 0.5 });
      if (!best) { out.push(it); continue; }

      // 兩段譯文落在同一個對話框：合併成一段
      if (byRegion.has(best)) {
        const prev = byRegion.get(best);
        prev.text += (/[…！？。，、—!?.,]$/.test(prev.text) ? '' : '，') + it.text;
        continue;
      }
      const r = regions[best];
      const ry0 = (r.minY / (h - 1)) * 1000, ry1 = (r.maxY / (h - 1)) * 1000;
      const rx0 = (r.minX / (w - 1)) * 1000, rx1 = (r.maxX / (w - 1)) * 1000;
      // 白色面積佔外接方框九成以上是方形旁白框，否則當作橢圓對話框；譯文直接鋪滿整個框的內部
      const fill = r.n / ((r.maxX - r.minX + 1) * (r.maxY - r.minY + 1));
      const shape = fill > 0.9 ? 'rect' : 'ellipse';
      const k = shape === 'rect' ? 0.015 : 0.02;
      const ix = (rx1 - rx0) * k, iy = (ry1 - ry0) * k;
      const box = [ry0 + iy, rx0 + ix, ry1 - iy, rx1 - ix];
      const ni = { ...it, box_2d: box, snapped: true, shape };
      byRegion.set(best, ni);
      out.push(ni);
    }

    // 沒對齊到對話框的（例如飄在背景上的內心獨白），不要壓到已經對齊好的對話框：從重疊的那一側切掉
    const snappedBoxes = out.filter((i) => i.snapped).map((i) => i.box_2d);
    for (const it of out) {
      if (it.snapped) continue;
      let [y0, x0, y1, x1] = it.box_2d.map(Number);
      for (const [sy0, sx0, sy1, sx1] of snappedBoxes) {
        if (sx1 <= x0 || sx0 >= x1 || sy1 <= y0 || sy0 >= y1) continue;
        const cuts = [
          [sy1, x0, y1, x1], // 切掉上方
          [y0, x0, sy0, x1], // 切掉下方
          [y0, sx1, y1, x1], // 切掉左方
          [y0, x0, y1, sx0], // 切掉右方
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
    for (const [el, st] of results) {
      if (!el.isConnected || (st.src && srcOf(el) !== st.src)) {
        st.layer.remove();
        results.delete(el);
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
        layoutBubbles(st.layer, r.width, r.height);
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
      const { b64, canvas } = await imageBase64(el);
      let { items, model } = await geminiWithRetry(b64, (msg) => setStatus(st.layer, msg));
      if (items.some((i) => KANA.test(i.text))) {
        setStatus(st.layer, '補翻漏掉的日文…');
        await fixKana(items, model);
      }
      items = refineBoxes(items, canvas);
      setStatus(st.layer, null);
      if (!items.length) toast('這頁沒有找到需要翻譯的文字');
      else toast(`翻譯完成（${model}）`, 1500);
      addBubbles(st.layer, items);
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
      if (model.trim() !== cfg.model) await GM.setValue('goodModel2', '');
      cfg.model = model.trim();
      await GM.setValue('model', cfg.model);
      toast('模型已儲存');
    }
  }

  // ---------- 按鈕大小與位置 ----------
  const SIZES = [['小', 0.8], ['中', 1], ['大', 1.3], ['特大', 1.6]];
  let uiScale = Number(await GM.getValue('uiScale', '1')) || 1;
  let uiPos = null; // { rx, ry }：左上角在畫面中的比例位置
  try { uiPos = JSON.parse(await GM.getValue('uiPos', '') || 'null'); } catch (_) { uiPos = null; }

  function uiSize() {
    return { w: 52 * uiScale, h: (52 + 34 + 8) * uiScale };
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

  async function onGo() {
    if (!cfg.apiKey) {
      await askKey();
      if (!cfg.apiKey) return;
    }
    const vis = candidates()
      .map((el) => ({ el, a: visibleArea(el) }))
      .filter((o) => o.a > innerWidth * innerHeight * 0.15)
      .sort((p, q) => q.a - p.a)
      .slice(0, MAX_PAGES_PER_TAP)
      .map((o) => o.el);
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
  setBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (!justDragged) openMenu(); });
})();
