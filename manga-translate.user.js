// ==UserScript==
// @name         漫畫 AI 翻譯（Gemini）
// @namespace    manga-ai-translate
// @version      2.9.2
// @description  把漫畫圖片裡的日文翻成繁體中文，直接蓋在對話框上；也能把整話的圖依漫畫名稱存到電腦
// @match        *://*/*
// @updateURL    https://raw.githubusercontent.com/maxwell5782/manga_translator/main/manga-translate.user.js
// @downloadURL  https://raw.githubusercontent.com/maxwell5782/manga_translator/main/manga-translate.user.js
// @require      https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.js
// @grant        GM.xmlHttpRequest
// @grant        GM.getValue
// @grant        GM.setValue
// @connect      generativelanguage.googleapis.com
// @connect      api.anthropic.com
// @connect      *
// @run-at       document-idle
// @noframes
// ==/UserScript==

// 啟動出錯或卡住時，在畫面上顯示原因（手機上沒有主控台可以看）
let mtStage = '開始';
function mtShowError(msg) {
  const d = document.createElement('div');
  d.textContent = `漫畫翻譯腳本 ${typeof GM !== 'undefined' && GM.info ? GM.info.script.version : ''}（點一下關閉）：\n${msg}`;
  d.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:2147483647;background:#b00020;color:#fff;' +
    'font:13px/1.4 -apple-system,sans-serif;padding:10px;border-radius:8px;white-space:pre-wrap;max-height:40vh;overflow:auto';
  d.onclick = () => d.remove();
  (document.body || document.documentElement).appendChild(d);
}

(async () => {
  'use strict';
  if (window.top !== window.self) return;
  if (document.getElementById('mt-ui')) return;
  // 10 秒還沒畫出按鈕：顯示卡在哪一步
  setTimeout(() => {
    if (!document.getElementById('mt-ui')) mtShowError(`啟動卡住：10 秒還沒畫出按鈕，停在「${mtStage}」`);
  }, 10000);
  mtStage = '讀取設定（GM.getValue）';

  // ---------- 設定 ----------
  const DEFAULT_MODEL = 'gemini-flash-latest';
  const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';
  const MIN_SIDE = 250;      // 畫面上至少這麼大的圖才當作漫畫頁
  const MAX_UPLOAD = 1600;   // 上傳前縮到最長邊 1600px，省流量也省額度
  const MAX_PAGES_PER_TAP = 2;  // 「畫面上的頁」模式一次翻幾頁
  const BATCH_CONCURRENCY = 2;  // 「整話」模式同時翻幾頁

  // 手機、平板預設用規則找字（AI 模型 95 MB，太大）；電腦預設用 AI 模型
  const IS_MOBILE = /iPhone|iPad|iPod|Android|Mobile/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  // 電腦上的 Chrome、Edge 可以直接寫進選好的資料夾；其他瀏覽器改成打包 zip 下載
  const CAN_PICK_DIR = typeof window.showDirectoryPicker === 'function' && !IS_MOBILE;
  const cfg = {
    saveMode: CAN_PICK_DIR ? await GM.getValue('saveMode', 'folder') : 'zip', // 「存」：'folder'（存到資料夾）或 'zip'
    provider: await GM.getValue('provider', 'gemini'), // 翻譯用哪個 AI：'gemini' 或 'claude'
    apiKey: await GM.getValue('apiKey', ''),
    model: await GM.getValue('model', DEFAULT_MODEL),
    claudeKey: await GM.getValue('claudeKey', ''),
    claudeModel: await GM.getValue('claudeModel', DEFAULT_CLAUDE_MODEL),
    scope: await GM.getValue('scope', 'follow'), // 翻譯範圍：'follow'（跟著捲動）、'all'（整話）、'screen'（畫面上的頁）
    detector: await GM.getValue('detector', IS_MOBILE ? 'rules' : 'ai'), // 找字方式：'ai'（comic-text-detector 模型）、'rules'（analyzePage）或 'llm'（不先找字，位置交給翻譯的 AI 回報）
    ctdScore: Number(await GM.getValue('ctdScore', '0.4')) || 0.4, // AI 找字的信心門檻：越低框越多
    ctdNms: Number(await GM.getValue('ctdNms', '0.35')) || 0.35,   // 兩個框重疊超過這個比例就只留一個
    ctdSplit: (await GM.getValue('ctdSplit', 'on')) === 'on',       // 連在一起的對話框（雙泡）被框成一塊時拆開
  };

  const results = new Map(); // element -> { layer, src, shown, lastW, lastH }
  const boxViews = new Map(); // element -> { layer, src, shown, lastW, lastH }：「框」按鈕畫出的偵測範圍
  const busy = new Set();
  const history = [];        // 前幾頁的譯文，讓 AI 記得角色名字和劇情

  mtStage = '畫按鈕';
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
    .mt-fill{position:absolute;box-sizing:border-box;border:1.5px dashed rgba(0,110,255,.9);background:rgba(0,110,255,.08)}
    .mt-num{position:absolute;left:-2px;top:-2px;transform:translate(-35%,-35%);background:rgb(220,0,0);color:#fff;
      font:700 12px/1 -apple-system,sans-serif;padding:2px 4px;border-radius:4px}
    #mt-ui #mt-save.mt-on{background:rgba(30,140,70,.9);opacity:1}
    #mt-ui #mt-set,#mt-ui #mt-box,#mt-ui #mt-save{width:calc(34px*var(--mt-s,1));height:calc(34px*var(--mt-s,1));font-size:calc(16px*var(--mt-s,1));opacity:.8}
    #mt-ui #mt-go.mt-busy{background:rgba(40,90,200,.9)}
    #mt-ui #mt-go.mt-auto{background:rgba(30,140,70,.9)}
    #mt-menu{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:2147483647;width:min(300px,86vw);
      background:rgba(28,28,30,.96);color:#fff;border-radius:16px;padding:14px;box-shadow:0 8px 30px rgba(0,0,0,.5);
      font:15px/1.4 -apple-system,"PingFang TC",sans-serif;display:flex;flex-direction:column;gap:8px;max-height:90vh;overflow-y:auto}
    #mt-menu .mt-title{font-weight:700;font-size:16px;text-align:center;margin-bottom:2px}
    #mt-menu .mt-row{display:flex;gap:6px}
    #mt-menu button{all:unset;flex:1;text-align:center;padding:10px 6px;border-radius:10px;background:rgba(255,255,255,.12);
      cursor:pointer;-webkit-tap-highlight-color:transparent}
    #mt-menu button.mt-on{background:#2f6fde}
    #mt-menu .mt-label{font-size:13px;opacity:.7;margin-top:4px}
    #mt-menu .mt-numrow{align-items:center}
    #mt-menu .mt-numrow input[type=range]{flex:1;min-width:0;margin:0;accent-color:#2f6fde}
    #mt-menu .mt-numrow input[type=number]{all:unset;box-sizing:border-box;width:58px;padding:7px 6px;border-radius:8px;
      background:rgba(255,255,255,.12);color:#fff;text-align:center;font:15px/1.2 -apple-system,sans-serif}
    #mt-menu .mt-numrow button{flex:0 0 auto;padding:7px 10px}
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
  ui.innerHTML = '<button id="mt-save" aria-label="把整話的圖存到電腦">存</button><button id="mt-box" aria-label="框出文字範圍">框</button><button id="mt-set" aria-label="設定">⚙︎</button><button id="mt-go" aria-label="翻譯">譯</button>';
  document.body.appendChild(ui);
  const goBtn = ui.querySelector('#mt-go');
  const saveBtn = ui.querySelector('#mt-save');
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
    // 「交給翻譯 AI」找字：圖上沒有紅框，位置全由 AI 回報
    const marks = cfg.detector === 'llm'
      ? [
        'For each piece of text return, in this order:',
        '- id: always 0.',
        '- box_2d: [ymin, xmin, ymax, xmax] normalized to 0-1000 (0 is the top or left edge of the image, 1000 the bottom or right edge), tightly covering every character of that piece of text, including all columns of vertical text. Be precise: the translation is drawn over exactly this box and must hide the original text.',
      ]
      : [
        'Areas of text that were detected automatically are outlined in red, with a red number label at their top-left corner. The red marks are not part of the manga: ignore them when reading.',
        'For each piece of text return, in this order:',
        '- id: the number of the red outline around this text, or 0 if the text has no numbered outline. Read the number carefully.',
        '- box_2d: only when id is 0, [ymin, xmin, ymax, xmax] normalized to 0-1000 covering all of that text; when id is not 0, use [0, 0, 0, 0].',
      ];
    return [
      'You are translating one page of a Japanese manga into Traditional Chinese as used in Taiwan (繁體中文、台灣用語).',
      'Find every piece of text a reader needs: speech bubbles, thought bubbles, narration boxes, signs, and handwritten lines.',
      'Ignore furigana (the small ruby text beside kanji), page numbers, and staff credits.',
      ...marks,
      '- original: the Japanese text exactly as written (without furigana).',
      '- text: a natural, fluent translation that keeps each character\'s tone and is about as long as the original. Do not add explanations.',
      'One item per balloon or box: never split one balloon into several items, and never merge two balloons into one item.' + (cfg.detector === 'llm' ? '' : ' Two different items must never use the same id.'),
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
      const out = cfg.provider === 'claude'
        ? (await callClaude([{ type: 'text', text: prompt }], CLAUDE_LINES_SCHEMA, 'low')).data.lines
        : await callGemini(model, [{ text: prompt }], { type: 'ARRAY', items: { type: 'STRING' } });
      bad.forEach((it, k) => {
        const t = out[k];
        if (typeof t === 'string' && t.trim() && !KANA.test(t)) it.text = t.trim();
      });
    } catch (_) {
      /* 補翻失敗就保留原本的結果 */
    }
  }

  // ---------- 呼叫 Claude ----------
  // 每百萬 token 的美金價格（輸入, 輸出），用來估算花費
  const CLAUDE_PRICES = {
    'claude-opus-5-5': [4, 20], 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5], 'claude-fable-5-2': [8, 40],
  };
  const claudeSpend = { usd: 0 }; // 這個分頁開著以來花的錢（估算）
  const CLAUDE_PAGE_SCHEMA = {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            box_2d: { type: 'array', items: { type: 'integer' } },
            original: { type: 'string' },
            text: { type: 'string' },
          },
          required: ['id', 'box_2d', 'original', 'text'],
          additionalProperties: false,
        },
      },
    },
    required: ['items'],
    additionalProperties: false,
  };
  const CLAUDE_LINES_SCHEMA = {
    type: 'object',
    properties: { lines: { type: 'array', items: { type: 'string' } } },
    required: ['lines'],
    additionalProperties: false,
  };
  function claudeError(status, body) {
    const msg = body?.error?.message || '';
    const model = cfg.claudeModel;
    const detail = `\n（${model}，HTTP ${status}${msg ? '：' + msg.slice(0, 100) : ''}）`;
    let text;
    if (status === 401) text = 'Claude API 金鑰無效，請點 ⚙︎ 重新設定';
    else if (status === 403) text = 'Claude API 金鑰沒有權限，請確認金鑰是否正確';
    else if (status === 404) text = `找不到模型「${model}」，請點 ⚙︎ 換一個模型名稱`;
    else if (status === 400 && /credit balance/i.test(msg)) text = 'Claude API credits 不夠了，請到 platform.claude.com 查看';
    else if (status === 429) text = '請求太頻繁，請等一下再試';
    else if (status >= 500) text = 'Claude 伺服器忙碌中，請稍後再試';
    else text = '翻譯失敗';
    const err = new Error(text + detail);
    err.status = status;
    return err;
  }
  // 送出內容，回傳 { data: 解析好的 JSON, usd: 這次大約花多少美金 }
  function callClaude(content, schema, effort = 'medium') {
    const model = cfg.claudeModel;
    const body = { model, max_tokens: 16000, output_config: { effort, format: { type: 'json_schema', schema } }, messages: [{ role: 'user', content }] };
    // 遇到安全拒答時，伺服器自動換別的模型重跑（這幾個模型支援）
    const fallback = /^claude-(opus-5|fable-5|sonnet-5-5)/.test(model);
    if (fallback) body.fallbacks = 'default';
    return new Promise((resolve, reject) => {
      GM.xmlHttpRequest({
        method: 'POST',
        url: 'https://api.anthropic.com/v1/messages',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': cfg.claudeKey,
          'anthropic-version': '2026-10-21',
          'anthropic-dangerous-direct-browser-access': 'true',
          ...(fallback ? { 'anthropic-beta': 'server-side-fallback-2026-07-01' } : {}),
        },
        data: JSON.stringify(body),
        timeout: 180000,
        onload: (r) => {
          let j = null;
          try { j = JSON.parse(r.responseText); } catch (_) { /* ignore */ }
          if (r.status !== 200 || !j) return reject(claudeError(r.status, j));
          const [pin, pout] = CLAUDE_PRICES[j.model] || CLAUDE_PRICES[model] || CLAUDE_PRICES[DEFAULT_CLAUDE_MODEL];
          const u = j.usage || {};
          const usd = ((u.input_tokens || 0) * pin + (u.cache_creation_input_tokens || 0) * pin * 1.25 +
            (u.cache_read_input_tokens || 0) * pin * 0.1 + (u.output_tokens || 0) * pout) / 1e6;
          claudeSpend.usd += usd;
          if (j.stop_reason === 'refusal') return reject(Object.assign(new Error('Claude 拒絕翻譯這一頁'), { noRetry: true }));
          if (j.stop_reason === 'max_tokens') return reject(new Error('AI 回答太長被截斷，請再按一次'));
          const text = (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
          try {
            resolve({ data: JSON.parse(text), usd });
          } catch (_) {
            reject(new Error('AI 沒有回傳可用的結果，請再按一次'));
          }
        },
        onerror: () => reject(new Error('連線失敗，請檢查網路')),
        ontimeout: () => reject(new Error('等太久了，請再試一次')),
      });
    });
  }
  async function claudeWithRetry(b64, onRetry) {
    for (let attempt = 0; ; attempt++) {
      try {
        const { data, usd } = await callClaude([
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } },
          { type: 'text', text: buildPrompt() },
        ], CLAUDE_PAGE_SCHEMA);
        const items = (data.items || []).filter((b) => b && b.text && (Number(b.id) > 0 || validBox(b.box_2d)));
        return { items, model: cfg.claudeModel, usd };
      } catch (e) {
        const s = e.status || 0;
        // 金鑰錯誤、credits 不夠、拒答：重試也沒用
        if (e.noRetry || (s && !(s >= 500 || s === 429)) || attempt >= 2) throw e;
        onRetry(`伺服器忙碌，重試中（${attempt + 1}/2）…`);
        await sleep(attempt === 0 ? 2000 : 5000);
      }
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

  // 譯文放的位置：在對話框裡就用對話框內側的空間，不在就把文字範圍稍微放大
  // cd.region 是 regions 裡的編號（0＝不在對話框裡）
  function regionBoxOf(cd, w, h, regions) {
    let { minX, minY, maxX, maxY } = cd;
    const pad = Math.max(2, Math.round(cd.char * 0.4));
    minX -= pad; minY -= pad; maxX += pad; maxY += pad;
    if (cd.region) {
      const r = regions[cd.region];
      const ix = (r.maxX - r.minX) * 0.1, iy = (r.maxY - r.minY) * 0.1;
      minX = Math.min(minX, r.minX + ix); maxX = Math.max(maxX, r.maxX - ix);
      minY = Math.min(minY, r.minY + iy); maxY = Math.max(maxY, r.maxY - iy);
    }
    minX = Math.max(0, minX); minY = Math.max(0, minY);
    maxX = Math.min(w - 1, maxX); maxY = Math.min(h - 1, maxY);
    return {
      box: [(minY / (h - 1)) * 1000, (minX / (w - 1)) * 1000, (maxY / (h - 1)) * 1000, (maxX / (w - 1)) * 1000],
      shape: 'rect',
      outer: cd.outer,
    };
  }

  // 沒有編號的文字：找跟 AI 給的框重疊最多的文字範圍
  function snapTextOf(b, cands, w, h) {
    const [y0, x0, y1, x1] = normBox(b);
    const bx0 = (x0 / 1000) * (w - 1), bx1 = (x1 / 1000) * (w - 1);
    const by0 = (y0 / 1000) * (h - 1), by1 = (y1 / 1000) * (h - 1);
    let best = null, bestO = 0;
    for (const cd of cands) {
      const ox = Math.max(0, Math.min(bx1, cd.maxX) - Math.max(bx0, cd.minX));
      const oy = Math.max(0, Math.min(by1, cd.maxY) - Math.max(by0, cd.minY));
      const o = (ox * oy) / Math.max(1, (cd.maxX - cd.minX) * (cd.maxY - cd.minY));
      if (o > bestO) { best = cd; bestO = o; }
    }
    return bestO >= 0.4 ? best : null;
  }

  function analyzePage(canvas) {
    const S = Math.min(1, 1000 / Math.max(canvas.width, canvas.height));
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
    // 白色區域（對話框、旁白框的內部）：用來把同一個對話框裡的字合成一塊，也決定譯文能放多大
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

    // ---------- 找字 ----------
    // 字是一顆顆小小的墨色塊，四周是底色（黑字白底；或白字黑底）。
    // 頭髮、衣服、網點的墨色塊不是太大，就是四周是灰色的陰影和網點。
    const BG_LIGHT = 215, BG_DARK = 80;
    const comp = new Int32Array(w * h);
    const glyphs = [];
    const inkIn = new Map(); // 白色區域 → 裡面有幾筆墨色
    const stack = new Int32Array(w * h);
    function findGlyphs(isInk, isBg, invert) {
      comp.fill(0);
      let next = 1;
      for (let s0 = 0; s0 < w * h; s0++) {
        if (comp[s0] || !isInk(gray[s0])) continue;
        const id = next++;
        let top = 0, n = 0, minX = w, minY = h, maxX = 0, maxY = 0, big = false;
        comp[s0] = id;
        stack[top++] = s0;
        while (top) {
          const i = stack[--top];
          n++;
          const x = i % w, y = (i / w) | 0;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          for (let dy = -1; dy <= 1; dy++) {
            const yy = y + dy;
            if (yy < 0 || yy >= h) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const xx = x + dx;
              if (xx < 0 || xx >= w) continue;
              const j = yy * w + xx;
              if (!comp[j] && isInk(gray[j])) { comp[j] = id; stack[top++] = j; }
            }
          }
        }
        const bw = maxX - minX + 1, bh = maxY - minY + 1;
        const size = Math.max(bw, bh);
        // 這一筆在哪個白色區域裡（看正上方、正左方的白色）；記下每個區域裡有幾筆墨色
        let rid = 0;
        if (!invert) {
          const cx = (minX + maxX) >> 1, cy = (minY + maxY) >> 1;
          rid = (minY > 1 && label[(minY - 2) * w + cx]) || (minX > 1 && label[cy * w + minX - 2]) || 0;
          if (rid && n >= 3) inkIn.set(rid, (inkIn.get(rid) || 0) + 1);
        }
        if (n < 2 || size > 48 || size < 2) continue; // 雜點，或大到不像字（線稿、頭髮）
        if (size > Math.min(bw, bh) * 8) continue; // 又細又長的是線
        // 外圍一圈（離字 2～3 個像素）大部分要是底色，不能有很多灰色
        let bg = 0, mid = 0, t = 0;
        for (let y = minY - 3; y <= maxY + 3; y++) {
          for (let x = minX - 3; x <= maxX + 3; x++) {
            if (y >= minY - 1 && y <= maxY + 1 && x >= minX - 1 && x <= maxX + 1) continue;
            if (x < 0 || y < 0 || x >= w || y >= h) continue;
            const g = gray[y * w + x];
            t++;
            if (isBg(g)) bg++;
            else if (!isInk(g)) mid++;
          }
        }
        // （旁邊緊貼著的別的字也算墨色，不扣分）
        if (!t || bg < (bg + mid) * 0.8 || bg < t * 0.35) continue;
        // 字本身的範圍裡，灰色不能太多（網點、陰影）
        let inMid = 0;
        for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
          const g = gray[y * w + x];
          if (comp[y * w + x] !== id && !isInk(g) && !isBg(g)) inMid++;
        }
        if (inMid > bw * bh * 0.35) continue;
        glyphs.push({ minX, minY, maxX, maxY, size, n, invert, rid });
      }
    }
    // 底色不一定是純白／純黑：淺灰漸層上的黑字、深色漸層上的白字也算
    findGlyphs((g) => g < 140, (g) => g >= BG_LIGHT, false); // 淺色底黑字
    findGlyphs((g) => g >= 215, (g) => g < BG_DARK, true); // 深色底白字

    // ---------- 把排在一起的字組成一塊 ----------
    const parent = glyphs.map((_, i) => i);
    const find = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
    const CELL = 32;
    const grid = new Map();
    glyphs.forEach((g, i) => {
      for (let cy = Math.floor(g.minY / CELL); cy <= Math.floor(g.maxY / CELL); cy++) {
        for (let cx = Math.floor(g.minX / CELL); cx <= Math.floor(g.maxX / CELL); cx++) {
          const key = cy * 1000 + cx;
          if (!grid.has(key)) grid.set(key, []);
          grid.get(key).push(i);
        }
      }
    });
    glyphs.forEach((a, i) => {
      const reach = Math.min(14, Math.max(4, a.size * 0.8));
      for (let cy = Math.floor((a.minY - reach) / CELL); cy <= Math.floor((a.maxY + reach) / CELL); cy++) {
        for (let cx = Math.floor((a.minX - reach) / CELL); cx <= Math.floor((a.maxX + reach) / CELL); cx++) {
          for (const j of grid.get(cy * 1000 + cx) || []) {
            if (j <= i) continue;
            const b = glyphs[j];
            if (a.invert !== b.invert) continue;
            const T = Math.min(14, Math.max(4, Math.max(a.size, b.size) * 0.8));
            const gx = Math.max(a.minX - b.maxX, b.minX - a.maxX);
            const gy = Math.max(a.minY - b.maxY, b.minY - a.maxY);
            if (gx <= T && gy <= T) parent[find(i)] = find(j);
          }
        }
      }
    });
    const groups = new Map();
    glyphs.forEach((g, i) => {
      const r = find(i);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r).push(g);
    });

    // 這塊字在哪個白色區域裡（對話框）：看字周圍的白色像素屬於哪一塊
    function regionAround(b) {
      const votes = new Map();
      const vote = (x, y) => {
        if (x < 0 || y < 0 || x >= w || y >= h) return;
        const id = label[y * w + x];
        if (id) votes.set(id, (votes.get(id) || 0) + 1);
      };
      for (let x = b.minX - 3; x <= b.maxX + 3; x++) { vote(x, b.minY - 3); vote(x, b.maxY + 3); }
      for (let y = b.minY - 3; y <= b.maxY + 3; y++) { vote(b.minX - 3, y); vote(b.maxX + 3, y); }
      let best = 0, bv = 0;
      for (const [id, v] of votes) if (v > bv) { best = id; bv = v; }
      return best;
    }

    // 每一群字的範圍、大小、像不像字
    const bboxArea = (r) => (r.maxX - r.minX + 1) * (r.maxY - r.minY + 1);
    // 對話框：不太大、內部幾乎都是白色（整格分格的白色背景比較大，裡面也有很多圖）
    // 對話框裡的墨色大部分都是字；衣服、牆壁這類白色區域裡，墨色大多是線條
    const glyphIn = new Map();
    for (const g of glyphs) if (g.rid) glyphIn.set(g.rid, (glyphIn.get(g.rid) || 0) + 1);
    const textRatio = (id) => (glyphIn.get(id) || 0) / Math.max(1, inkIn.get(id) || 0);
    // 對話框：不太大、內部幾乎都是白色（整格分格的白色背景比較大，裡面也有很多圖）
    const balloon = (id) => id && !regions[id].bad && bboxArea(regions[id]) < w * h * 0.08 && regions[id].n > bboxArea(regions[id]) * 0.55;
    function measure(b) {
      const sizes = b.list.map((g) => g.size).sort((p, q) => p - q);
      b.char = sizes[Math.floor(sizes.length * 0.9)]; // 大約一個字的大小
      b.count = b.list.length;
      b.ink = b.list.reduce((t, g) => t + g.n, 0);
      let mid = 0, bg = 0, t = 0;
      for (let y = b.minY; y <= b.maxY; y++) for (let x = b.minX; x <= b.maxX; x++) {
        const g = gray[y * w + x];
        t++;
        if (b.invert ? g < BG_DARK : g >= BG_LIGHT) bg++;
        else if (b.invert ? g < 215 : g >= 140) mid++;
      }
      b.dens = b.ink / t;
      b.mid = mid / t;
      b.bgr = bg / t;
    }
    let blocks = [];
    for (const list of groups.values()) {
      const b = { minX: w, minY: h, maxX: 0, maxY: 0, list, invert: list[0].invert };
      for (const g of list) {
        b.minX = Math.min(b.minX, g.minX); b.minY = Math.min(b.minY, g.minY);
        b.maxX = Math.max(b.maxX, g.maxX); b.maxY = Math.max(b.maxY, g.maxY);
      }
      // 字在哪個對話框裡（只算對話框大小的白色區域；頁面背景、大片白色衣服不算）
      const id = b.invert ? 0 : regionAround(b);
      b.region = balloon(id) ? id : 0;
      measure(b);
      blocks.push(b);
    }
    // 一顆一顆的字排成一行：字的大小正常、墨色比例像字（太稀是零散的線條，太密是黑色色塊）、底色乾淨。
    // 在對話框裡的條件寬一點；飄在背景上的要更像字（字夠多、排得夠密）
    const raw = blocks;
    const longSide = (b) => Math.max(b.maxX - b.minX, b.maxY - b.minY) + 1;
    const shortSide = (b) => Math.min(b.maxX - b.minX, b.maxY - b.minY) + 1;
    blocks = blocks.filter((b) => {
      if (b.char < 8 || b.char > 40 || b.dens > 0.4) return false;
      if (shortSide(b) < b.char * 0.6) return false; // 細細的一條是線（虛線、地板），不是一行字
      const room = b.region ? regions[b.region].n / bboxArea(b) : 0; // 對話框比字大多少
      // 對話框裡只有一兩個字（「？」「あっ」）：對話框要比字大很多（眼白這種小區域不算）
      if (b.region && textRatio(b.region) >= 0.8 && b.count >= 2 && b.count < 6) {
        if (room >= 3 && b.char >= 10 && b.dens >= 0.15 && b.mid <= 0.15 && b.bgr >= 0.55) return true;
      }
      // 只有幾筆的短句：要排成細長的一行、寫得夠密（眼睛、小花紋大多是一團）
      const line = longSide(b) >= shortSide(b) * 1.6;
      if (b.count >= 3 && b.count < 6) {
        if (!line || b.dens < 0.2) return false;
        if (b.bgr >= 0.55 && b.mid <= 0.2) return true;
        return b.dens >= 0.25 && b.bgr >= 0.4 && b.mid <= 0.25; // 灰色背景上的短句
      }
      // 底色要夠多；字夠多又寫得夠密的一段（漸層、淺灰底上的字），底色可以少一點
      if (b.bgr < (b.dens >= 0.18 ? 0.5 : b.count >= 10 && b.dens >= 0.1 && b.mid <= 0.22 ? 0.4 : 0.55)) return false;
      // 字很多的一大段，即使底色有點灰、字距比較鬆，也還是字
      const midMax = b.count >= 30 || b.dens >= 0.18 ? 0.25 : b.count >= 10 && b.dens >= 0.1 ? 0.22 : 0.16;
      if (b.region && textRatio(b.region) >= 0.5) return b.count >= 6 && b.dens >= (b.count >= 20 ? 0.06 : 0.07) && b.mid <= Math.min(midMax, b.count >= 30 || b.dens >= 0.18 ? 1 : 0.15);
      return b.count >= 6 && b.dens >= (b.count >= 40 ? 0.06 : 0.08) && b.mid <= midMax;
    });
    // 特別大、又只有幾筆的（比這頁一般的字大很多），多半是圖（眼睛、葉子），不是字
    const chars = blocks.filter((b) => b.count >= 10).map((b) => b.char).sort((p, q) => p - q);
    const pageChar = chars.length ? chars[chars.length >> 1] : 15;
    blocks = blocks.filter((b) => b.region || b.count >= 10 || b.char <= pageChar * 1.4);
    // 同一個對話框裡的、或緊鄰的幾行字合成一塊
    for (let changed = true; changed;) {
      changed = false;
      for (let i = 0; i < blocks.length && !changed; i++) {
        for (let j = i + 1; j < blocks.length && !changed; j++) {
          const a = blocks[i], b = blocks[j];
          if (a.invert !== b.invert) continue;
          // 分別在兩個對話框裡的，就算靠得很近也不合併
          if (a.region && b.region && a.region !== b.region) continue;
          const T = Math.min(a.char, b.char); // 用比較小的字算距離，大字（狀聲詞）才不會把周圍的字都串在一起
          const gx = Math.max(a.minX - b.maxX, b.minX - a.maxX);
          const gy = Math.max(a.minY - b.maxY, b.minY - a.maxY);
          const oy = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
          // 直書的相鄰兩行（中間可能夾著振假名）：上下大半重疊，左右隔不到一個半字
          const near = (gx <= T && gy <= T) || (gx <= T * 1.6 && oy > Math.min(a.maxY - a.minY, b.maxY - b.minY) * 0.5);
          if (!near && !(a.region && a.region === b.region)) continue;
          a.minX = Math.min(a.minX, b.minX); a.minY = Math.min(a.minY, b.minY);
          a.maxX = Math.max(a.maxX, b.maxX); a.maxY = Math.max(a.maxY, b.maxY);
          a.list = a.list.concat(b.list);
          a.region = a.region || b.region;
          measure(a);
          blocks.splice(j, 1);
          changed = true;
        }
      }
    }
    // 同一個對話框裡沒被選上的零星筆畫（短的一行、小字）也算進去，紅框才會框住整段字
    for (const r of raw) {
      if (blocks.includes(r) || !r.region || textRatio(r.region) < 0.5) continue;
      if (r.char > 40 || r.dens < 0.05 || r.mid > 0.15 || r.bgr < 0.55) continue;
      const m = blocks.find((b) => b.region === r.region);
      if (!m) continue;
      m.minX = Math.min(m.minX, r.minX); m.minY = Math.min(m.minY, r.minY);
      m.maxX = Math.max(m.maxX, r.maxX); m.maxY = Math.max(m.maxY, r.maxY);
    }
    const cands = blocks;
    // 照日漫閱讀順序編號（大致由上到下、由右到左），最多 60 個
    cands.sort((ra, rb) => {
      const rowA = Math.round(ra.minY / (h / 12)), rowB = Math.round(rb.minY / (h / 12));
      return rowA - rowB || rb.maxX - ra.maxX;
    });
    cands.splice(60);
    for (const cd of cands) cd.outer = { minX: cd.minX, minY: cd.minY, maxX: cd.maxX, maxY: cd.maxY };

    return {
      cands, w, h,
      regionBox: (cd) => regionBoxOf(cd, w, h, regions),
      snapText: (b) => snapTextOf(b, cands, w, h),
    };
  }

  // ---------- AI 找字（comic-text-detector，onnxruntime-web） ----------
  // 模型在瀏覽器裡跑：優先 WebGPU，不行就用 WASM（CPU）。任何一步失敗都退回 analyzePage 的規則。
  // 前後處理跟 tools/run_ctd.py 一樣，說明見 docs/text-detector.md。
  const CTD = {
    ORT_DIST: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/', // 要跟 @require 的版本一樣
    MODEL_URLS: [
      'https://github.com/zyddnys/manga-image-translator/releases/download/beta-0.2.1/comictextdetector.pt.onnx',
      'https://huggingface.co/mayocream/comic-text-detector-onnx/resolve/main/comic-text-detector.onnx', // 同一個檔案的鏡像
    ],
    MODEL_BYTES: 94669756,
    CACHE_KEY: 'comictextdetector.pt.onnx',
    S: 1024,
    session: null,   // Promise<{ sess, ep }>
    failed: '',      // 這次開網頁已經失敗過的原因（之後直接用規則，不再重試）
    queue: Promise.resolve(), // 同一個模型一次只算一頁
  };

  function withTimeout(p, ms, msg) {
    let t;
    return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(msg)), ms); })]).finally(() => clearTimeout(t));
  }

  // 模型存在這個網站的 IndexedDB（每個網站各存一份，只在第一次下載）
  function ctdDb() {
    return new Promise((resolve, reject) => {
      const rq = indexedDB.open('mt-ctd', 1);
      rq.onupgradeneeded = () => rq.result.createObjectStore('files');
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    });
  }
  async function ctdCacheGet() {
    try {
      const db = await ctdDb();
      const v = await new Promise((resolve, reject) => {
        const rq = db.transaction('files').objectStore('files').get(CTD.CACHE_KEY);
        rq.onsuccess = () => resolve(rq.result);
        rq.onerror = () => reject(rq.error);
      });
      db.close();
      if (v instanceof Blob && v.size === CTD.MODEL_BYTES) return await v.arrayBuffer();
    } catch (_) { /* 沒有快取或不能用 IndexedDB：重新下載 */ }
    return null;
  }
  async function ctdCachePut(buf) {
    try {
      const db = await ctdDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('files', 'readwrite');
        tx.objectStore('files').put(new Blob([buf]), CTD.CACHE_KEY);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    } catch (_) { /* 存不了就算了，下次再下載 */ }
  }
  function gmFetchBuffer(url, onProgress) {
    return new Promise((resolve, reject) => {
      GM.xmlHttpRequest({
        method: 'GET',
        url,
        responseType: 'arraybuffer',
        timeout: 10 * 60 * 1000,
        onprogress: (e) => onProgress && onProgress(e.loaded, e.total || CTD.MODEL_BYTES),
        onload: (r) => (r.status >= 200 && r.status < 300 && r.response ? resolve(r.response) : reject(new Error('HTTP ' + r.status))),
        onerror: () => reject(new Error('連線失敗')),
        ontimeout: () => reject(new Error('下載逾時')),
      });
    });
  }
  async function ctdModel(onStatus) {
    let buf = await ctdCacheGet();
    if (buf) return buf;
    let err;
    for (const url of CTD.MODEL_URLS) {
      try {
        onStatus('下載找字模型（95 MB，只需一次）…');
        buf = await gmFetchBuffer(url, (n, total) => onStatus(`下載找字模型 ${Math.floor((n / total) * 100)}%（只需一次）`));
        if (buf.byteLength !== CTD.MODEL_BYTES) throw new Error('檔案大小不對');
        await ctdCachePut(buf);
        return buf;
      } catch (e) { err = e; }
    }
    throw new Error('模型下載失敗：' + (err && err.message));
  }
  async function ctdLoad(onStatus) {
    if (typeof ort === 'undefined') throw new Error('onnxruntime-web 沒有載入');
    ort.env.wasm.wasmPaths = CTD.ORT_DIST;
    ort.env.wasm.numThreads = 1; // 不需要 SharedArrayBuffer 和 worker
    ort.env.wasm.proxy = false;
    const buf = await ctdModel(onStatus);
    onStatus('載入找字模型…');
    const eps = [];
    if (navigator.gpu) {
      try { if (await navigator.gpu.requestAdapter()) eps.push('webgpu'); } catch (_) { /* 沒有 GPU */ }
    }
    eps.push('wasm');
    let err;
    for (const ep of eps) {
      try {
        const sess = await withTimeout(ort.InferenceSession.create(buf, { executionProviders: [ep] }), 120000, '載入模型逾時');
        console.info('[漫畫翻譯] 找字模型使用', ep);
        return { sess, ep };
      } catch (e) { err = e; console.warn('[漫畫翻譯] 找字模型無法用', ep, e); }
    }
    throw err || new Error('無法建立模型');
  }

  // 等比縮到長邊 1024，貼在左上角，其他補黑；轉成 [1,3,1024,1024] 的 0–1 RGB
  function ctdInput(canvas) {
    const S = CTD.S, W = canvas.width, H = canvas.height;
    const r = Math.min(S / H, S / W);
    const c = document.createElement('canvas');
    c.width = S;
    c.height = S;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, S, S);
    ctx.imageSmoothingQuality = 'medium';
    ctx.drawImage(canvas, 0, 0, Math.round(W * r), Math.round(H * r));
    const px = ctx.getImageData(0, 0, S, S).data;
    const N = S * S;
    const x = new Float32Array(3 * N);
    for (let i = 0, p = 0; i < N; i++, p += 4) {
      x[i] = px[p] / 255;
      x[N + i] = px[p + 1] / 255;
      x[2 * N + i] = px[p + 2] / 255;
    }
    return { x, r };
  }
  // blk 每列 cx, cy, w, h, obj, cls0, cls1；分數 > minScore、NMS（IoU > nms 的只留分數高的），換回原圖座標，照閱讀順序排
  // 參考實作 tools/run_ctd.py 用的是 0.4 和 0.35（選單的「標準」）
  function ctdBoxes(blk, rows, r, W, H, minScore = 0.4, nms = 0.35) {
    const cand = [];
    for (let i = 0; i < rows; i++) {
      const o = i * 7;
      const score = blk[o + 4] * Math.max(blk[o + 5], blk[o + 6]);
      if (!(score > minScore)) continue;
      const bw = blk[o + 2], bh = blk[o + 3];
      cand.push({ x: blk[o] - bw / 2, y: blk[o + 1] - bh / 2, w: bw, h: bh, score });
    }
    cand.sort((a, b) => b.score - a.score);
    const keep = [];
    for (const a of cand) {
      const overlaps = keep.some((b) => {
        const ix = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const iy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (ix <= 0 || iy <= 0) return false;
        const inter = ix * iy;
        return inter / (a.w * a.h + b.w * b.h - inter) > nms;
      });
      if (!overlaps) keep.push(a);
    }
    const out = keep.map((b) => ({ x: b.x / r, y: b.y / r, w: b.w / r, h: b.h / r }));
    out.sort((a, b) => Math.round(a.y / (H / 12)) - Math.round(b.y / (H / 12)) || (b.x + b.w) - (a.x + a.w));
    return out;
  }

  // 模型偶爾把連在一起的兩個對話框（雙泡、三泡）框成一塊。拆開的條件：
  // 1. 框裡的直書字依「行」分組：相鄰兩行上下範圍重疊不到一半，就是不同組（可能在不同的泡泡）
  // 2. 兩組之間的白色區域有「頸部」：連接兩組最寬的路徑，最窄處不到兩邊泡泡寬度的一半
  //    （同一個圓泡泡裡排成階梯狀的字沒有頸部，不會被拆）
  // 全部在模型的 1024×1024 輸入圖上算：x 是輸入（CHW，0–1），seg 是文字像素的機率
  const SPLIT_NECK = 0.5;
  function ctdSplitBoxes(boxes, x, seg, r, H) {
    const S = CTD.S, N = S * S;
    const out = [];
    for (const b of boxes) {
      const parts = ctdSplitOne([b.x * r, b.y * r, b.w * r, b.h * r], x, seg, S, N);
      if (parts.length < 2) { out.push(b); continue; }
      for (const q of parts) out.push({ x: q[0] / r, y: q[1] / r, w: q[2] / r, h: q[3] / r });
    }
    out.sort((a, b) => Math.round(a.y / (H / 12)) - Math.round(b.y / (H / 12)) || (b.x + b.w) - (a.x + a.w));
    return out;
  }
  function ctdSplitOne(b, x, seg, S, N) {
    const x0 = Math.max(0, Math.floor(b[0])), y0 = Math.max(0, Math.floor(b[1]));
    const x1 = Math.min(S, Math.ceil(b[0] + b[2])), y1 = Math.min(S, Math.ceil(b[1] + b[3]));
    const bw = x1 - x0, bh = y1 - y0;
    if (bw < 4 || bh < 4) return [b];
    const isText = (X, Y) => seg[Y * S + X] > 0.3;
    // 1. 一行一行（每個 x 至少 2 個文字像素算有字）
    const cols = [];
    let total = 0;
    for (let i = 0; i < bw;) {
      let n = 0;
      for (let j = 0; j < bh; j++) if (isText(x0 + i, y0 + j)) n++;
      if (n < 2) { i++; continue; }
      const c = { x0: i, x1: i, y0: bh, y1: -1, n: 0 };
      for (; i < bw; i++) {
        let k = 0;
        for (let j = 0; j < bh; j++) if (isText(x0 + i, y0 + j)) { k++; if (j < c.y0) c.y0 = j; if (j > c.y1) c.y1 = j; }
        if (k < 2) break;
        c.x1 = i;
        c.n += k;
      }
      total += c.n;
      cols.push(c);
    }
    if (total < 30 || cols.length < 2) return [b];
    const groups = [{ ...cols[cols.length - 1] }]; // 由右到左
    for (let k = cols.length - 2; k >= 0; k--) {
      const g = groups[groups.length - 1], c = cols[k];
      const ov = Math.min(g.y1, c.y1) - Math.max(g.y0, c.y0);
      if (ov >= 0.5 * Math.min(g.y1 - g.y0, c.y1 - c.y0)) {
        g.x0 = Math.min(g.x0, c.x0); g.y0 = Math.min(g.y0, c.y0); g.y1 = Math.max(g.y1, c.y1); g.n += c.n;
      } else groups.push({ ...c });
    }
    const gs = groups.filter((g) => g.n >= total * 0.15);
    if (gs.length < 2) return [b];
    // 2. 白色區域（白底或字）的距離圖，範圍比框大一點（泡泡會超出字的範圍）
    const M = Math.round(Math.max(bw, bh) * 0.15);
    const X0 = Math.max(0, x0 - M), Y0 = Math.max(0, y0 - M), X1 = Math.min(S, x1 + M), Y1 = Math.min(S, y1 + M);
    const w = X1 - X0, h = Y1 - Y0, INF = 1e9;
    const dist = new Float32Array(w * h);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const p = (Y0 + j) * S + X0 + i;
      const gray = (0.299 * x[p] + 0.587 * x[N + p] + 0.114 * x[2 * N + p]) * 255;
      dist[j * w + i] = gray >= 170 || seg[p] > 0.3 ? INF : 0;
    }
    const A = 0.955, B = 1.3693; // 跟 OpenCV DIST_L2（3×3）一樣的權重
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const k = j * w + i;
      let d = dist[k];
      if (!d) continue;
      if (i > 0) d = Math.min(d, dist[k - 1] + A);
      if (j > 0) {
        d = Math.min(d, dist[k - w] + A);
        if (i > 0) d = Math.min(d, dist[k - w - 1] + B);
        if (i < w - 1) d = Math.min(d, dist[k - w + 1] + B);
      }
      dist[k] = d;
    }
    for (let j = h - 1; j >= 0; j--) for (let i = w - 1; i >= 0; i--) {
      const k = j * w + i;
      let d = dist[k];
      if (!d) continue;
      if (i < w - 1) d = Math.min(d, dist[k + 1] + A);
      if (j < h - 1) {
        d = Math.min(d, dist[k + w] + A);
        if (i < w - 1) d = Math.min(d, dist[k + w + 1] + B);
        if (i > 0) d = Math.min(d, dist[k + w - 1] + B);
      }
      dist[k] = d;
    }
    // 一塊字裡離邊界最遠的點（它所在泡泡的中心附近）
    const seedOf = (g) => {
      let best = -1, bv = -1;
      for (let j = g.y0; j <= g.y1; j++) for (let i = g.x0; i <= g.x1; i++) {
        const k = (y0 - Y0 + j) * w + (x0 - X0 + i);
        if (dist[k] > bv) { bv = dist[k]; best = k; }
      }
      return best;
    };
    const seeds = gs.map(seedOf);
    const seen = new Uint8Array(w * h), queue = new Int32Array(w * h);
    const reach = (a, c, t) => { // 只走 dist ≥ t 的地方，a 走得到 c 嗎（4 連通）
      seen.fill(0);
      let head = 0, tail = 0;
      queue[tail++] = a; seen[a] = 1;
      while (head < tail) {
        const k = queue[head++];
        if (k === c) return true;
        const i = k % w;
        for (const n of [i > 0 ? k - 1 : -1, i < w - 1 ? k + 1 : -1, k - w, k + w]) {
          if (n < 0 || n >= w * h || seen[n] || dist[n] < t) continue;
          seen[n] = 1; queue[tail++] = n;
        }
      }
      return false;
    };
    const neck = (a, c) => {
      let lo = 0, hi = Math.min(dist[a], dist[c]);
      if (hi >= INF / 2) return INF; // 整片都是白的
      for (let it = 0; it < 10; it++) {
        const mid = (lo + hi) / 2;
        if (reach(a, c, mid)) lo = mid; else hi = mid;
      }
      return lo;
    };
    // 相鄰兩組之間有頸部，就是不同的泡泡
    const lobes = [seeds[0]];
    for (let k = 1; k < gs.length; k++) {
      const a = seeds[k - 1], c = seeds[k];
      if (neck(a, c) < SPLIT_NECK * Math.min(dist[a], dist[c])) lobes.push(c);
    }
    if (lobes.length < 2) return [b];
    // 每一行分給跟它連得最寬的泡泡（分組時可能把隔壁泡泡的一行併進來）
    const keep = lobes.map(() => []);
    for (const c of cols) {
      const sc = seedOf(c);
      let best = 0, bv = -1;
      lobes.forEach((l, k) => { const v = neck(sc, l); if (v > bv) { bv = v; best = k; } });
      keep[best].push(c);
    }
    if (keep.filter((grp) => grp.length).length < 2) return [b];
    return keep.filter((grp) => grp.length).map((grp) => {
      const gx0 = Math.min(...grp.map((g) => g.x0)), gx1 = Math.max(...grp.map((g) => g.x1));
      const gy0 = Math.min(...grp.map((g) => g.y0)), gy1 = Math.max(...grp.map((g) => g.y1));
      return [x0 + gx0 - 1, y0 + gy0 - 1, gx1 - gx0 + 3, gy1 - gy0 + 3];
    });
  }

  // 用模型找字。回傳跟 analyzePage 一樣的形狀；不能用就回傳 null（呼叫的地方退回規則）
  async function detectText(canvas, onStatus = () => {}) {
    if (cfg.detector !== 'ai' || CTD.failed) return null;
    try {
      if (!CTD.session) CTD.session = ctdLoad(onStatus);
      const { sess } = await CTD.session;
      onStatus('找字中…');
      const W = canvas.width, H = canvas.height;
      const { x, r } = ctdInput(canvas);
      const job = CTD.queue.then(() => withTimeout(
        sess.run({ images: new ort.Tensor('float32', x, [1, 3, CTD.S, CTD.S]) }, cfg.ctdSplit ? ['blk', 'seg'] : ['blk']),
        60000, '找字逾時'));
      CTD.queue = job.catch(() => {});
      const res = await job;
      const blk = typeof res.blk.getData === 'function' ? await res.blk.getData() : res.blk.data;
      let boxes = ctdBoxes(blk, res.blk.dims[1], r, W, H, cfg.ctdScore, cfg.ctdNms);
      if (cfg.ctdSplit && boxes.length) {
        const seg = typeof res.seg.getData === 'function' ? await res.seg.getData() : res.seg.data;
        boxes = ctdSplitBoxes(boxes, x, seg, r, H);
      }
      const cands = boxes.slice(0, 60).map((b) => {
        const cd = {
          minX: Math.max(0, Math.floor(b.x)), minY: Math.max(0, Math.floor(b.y)),
          maxX: Math.min(W - 1, Math.ceil(b.x + b.w)), maxY: Math.min(H - 1, Math.ceil(b.y + b.h)),
          region: 0,
        };
        // 大約一個字的大小：只用來決定譯文框要比文字範圍大多少
        cd.char = Math.max(8, Math.min(cd.maxX - cd.minX, cd.maxY - cd.minY, Math.max(W, H) * 0.02));
        cd.outer = { minX: cd.minX, minY: cd.minY, maxX: cd.maxX, maxY: cd.maxY };
        return cd;
      });
      return {
        cands, w: W, h: H, byModel: true,
        regionBox: (cd) => regionBoxOf(cd, W, H, null),
        snapText: (b) => snapTextOf(b, cands, W, H),
      };
    } catch (e) {
      CTD.failed = (e && e.message) || String(e);
      CTD.session = null;
      console.warn('[漫畫翻譯] AI 找字失敗，改用規則', e);
      return null;
    }
  }
  // 找字：先用 AI 模型，不能用就用規則
  async function findText(canvas, onStatus) {
    return (await detectText(canvas, onStatus)) || analyzePage(canvas);
  }
  // 加在完成提示後面：AI 找字失敗、改用規則時說明原因
  function detectNote() {
    return cfg.detector === 'ai' && CTD.failed ? `\n（AI 找字不能用，已改用規則：${CTD.failed}）` : '';
  }

  // 在要送給 AI 的圖上畫出文字範圍的紅框和編號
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
        region = A.snapText(it.box_2d);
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
  // batch：整話翻譯時不跳每頁的完成提示，失敗時把錯誤交給排隊的地方處理
  async function translate(el, batch = false) {
    busy.add(el);
    updateBusy();
    const st = { layer: makeLayer(), src: srcOf(el), shown: true, lastW: 0, lastH: 0 };
    results.set(el, st);
    setStatus(st.layer, '翻譯中…');
    try {
      const { canvas } = await imageBase64(el);
      // 「交給翻譯 AI」：不在本機找字，送沒有紅框的圖，譯文照 AI 回報的位置放
      const A = cfg.detector === 'llm' ? null : await findText(canvas, (msg) => setStatus(st.layer, msg));
      setStatus(st.layer, '翻譯中…');
      const b64 = markedBase64(canvas, A);
      const spent0 = claudeSpend.usd;
      const onRetry = (msg) => setStatus(st.layer, msg);
      let { items, model } = cfg.provider === 'claude' ? await claudeWithRetry(b64, onRetry) : await geminiWithRetry(b64, onRetry);
      if (items.some((i) => KANA.test(i.text))) {
        setStatus(st.layer, '補翻漏掉的日文…');
        await fixKana(items, model);
      }
      items = placeItems(items, A);
      setStatus(st.layer, null);
      // Claude：顯示這頁和這個分頁累計大約花了多少錢
      const cost = cfg.provider === 'claude' ? `，約 $${(claudeSpend.usd - spent0).toFixed(3)}，累計 $${claudeSpend.usd.toFixed(2)}` : '';
      if (batch) { /* 進度由排隊的地方顯示 */ }
      else if (!items.length) toast('這頁沒有找到需要翻譯的文字' + (cost ? `（${cost.slice(1)}）` : ''));
      else toast(`翻譯完成（${model}${cost}）` + detectNote(), detectNote() ? 6000 : 2500);
      addBubbles(st.layer, items);
      if (cfg.provider === 'gemini' && model !== cfg.model) offerModel(model);
      st.lastW = st.lastH = 0; // 觸發重新排版
      history.push(items.map((i) => i.text).join(' / '));
      if (history.length > 10) history.shift();
    } catch (e) {
      st.layer.remove();
      results.delete(el);
      if (batch) throw e;
      toast(e.message || String(e), 9000);
    } finally {
      busy.delete(el);
      updateBusy();
    }
  }
  function updateBusy() {
    const on = busy.size > 0 || batch.list.length > 0;
    goBtn.classList.toggle('mt-busy', on);
    goBtn.classList.toggle('mt-auto', batch.follow && !on);
    goBtn.textContent = on ? '…' : batch.follow ? '自' : '譯';
  }

  function hasKey() {
    return cfg.provider === 'claude' ? !!cfg.claudeKey : !!cfg.apiKey;
  }
  async function askKey() {
    if (cfg.provider === 'claude') {
      const key = prompt(
        '請貼上 Claude API 金鑰\n（到 platform.claude.com/keys/api-keys 建立，要建在有 credits 的組織）' +
          (cfg.claudeKey ? '\n\n目前已設定：' + cfg.claudeKey.slice(0, 10) + '…' : ''),
        ''
      );
      if (key !== null && key.trim()) {
        cfg.claudeKey = key.trim();
        await GM.setValue('claudeKey', cfg.claudeKey);
        toast('金鑰已儲存');
      }
      return;
    }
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
    if (cfg.provider === 'claude') {
      const model = prompt(`Claude 模型名稱（預設 ${DEFAULT_CLAUDE_MODEL}；便宜的有 claude-sonnet-5-5、claude-haiku-5-5）`, cfg.claudeModel);
      if (model !== null && model.trim()) {
        cfg.claudeModel = model.trim();
        await GM.setValue('claudeModel', cfg.claudeModel);
        toast('模型已儲存');
      }
      return;
    }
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
  const DETECTORS = [['AI 模型', 'ai'], ['規則', 'rules'], ['交給翻譯 AI', 'llm']];
  // AI 找字的數字設定：[設定名稱, 標準值]，範圍 0.01～0.99
  const CTD_PARAMS = { ctdScore: 0.4, ctdNms: 0.35 };
  const numRow = (key) => `<div class="mt-row mt-numrow">
        <input type="range" min="0.01" max="0.99" step="0.01" value="${cfg[key]}" data-num="${key}">
        <input type="number" min="0.01" max="0.99" step="0.01" value="${cfg[key]}" data-num="${key}">
        <button data-reset="${key}">標準</button></div>`;
  const SCOPES = [['跟著捲動', 'follow'], ['整話', 'all'], ['畫面上的頁', 'screen']];
  let uiScale = Number(await GM.getValue('uiScale', '1')) || 1;
  let uiPos = null; // { rx, ry }：左上角在畫面中的比例位置
  try { uiPos = JSON.parse(await GM.getValue('uiPos', '') || 'null'); } catch (_) { uiPos = null; }

  function uiSize() {
    return { w: 52 * uiScale, h: (52 + (34 + 8) * 3) * uiScale };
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
      <div class="mt-label">按「譯」時翻譯（「框」在「畫面上的頁」以外都框整話）</div>
      <div class="mt-row">${SCOPES.map(([n, v]) => `<button data-scope="${v}" class="${v === cfg.scope ? 'mt-on' : ''}">${n}</button>`).join('')}</div>
      <div class="mt-label">找字方式（「交給翻譯 AI」：不先找字，位置由 Gemini／Claude 回報）</div>
      <div class="mt-row">${DETECTORS.map(([n, v]) => `<button data-det="${v}" class="${v === cfg.detector ? 'mt-on' : ''}">${n}</button>`).join('')}</div>
      <div class="mt-label">AI 找字：信心門檻（標準 0.4；越小框越多，也越容易框到圖）</div>
      ${numRow('ctdScore')}
      <div class="mt-label">AI 找字：重疊的框（標準 0.35；兩框重疊超過這個比例只留一個，越小越容易併成一個）</div>
      ${numRow('ctdNms')}
      <div class="mt-label">AI 找字：連在一起的對話框被框成一塊時</div>
      <div class="mt-row">${[['拆開', 'on'], ['不拆', 'off']].map(([n, v]) => `<button data-split="${v}" class="${(v === 'on') === cfg.ctdSplit ? 'mt-on' : ''}">${n}</button>`).join('')}</div>
      <div class="mt-label">存圖：「存」把整話的圖存到「漫畫名稱／第幾話」資料夾</div>
      ${CAN_PICK_DIR ? `<div class="mt-row">${[['存到資料夾', 'folder'], ['打包 zip', 'zip']].map(([n, v]) => `<button data-save="${v}" class="${v === cfg.saveMode ? 'mt-on' : ''}">${n}</button>`).join('')}</div>
      <button data-act="savedir">更換存檔資料夾</button>` : '<div class="mt-label">這個瀏覽器會打包成 zip 下載，解壓縮後就是分好的資料夾</div>'}
      <div class="mt-label">翻譯用的 AI（Claude 用 API credits，會顯示每頁大約花多少錢）</div>
      <div class="mt-row">${[['Gemini', 'gemini'], ['Claude', 'claude']].map(([n, v]) => `<button data-prov="${v}" class="${v === cfg.provider ? 'mt-on' : ''}">${n}</button>`).join('')}</div>
      <button data-act="key">${hasKey() ? '更換' : '設定'} ${cfg.provider === 'claude' ? 'Claude' : 'Gemini'} API 金鑰</button>
      <button data-act="model">更換模型（目前：${cfg.provider === 'claude' ? cfg.claudeModel : cfg.model}）</button>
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
      if (b.dataset.scope) {
        cfg.scope = b.dataset.scope;
        await GM.setValue('scope', cfg.scope);
        m.querySelectorAll('[data-scope]').forEach((x) => x.classList.toggle('mt-on', x === b));
        return;
      }
      if (b.dataset.det) {
        cfg.detector = b.dataset.det;
        CTD.failed = ''; // 重新選 AI 模型時再試一次
        await GM.setValue('detector', cfg.detector);
        m.querySelectorAll('[data-det]').forEach((x) => x.classList.toggle('mt-on', x === b));
        refreshBoxes();
        return;
      }
      if (b.dataset.split) {
        cfg.ctdSplit = b.dataset.split === 'on';
        await GM.setValue('ctdSplit', b.dataset.split);
        m.querySelectorAll('[data-split]').forEach((x) => x.classList.toggle('mt-on', x === b));
        refreshBoxes();
        return;
      }
      if (b.dataset.prov) {
        cfg.provider = b.dataset.prov;
        await GM.setValue('provider', cfg.provider);
        closeMenu();
        openMenu(); // 重畫選單：金鑰和模型按鈕跟著換
        return;
      }
      if (b.dataset.save) {
        cfg.saveMode = b.dataset.save;
        await GM.setValue('saveMode', cfg.saveMode);
        m.querySelectorAll('[data-save]').forEach((x) => x.classList.toggle('mt-on', x === b));
        return;
      }
      if (b.dataset.reset) {
        setNum(b.dataset.reset, CTD_PARAMS[b.dataset.reset], true);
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
      else if (act === 'savedir') {
        try {
          const h = await pickDir();
          cfg.saveMode = 'folder';
          await GM.setValue('saveMode', 'folder');
          toast(`之後存到「${h.name}」資料夾`);
        } catch (err) {
          if (err.name !== 'AbortError') toast(`不能用這個資料夾：${err.message || err}`, 6000);
        }
      }
    });
    // 數字設定：拖滑桿或輸入數字，停下來 0.4 秒後存檔並重新框
    const numTimers = {}; // 每個設定各自一個計時器，連續改兩個設定時都會存到
    // typing：正在輸入的那一格先不改寫（不然打「0.3」打到「0」就會被改掉）
    function setNum(key, v, now, typing = null) {
      v = Math.round(Math.min(0.99, Math.max(0.01, v)) * 100) / 100;
      cfg[key] = v;
      m.querySelectorAll(`[data-num="${key}"]`).forEach((x) => { if (x !== typing && Number(x.value) !== v) x.value = v; });
      clearTimeout(numTimers[key]);
      numTimers[key] = setTimeout(() => GM.setValue(key, String(cfg[key])), now ? 0 : 400);
      clearTimeout(numTimers.redraw);
      numTimers.redraw = setTimeout(refreshBoxes, now ? 0 : 400);
    }
    m.addEventListener('input', (e) => {
      const x = e.target.closest('[data-num]');
      if (!x || x.value === '' || isNaN(Number(x.value))) return; // 數字還沒打完
      setNum(x.dataset.num, Number(x.value), false, x);
    });
    m.addEventListener('change', (e) => {
      const x = e.target.closest('[data-num]');
      if (x) setNum(x.dataset.num, Number(x.value) || CTD_PARAMS[x.dataset.num], false);
    });
    // 在選單裡打字時，不要讓網站把按鍵當成翻頁之類的快捷鍵
    for (const t of ['keydown', 'keyup', 'keypress']) m.addEventListener(t, (e) => e.stopPropagation());
    document.body.appendChild(m);
  }

  // ---------- 「框」按鈕：只在本機偵測，框出可能是文字的範圍（不呼叫 AI） ----------
  // 紅框：找到的文字範圍和送給 AI 的編號
  // 藍色虛線：譯文實際會放的範圍
  async function showBoxes(el) {
    const st = { layer: makeLayer(), src: srcOf(el), shown: true, lastW: 0, lastH: 0 };
    boxViews.set(el, st);
    try {
      const { canvas } = await imageBase64(el);
      const A = await findText(canvas, (msg) => setStatus(st.layer, msg));
      setStatus(st.layer, null);
      if (!A) throw new Error('這張圖無法分析');
      const pct = (v, total) => (v / total) * 100 + '%';
      A.cands.forEach((cd, k) => {
        const b = document.createElement('div');
        b.className = 'mt-box';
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
  // 畫面上有「框」的結果時，改了找字設定就重新框一次，馬上看得到差別（已經翻好的頁不會重翻）
  function refreshBoxes() {
    if (!boxViews.size) return;
    onBox(); // 清掉
    onBox(); // 用新設定重新框
  }
  async function onBox() {
    // 已經框過：清掉
    if (boxViews.size) {
      for (const st of boxViews.values()) st.layer.remove();
      boxViews.clear();
      boxBtn.classList.remove('mt-on');
      return;
    }
    if (cfg.detector === 'llm') return toast('找字方式是「交給翻譯 AI」：不先找字，沒有框可以看。\n譯文會放在 AI 回報的位置', 4000);
    const vis = cfg.scope === 'screen' ? visiblePages() : allPages();
    if (!vis.length) return toast('畫面上找不到漫畫圖片');
    boxBtn.classList.add('mt-on');
    let total = 0, n = 0;
    for (const el of vis) {
      if (!boxBtn.classList.contains('mt-on')) return; // 中途按了「框」清除
      if (vis.length > 1) toast(`框出文字範圍 ${++n}/${vis.length}…`, 60000);
      try {
        await ensureLoaded(el);
        if (!boxBtn.classList.contains('mt-on')) return;
        total += await showBoxes(el);
      } catch (e) { toast(e.message || String(e), 6000); }
    }
    if (!boxViews.size) boxBtn.classList.remove('mt-on');
    else toast(`找到 ${total} 個可能的文字範圍\n紅框＝找到的文字，藍虛線＝譯文位置` + detectNote(), detectNote() ? 6000 : 3000);
  }

  function visiblePages() {
    return candidates()
      .map((el) => ({ el, a: visibleArea(el) }))
      .filter((o) => o.a > innerWidth * innerHeight * 0.15)
      .sort((p, q) => q.a - p.a)
      .slice(0, MAX_PAGES_PER_TAP)
      .map((o) => o.el);
  }

  // ---------- 整話：同一話的所有頁（包括還沒捲到、還沒載入的） ----------
  // 從畫面上的大圖出發，找跟它同一種的圖：class 一樣的，或在同一個容器裡的
  const LAZY_ATTRS = ['data-src', 'data-original', 'data-lazy-src', 'data-lazy'];
  function lazySrc(el) {
    for (const a of LAZY_ATTRS) { const v = el.getAttribute(a); if (v && !v.startsWith('data:')) return v; }
    return '';
  }
  function allPages(fromHere = true) {
    const seeds = candidates();
    const set = new Set(seeds);
    for (const s of seeds) {
      const cls = s.getAttribute('class') || '';
      const scope = cls ? document : s.parentElement?.parentElement?.parentElement || document;
      for (const el of scope.querySelectorAll(s.tagName.toLowerCase())) {
        if ((el.getAttribute('class') || '') !== cls || el.closest('#mt-root, #mt-ui')) continue;
        // 已經載入、但很小的圖（圖示、縮圖）不算；還沒載入的先算進來
        if (isReady(el) && Math.max(el.naturalWidth || el.width, el.naturalHeight || el.height) < MIN_SIDE && !lazySrc(el)) continue;
        set.add(el);
      }
    }
    const list = [...set].sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    if (!fromHere) return list;
    // 從畫面上這頁開始往後翻，最後才回頭翻前面的
    const here = visiblePages()[0];
    const k = here ? list.indexOf(here) : -1;
    return k > 0 ? list.slice(k).concat(list.slice(0, k)) : list;
  }
  // 還沒載入的圖（loading="lazy" 或 data-src）：讓它現在就載入
  async function ensureLoaded(el) {
    const big = () => isReady(el) && Math.max(el.naturalWidth || el.width, el.naturalHeight || el.height) >= MIN_SIDE;
    if (big()) return;
    if (el.tagName === 'IMG') {
      if (el.loading === 'lazy') el.loading = 'eager';
      const ds = lazySrc(el);
      if (ds && el.getAttribute('src') !== ds) el.src = ds;
    }
    for (let t = 0; t < 150; t++) { // 最多等 30 秒
      await sleep(200);
      if (big()) return;
    }
    throw new Error('圖片載入不了');
  }

  // ---------- 存圖：把這一話的圖存到電腦，依漫畫名稱分資料夾 ----------
  // 從網頁標題猜「漫畫名稱」和「第幾話」，存之前讓使用者確認、修改
  const TITLE_SEP = /\s*[|｜]\s*|\s+[-–—»]\s+/;
  const CHAPTER_RE = /第\s*[0-9０-９.一二三四五六七八九十百千零〇]+\s*[話话回章卷集部]|[0-9０-９]+(?:\.[0-9]+)?\s*[話话화]|\b(?:chapter|chap|ch|episode|ep|vol)\.?\s*[0-9]+(?:\.[0-9]+)?|#\s*[0-9]+/i;
  function cleanName(s) {
    // Windows 資料夾名稱不能用的字元換成空白
    return (s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 80);
  }
  function guessNames() {
    const titles = [
      document.querySelector('meta[property="og:title"]')?.content,
      document.title,
      document.querySelector('h1')?.textContent,
    ].filter(Boolean).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
    for (const t of titles) {
      const parts = t.split(TITLE_SEP).map((s) => s.trim()).filter(Boolean);
      for (let i = 0; i < parts.length; i++) {
        const m = parts[i].match(CHAPTER_RE);
        if (!m) continue;
        // 「漫畫名 第3話」、「漫畫名 - 第3話」、「第3話 - 漫畫名」
        let manga = parts[i].slice(0, m.index).replace(/[\s\-–—:：,、・【「『(（[]+$/, '');
        if (!manga && i > 0) manga = parts[i - 1];
        if (!manga && i + 1 < parts.length) manga = parts[i + 1];
        if (cleanName(manga)) return { manga: cleanName(manga), chapter: cleanName(m[0]) };
      }
    }
    // 標題看不出第幾話：漫畫名用標題第一段，話名用網址最後一段
    const seg = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() || '').replace(/\.\w+$/, '');
    return {
      manga: cleanName((titles[0] || '').split(TITLE_SEP)[0]) || location.hostname,
      chapter: cleanName(seg) || new Date().toISOString().slice(0, 10),
    };
  }
  // 話名裡的數字：「第12話」→ 12、「第十二話」→ 12、「Chapter 3.5」→ 3.5；沒有數字就用整個話名
  const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const CN_UNIT = { 十: 10, 百: 100, 千: 1000 };
  function chapterNum(name) {
    const s = (name || '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
    const m = s.match(/[0-9]+(?:\.[0-9]+)?/);
    if (m) return m[0].replace(/^0+(?=\d)/, '');
    const cn = s.match(/[零〇一二三四五六七八九十百千]+/);
    if (cn) {
      let total = 0, cur = 0;
      for (const ch of cn[0]) {
        if (ch in CN_DIGIT) cur = CN_DIGIT[ch];
        else { total += (cur || 1) * CN_UNIT[ch]; cur = 0; }
      }
      return String(total + cur);
    }
    return name || '';
  }
  // 問要存到哪個資料夾；改過的漫畫名稱會記住，下一話自動套用
  async function askSavePath() {
    const g = guessNames();
    let memo = {};
    try { memo = JSON.parse(await GM.getValue('saveNames', '{}')) || {}; } catch (_) { memo = {}; }
    const manga = memo[g.manga] || g.manga;
    const ans = prompt('存到哪個資料夾？\n格式：漫畫名稱/第幾話\n（改過的漫畫名稱會記住，下一話自動套用）', `${manga}/${g.chapter}`);
    if (ans == null) return null;
    const segs = ans.split(/[\\/]/).map(cleanName).filter(Boolean);
    if (!segs.length) return null;
    if (segs.length >= 2 && segs[0] !== manga) {
      if (segs[0] === g.manga) delete memo[g.manga];
      else memo[g.manga] = segs[0];
      await GM.setValue('saveNames', JSON.stringify(memo));
    }
    return segs;
  }

  // 讀出一頁的原始圖檔（不縮小、不重新壓縮）
  const IMG_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'image/bmp': 'bmp' };
  function bigReady(el) {
    return isReady(el) && Math.max(el.naturalWidth || el.width, el.naturalHeight || el.height) >= MIN_SIDE;
  }
  function canvasBlob(source, w, h) {
    return new Promise((resolve, reject) => {
      const fail = () => reject(new Error('這張圖受網站保護，無法讀取'));
      try {
        let c = source;
        if (source.tagName !== 'CANVAS') {
          c = document.createElement('canvas');
          c.width = w;
          c.height = h;
          c.getContext('2d').drawImage(source, 0, 0);
        }
        c.toBlob((b) => (b ? resolve(b) : fail()), 'image/png');
      } catch (_) { fail(); }
    });
  }
  async function pageBlob(el) {
    if (el.tagName !== 'IMG') {
      if (!bigReady(el)) await ensureLoaded(el);
      return canvasBlob(el);
    }
    // 還沒載入但知道真正網址（data-src）的圖，直接下載，不用等它在頁面上載入
    let url = bigReady(el) ? srcOf(el) : lazySrc(el);
    if (!url) {
      await ensureLoaded(el);
      url = srcOf(el);
    }
    try {
      const b = /^(blob|data):/.test(url) ? await (await fetch(url)).blob() : await gmFetchBlob(new URL(url, location.href).href);
      if (!b.size || /^text\//.test(b.type)) throw new Error('不是圖片');
      return b;
    } catch (_) {
      // 下載不到（例如 blob: 網址已經失效）：從頁面上已經顯示的圖讀出來
      if (!bigReady(el)) await ensureLoaded(el);
      return canvasBlob(el, el.naturalWidth, el.naturalHeight);
    }
  }
  function extOf(blob, el) {
    if (IMG_EXT[blob.type]) return IMG_EXT[blob.type];
    const m = (srcOf(el) || lazySrc(el) || '').match(/\.(jpe?g|png|webp|gif|avif|bmp)(?:$|[?#])/i);
    return m ? m[1].toLowerCase().replace('jpeg', 'jpg') : 'jpg';
  }

  // 不壓縮的 zip（圖片本來就壓縮過了）；檔名標成 UTF-8，中文資料夾名解壓縮後不會變亂碼
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(u8) {
    let c = 0xffffffff;
    for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function makeZip(files) { // files: [{ name: '漫畫/第1話/001.jpg', data: Uint8Array }]
    const enc = new TextEncoder();
    const d = new Date();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const body = [], central = [];
    let offset = 0;
    for (const f of files) {
      const name = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true);
      h.setUint16(4, 20, true);
      h.setUint16(6, 0x0800, true); // UTF-8 檔名
      h.setUint16(10, time, true);
      h.setUint16(12, date, true);
      h.setUint32(14, crc, true);
      h.setUint32(18, size, true);
      h.setUint32(22, size, true);
      h.setUint16(26, name.length, true);
      body.push(h, name, f.data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true);
      c.setUint16(4, 20, true);
      c.setUint16(6, 20, true);
      c.setUint16(8, 0x0800, true);
      c.setUint16(12, time, true);
      c.setUint16(14, date, true);
      c.setUint32(16, crc, true);
      c.setUint32(20, size, true);
      c.setUint32(24, size, true);
      c.setUint16(28, name.length, true);
      c.setUint32(42, offset, true);
      central.push(c, name);
      offset += 30 + name.length + size;
    }
    const cdSize = central.reduce((s, p) => s + p.byteLength, 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true);
    e.setUint16(8, files.length, true);
    e.setUint16(10, files.length, true);
    e.setUint32(12, cdSize, true);
    e.setUint32(16, offset, true);
    return new Blob([...body, ...central, e], { type: 'application/zip' });
  }
  function downloadBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }

  // 選好的存檔資料夾記在這個網站的 IndexedDB（GM 儲存空間存不了資料夾）
  function idbKv(mode, fn) {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open('mt-save', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onerror = () => reject(r.error);
      r.onsuccess = () => {
        const db = r.result;
        const tx = db.transaction('kv', mode);
        const q = fn(tx.objectStore('kv'));
        tx.oncomplete = () => { db.close(); resolve(q.result); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
    });
  }
  async function pickDir() {
    const h = await window.showDirectoryPicker({ id: 'mt-save', mode: 'readwrite' });
    await idbKv('readwrite', (s) => s.put(h, 'dir'));
    return h;
  }
  async function saveDir() {
    const h = await idbKv('readonly', (s) => s.get('dir')).catch(() => null);
    if (!h) return pickDir();
    // 瀏覽器重開後要再允許一次寫入
    if (h.queryPermission && (await h.queryPermission({ mode: 'readwrite' })) !== 'granted'
      && (await h.requestPermission({ mode: 'readwrite' })) !== 'granted') throw new Error('沒有寫入資料夾的權限');
    return h;
  }

  const saving = { on: false, stop: false };
  async function onSave() {
    if (saving.on) {
      saving.stop = true;
      toast('停止存圖…', 2000);
      return;
    }
    const pages = allPages(false);
    if (!pages.length) return toast('畫面上找不到漫畫圖片');
    // 先處理資料夾權限：要在按下按鈕後幾秒內問，不然瀏覽器不讓問
    let root = null;
    if (cfg.saveMode === 'folder') {
      try {
        root = await saveDir();
      } catch (e) {
        if (e.name === 'AbortError') return; // 選資料夾時按了取消
        return toast(e.name === 'SecurityError' ? '請再按一次「存」選資料夾' : `不能存到資料夾：${e.message || e}`, 6000);
      }
    }
    const path = await askSavePath();
    if (!path) return;

    saving.on = true;
    saving.stop = false;
    saveBtn.classList.add('mt-on');
    const pad = Math.max(2, String(pages.length).length);
    const chap = chapterNum(path.length > 1 ? path[path.length - 1] : '');
    const files = [];
    let done = 0, failed = 0;
    try {
      let dir = root;
      if (root) for (const p of path) dir = await dir.getDirectoryHandle(p, { create: true });
      let next = 0;
      const worker = async () => {
        while (next < pages.length && !saving.stop) {
          const i = next++;
          try {
            const blob = await pageBlob(pages[i]);
            // 檔名＝話數-頁數（第1話第1頁 → 1-01.jpg），檔案混在一起也分得出來
            const name = `${chap ? chap + '-' : ''}${String(i + 1).padStart(pad, '0')}.${extOf(blob, pages[i])}`;
            if (dir) {
              const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
              await w.write(blob);
              await w.close();
            } else {
              files[i] = { name: [...path, name].join('/'), data: new Uint8Array(await blob.arrayBuffer()) };
            }
          } catch (e) {
            failed++;
            console.warn('[漫畫翻譯] 第', i + 1, '頁存不了：', e);
          }
          done++;
          toast(`存圖 ${done}/${pages.length}${failed ? `（${failed} 頁失敗）` : ''}\n再按一次「存」停止`, 60000);
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      const ok = done - failed;
      if (!dir && ok) downloadBlob(makeZip(files.filter(Boolean)), `${path.join(' - ')}.zip`);
      const where = dir ? `「${[root.name, ...path].join('/')}」` : `「${path.join(' - ')}.zip」`;
      toast(`${saving.stop ? '已停止，' : ''}存了 ${ok} 頁到${where}${failed ? `\n${failed} 頁失敗（可能受網站保護）` : ''}`, 6000);
    } catch (e) {
      toast(`存圖失敗：${e.message || e}${root ? '\n可以在 ⚙︎ 更換存檔資料夾' : ''}`, 8000);
    } finally {
      saving.on = false;
      saveBtn.classList.remove('mt-on');
    }
  }

  // ---------- 排隊翻譯（整話、跟著捲動） ----------
  // follow：跟著捲動模式開著時，畫面上和下面一個畫面內的頁會自動加進來
  const batch = { list: [], total: 0, done: 0, failed: 0, running: 0, follow: false, stopped: false, skip: new Set() };
  function batchActive() { return batch.list.length > 0 || batch.running > 0; }
  function batchProgress() {
    if (batch.follow) return toast(`自動翻譯中：已翻 ${batch.done - batch.failed} 頁\n再按一次「譯」關閉`, 1500);
    toast(`整話翻譯 ${batch.done}/${batch.total}\n再按一次「譯」停止`, 60000);
  }
  function batchAdd(els) {
    const fresh = els.filter((el) => !results.has(el) && !busy.has(el) && !batch.list.includes(el) && !batch.skip.has(el));
    if (!fresh.length) return 0;
    batch.list.push(...fresh);
    batch.total += fresh.length;
    batch.stopped = false;
    batch.stopErr = '';
    batchPump();
    return fresh.length;
  }
  function batchStop(msg) {
    batch.list = [];
    batch.follow = false;
    batch.stopped = true;
    updateBusy();
    if (msg) toast(msg, 9000);
  }
  function batchPump() {
    while (batch.running < BATCH_CONCURRENCY && batch.list.length) {
      const el = batch.list.shift();
      batch.running++;
      (async () => {
        let err = null;
        try {
          if (el.isConnected) {
            await ensureLoaded(el);
            if (!results.has(el) && !busy.has(el)) await translate(el, true);
          }
        } catch (e) {
          err = e;
          batch.failed++;
          batch.skip.add(el); // 跟著捲動時不要一直重試同一頁
        }
        batch.running--;
        batch.done++;
        // 金鑰錯誤、額度用完這類問題，後面的頁也會失敗：先停下來
        if (err && err.status && err.status !== 404) {
          batch.stopErr = `翻譯失敗：${err.message || err}\n已停止，再按「譯」會從沒翻的頁繼續`;
          batchStop(batch.stopErr);
        } else if (err && batch.follow) {
          toast(`有一頁翻譯失敗：${err.message || err}`, 5000);
        } else if (batchActive() || batch.follow) {
          batchProgress();
        } else if (batch.stopped) {
          // 按了停止之後，正在翻的頁翻完了
          if (!err) toast(batch.stopErr || `已停止，這次翻好 ${batch.done - batch.failed} 頁\n再按「譯」會從沒翻的頁繼續`, batch.stopErr ? 9000 : 6000);
        } else {
          toast(`整話翻譯完成：${batch.done - batch.failed}/${batch.total} 頁` + (batch.failed ? `（${batch.failed} 頁失敗，再按「譯」重試）` : '') + detectNote(), 6000);
        }
        updateBusy();
        batchPump();
      })();
    }
    updateBusy();
  }
  // 跟著捲動：畫面上的頁，和往下一個畫面高度內的頁（先翻好等你捲過去）
  // 還沒載入的圖高度是 0，會全部疊在同一個位置：一次只多拿一張，等它載入、撐開版面後再看下一張
  function pagesNearView() {
    const out = [];
    for (const el of allPages(false)) {
      if (batch.skip.has(el)) continue;
      const r = el.getBoundingClientRect();
      if (!(r.top < innerHeight * 2 && r.bottom > innerHeight * 0.1)) continue; // 只露出一點點底邊的上一頁不算
      if (r.height < MIN_SIDE * 0.5) {
        out.push(el);
        break;
      }
      if (r.left < innerWidth && r.right > 0) out.push(el);
    }
    return out;
  }
  setInterval(() => { if (batch.follow) batchAdd(pagesNearView()); }, 800);

  async function onGo() {
    if (!hasKey()) {
      await askKey();
      if (!hasKey()) return;
    }
    // 自動翻譯（跟著捲動）開著，或整話還在排隊：再按一次就停止（正在翻的頁會翻完）
    if (batch.follow) {
      batchStop(`已關閉自動翻譯（翻了 ${batch.done - batch.failed} 頁）`);
      return;
    }
    if (batch.list.length) {
      const left = batch.list.length;
      batchStop(`已停止，還有 ${left} 頁沒翻\n再按「譯」會繼續`);
      return;
    }
    batch.skip.clear(); // 重新按「譯」：之前失敗的頁再試一次
    const vis = cfg.scope === 'all' ? allPages() : cfg.scope === 'follow' ? pagesNearView() : visiblePages();
    if (!vis.length) return toast('畫面上找不到漫畫圖片');

    const todo = vis.filter((el) => !results.has(el) && !busy.has(el));
    if (todo.length) {
      if (cfg.scope === 'screen') { todo.forEach((el) => translate(el)); return; }
      batch.total = batch.done = batch.failed = 0;
      batch.follow = cfg.scope === 'follow';
      batchAdd(todo);
      if (batch.follow) toast('自動翻譯開啟：捲到哪翻到哪\n再按一次「譯」關閉', 3000);
      else batchProgress();
      return;
    }
    if (batch.running) return batchProgress();
    // 畫面上的頁面都翻好了：切換顯示譯文／原文
    const anyShown = vis.some((el) => results.get(el)?.shown);
    vis.forEach((el) => { const st = results.get(el); if (st) st.shown = !anyShown; });
    toast(anyShown ? '顯示原文' : '顯示譯文', 1200);
  }

  goBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (!justDragged) onGo(); });
  boxBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (!justDragged) onBox(); });
  setBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (!justDragged) openMenu(); });
  saveBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (!justDragged) onSave(); });
})().catch((e) => {
  console.error('[漫畫翻譯] 啟動失敗', e);
  mtShowError(`啟動失敗，停在「${mtStage}」：\n${e && e.stack ? e.stack : e}`);
});
