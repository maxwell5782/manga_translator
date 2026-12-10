# 交接：用 comic-text-detector 在瀏覽器裡找字

## 目前進度（2026-12-10，腳本 2.4.0）

已接進腳本：`detectText(canvas)`（模型）→ 失敗就 `analyzePage(canvas)`（規則），入口是 `findText`。

- onnxruntime-web 1.31.1，用 `@require` 載 `ort.webgpu.min.js`；`wasmPaths` 指到同版本的 jsDelivr。
  它還會另外載 `ort-wasm-simd-threaded.asyncify.mjs` 和 `.wasm`（約 29 MB，WebGPU 也要用）。
- 模型用 `GM.xmlHttpRequest` 下載，先試 GitHub，失敗再試 Hugging Face 的鏡像
  `mayocream/comic-text-detector-onnx`（sha256 跟 GitHub 那份相同）。存在該網站的 IndexedDB（`mt-ctd`）。
- 只取 `blk` 輸出；同一個 session 一次只跑一頁（排隊）。載入逾時 120 秒、每頁逾時 60 秒。
- 手機／平板預設「規則」，電腦預設「AI 模型」；⚙︎ 可切換。
- 實測（內建瀏覽器，WebGPU）：下載 95 MB 約 9 秒；建 session 約 1.4 秒；第一頁約 1.2 秒，之後每頁約 0.17 秒
  （連前處理約 0.3 秒）。WASM 單執行緒一頁約 6 秒。zerosumonline 沒有 CSP。
- 28 頁跟 `tools/run_ctd.py` 比對：框數、順序全部一致，座標差 1–3 像素（取整）。
- 還沒做：把框擴張到對話框（譯文空間）、用 `seg` 只蓋原文、fp16 模型。
- 2.7.0 拆開雙泡對話框（`ctdSplitBoxes`）：模型的框沒有分開的候選，調門檻和 NMS 分不開。
  做法：用 `seg` 把框裡的字切成直行，相鄰兩行上下重疊不到一半就分組；再對白色區域（灰度 ≥ 170 或字）做距離圖，
  兩組之間最寬路徑的最窄處 < 兩邊泡泡半徑較小者的 0.5，就是不同泡泡；最後每一行分給跟它連得最寬的泡泡。
  只看「有沒有黑線隔開」不行：雙泡兩邊共用同一塊白色。只看「上下重疊」也不行：同一泡泡裡階梯狀排字會被誤拆。
  驗證：nihonkuni 30 頁拆了 8 個框（雙泡、三泡、疊在一起的泡泡，都是對的），zerosumonline 28 頁一個都沒拆。
- 2.5.0 加了翻譯範圍（跟著捲動／整話／畫面上的頁），見 README。測試網址：<https://nihonkuni.com/manga/futoku-no-guild-raw-270/chapter-113.308310.html>（30 頁 `img.chapter-img`，第 4 頁起 `loading="lazy"`，圖片跨網域、沒有 CORS，要靠 `GM.xmlHttpRequest` 讀）。

這份文件給接手的人（或在使用者電腦上開的新 Claude 對話）看。
目標：電腦瀏覽器（Chrome / Edge + Tampermonkey 或 Violentmonkey）看漫畫時，
腳本直接在瀏覽器裡用 AI 模型找出文字位置，取代 `analyzePage` 的手寫規則。
**不開伺服器**，模型在瀏覽器裡用 onnxruntime-web 跑（優先 WebGPU，不行就 WASM）。

## 背景

- 腳本：`manga-translate.user.js`。流程是「本機找字 → 在圖上畫紅框編號 → Gemini 讀字翻譯並回答每段在幾號框 → 譯文蓋回該框」。
- 目前找字用的是 `analyzePage(canvas)`（純影像規則）。白底黑字還行，但這些常漏：
  灰色漸層、網點、深色對話框裡的字、「…」「?」小對話框、手寫字；偶爾把眼睛、葉子當字；大對話框會被拆成兩塊。
- 拿 comic-text-detector（dmMaze/comic-text-detector，YOLOv5 架構）跑同一話 28 頁比較，結果明顯較好：
  上面列的漏框幾乎都框到、大對話框是一塊、誤框只有貓眼（p15、p19）。
  比較用的頁面：<https://zerosumonline.com/episode/nekomede/chapter/U2FsdGVkX1%2FxqwBtpx2J%2BYheaQ1Wf65mBNOaWMYMnDU%3D>
- 參考實作：`tools/run_ctd.py`（Python + onnxruntime）。瀏覽器版的前後處理要跟它一樣，結果要能對得上。

## 模型

- 檔案：`comictextdetector.pt.onnx`，94,669,756 bytes
- 下載：<https://github.com/zyddnys/manga-image-translator/releases/download/beta-0.2.1/comictextdetector.pt.onnx>
- 授權 GPL-3.0。**不要把模型檔 commit 進 repo**（`.gitignore` 已排除 `*.onnx`），執行時從上面網址下載。
- 輸入 `images`：`[1, 3, 1024, 1024]` float32，RGB，0–1。
- 輸出：
  - `blk` `[1, 64512, 7]`：每列 `cx, cy, w, h, obj, cls0, cls1`（1024 座標）
  - `seg` `[1, 1, 1024, 1024]`：文字像素遮罩（0–1）
  - `det` `[1, 2, 1024, 1024]`：文字行（目前沒用）

## 前後處理（照 `tools/run_ctd.py`）

1. Letterbox：等比縮放到長邊 1024（`r = min(1024/h, 1024/w)`），貼在 1024×1024 **左上角**，右邊和下面補黑。
2. 轉成 CHW float32，除以 255。
3. 分數 `score = obj * max(cls0, cls1)`，留下 `score > 0.4`。
4. `xywh` 中心點轉左上角，做 NMS（IoU 0.35）。JS 要自己寫 NMS，幾十行就好。
5. 座標除以 `r` 換回原圖。
6. 閱讀順序：`(round(y / (h/12)), -(x + w))` 排序，也就是由上到下、由右到左。
7. （選用）`seg` 取 `[:nh, :nw]` 再縮回原圖，`> 0.3` 就是字的像素。之後可用來只蓋住原文。

## 接進腳本

- `translate(el)` 和「框」按鈕（`onBox` 附近）都呼叫 `analyzePage(canvas)`，
  `canvas` 來自 `imageBase64(el)`（長邊最多 1600px，像素已可讀取）。
- 做一個 `detectText(canvas)`，回傳跟 `analyzePage` 一樣的形狀：
  `{ cands, w, h, regionBox, snapText }`
  - `cands[k]`：`{ minX, minY, maxX, maxY, char, region, outer }`，座標是 canvas 像素。
    `char` 可用框的短邊除以行數估，或先用 `min(寬, 高) / 1` 的粗估；`region` 先填 0。
    `outer` 跟現在一樣等於自己的框。
  - `regionBox`、`snapText` 可以直接沿用現有寫法（它們只用 `cands` 和 `w`、`h`）。
  - 進階：把模型的框擴張到所在對話框（可借用 `analyzePage` 的白色區域）讓譯文有地方放。先不做也行。
- `markedBase64`、`placeItems` 不用改。
- ⚙︎ 選單加「找字方式：AI 模型 / 規則」，預設 AI 模型。
- **模型載入失敗、WebGPU 和 WASM 都不能用、或超時，就退回 `analyzePage`**，並在狀態列說明。

## 要先驗證的技術風險

1. **載入 onnxruntime-web**：用 `// @require` 從 jsDelivr 載入 `onnxruntime-web` 的 WebGPU bundle（例如 `ort.webgpu.min.js`），固定版本號。
2. **WASM 檔被網站 CSP 擋**：ort 會另外抓 `.wasm`。可以用 `GM.xmlHttpRequest`（`responseType: 'arraybuffer'`）抓下來，
   再設 `ort.env.wasm.wasmBinary`；`ort.env.wasm.numThreads = 1`，避免需要 SharedArrayBuffer 和 worker。
   如果網站 CSP 連 WebAssembly 編譯都擋（沒有 `wasm-unsafe-eval`），要看 Tampermonkey 的執行環境能不能繞過，實際試。
3. **模型快取**：95 MB 用 `GM.xmlHttpRequest` 下載（`@connect *` 已允許）。
   存在 IndexedDB 的話是**跟著網站**存的，每個漫畫網站各下載一次；可以接受，或研究擴充功能有沒有跨網站的儲存方式。
   不要用 `GM.setValue` 存 95 MB。
4. **速度**：預期 WebGPU 一頁不到 1 秒，WASM CPU 幾秒。模型只建一次 session，之後重複用。
   這個雲端測試環境（4 核 CPU、onnxruntime Python）一頁約 30 秒，不代表使用者電腦的速度。
5. （選用）模型轉成 fp16 可減半到約 48 MB，WebGPU 也比較快；先用原始 fp32 確認能跑。

## 驗證方式

1. 用 `tools/run_ctd.py` 對幾頁輸出參考結果：
   ```
   pip install onnxruntime opencv-python-headless numpy
   python tools/run_ctd.py out page1.png page2.png
   ```
2. 在瀏覽器打開上面的漫畫網址，按「框」，比對紅框數量和位置跟參考結果一致。
   模型在這 28 頁的框數：
   p01 7、p02 6、p03 8、p04 8、p05 13、p06 10、p07 10、p08 8、p09 14、p10 7、p11 8、p12 6、p13 12、p14 8、
   p15 10、p16 6、p17 10、p18 9、p19 8、p20 8、p21 8、p22 1、p23 1、p24 2、p25 7、p26 4、p27 4、p28 4
   （網站原圖 960×1365；腳本會先縮到長邊 1600 以內，數字可能略有不同）
3. 實際按「翻譯」，確認 Gemini 回的編號對得上、譯文放對位置。
4. 記錄第一次載入時間、之後每頁的偵測時間。

## 不在這次範圍

- iPhone Safari：模型太大，先不管。手機上維持 `analyzePage`（偵測不到 WebGPU/WASM 或載入失敗時本來就會退回）。
- 用 `seg` 遮罩只蓋原文、不塗整個對話框：之後再做。

## 使用者的習慣

- 用繁體中文溝通。
- 每次腳本有更新，把最新的 `manga-translate.user.js` 直接傳在對話裡讓使用者下載。
- 工作分支：`claude/ctd-in-browser`（從 `main` 開，合併前要先問使用者）。
