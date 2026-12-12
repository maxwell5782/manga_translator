# 漫畫 AI 翻譯（Gemini）

在 iPhone 的 Safari 上看日文漫畫時，點一下按鈕就把整頁對話翻成繁體中文，直接蓋在對話框上。

- 用 Claude（預設，用 API credits）或 Google Gemini（可以用免費額度）找字、辨識並翻譯
- 譯文直排（上到下、右到左），橫長的框維持橫排
- 文字的位置由 AI 直接回報，不用下載任何模型；也可以改用本機規則先找字
- 會記得前幾頁的譯文，角色名字和用詞前後一致
- 伺服器忙碌時自動重試，必要時換備用模型；備用模型成功時會問你要不要改用它
- 按鈕可以拖曳移動、調整大小
- 「存」把整話的圖存到電腦，依「漫畫名稱／話數」分資料夾，檔名是「話數-頁數」（第 1 話第 1 頁 → `1-01.jpg`）

## 安裝

1. **準備 API 金鑰**：
   - Claude（預設）：到 [platform.claude.com](https://platform.claude.com/keys/api-keys) 建立 API 金鑰（要建在有 credits 的組織）。
   - 或 Gemini：到 [Google AI Studio](https://aistudio.google.com) 用 Google 帳號登入，點「Get API key」→「Create API key」，再到 ⚙︎ 把翻譯用的 AI 換成 Gemini。
2. **安裝 Userscripts App**：App Store 搜尋「Userscripts」（免費）。打開 App 選一個資料夾存放腳本，再到「設定 → App → Safari → 延伸功能 → Userscripts」開啟並允許所有網站。
3. **安裝腳本**：用 Safari 打開 <https://raw.githubusercontent.com/maxwell5782/manga_translator/main/manga-translate.user.js>，點網址列的「大小」(aA) → Userscripts → 安裝。裝好的腳本會在 Userscripts 的資料夾裡，之後可以在 App 裡檢查更新。
4. **開始用**：用 Safari 打開漫畫頁面，點右下角的「譯」。第一次會要你貼上 API 金鑰。

> iPhone 版的 Chrome 不能裝擴充功能，要用 Safari。

### 電腦（Chrome / Edge）

1. 安裝 Tampermonkey 或 Violentmonkey 擴充功能。
2. 打開 <https://raw.githubusercontent.com/maxwell5782/manga_translator/main/manga-translate.user.js>，Tampermonkey 會跳出安裝頁面，按「安裝」。
   - 這樣裝的腳本會自動更新：Tampermonkey 定期檢查 GitHub 上的新版本，也可以在 Tampermonkey 的「已安裝腳本」按「檢查更新」馬上更新。
   - 以前用「新增腳本、貼上內容」裝的：打開上面的網址一次，Tampermonkey 會顯示「更新」，按下去就換成會自動更新的版本，金鑰和設定都會保留。
3. 打開漫畫頁面，點右下角的「譯」。

### 在哪些網站執行

腳本只在名單裡的網站執行，其他網站（YouTube 等）完全不載入。目前的名單：

- `zerosumonline.com`
- `ganganonline.com`

**要加網站**：在 GitHub 上編輯 [`manga-translate.user.js`](manga-translate.user.js) 開頭，照同樣格式多加一行，再把 `@version` 的最後一個數字加 1，存檔（commit）後 Edge 和 iPhone 會隨自動更新拿到新名單：

```
// @match        *://*.新網站.com/*
```

`*.` 開頭代表連子網域（例如 `www.`）也算。不要在 Tampermonkey 或 Userscripts 裡直接改腳本，下次自動更新會被蓋掉；只想在 Edge 上臨時加，可以用 Tampermonkey 這個腳本的「設定 → 使用者比對（User matches）」，這個設定更新後還會保留。

## 使用方式

| 動作 | 效果 |
| --- | --- |
| 點「譯」 | 依 ⚙︎ 裡的「翻譯範圍」開始翻譯；畫面上的頁都翻好了的話，切換譯文／原文 |
| 翻譯中再點「譯」 | 停止（正在翻的頁會翻完）；之後再點會從沒翻的頁繼續 |
| 按住「譯」拖曳 | 移動按鈕位置 |
| 點「存」 | 把整話的圖存到電腦（見下面「存圖」）；存圖時再點一次停止 |
| 點 ⚙︎ | 調整按鈕大小、存圖方式、翻譯範圍、找字方式（交給翻譯 AI／規則）、選翻譯用的 AI（Gemini／Claude）、更換 API 金鑰或模型 |
| 點「框」 | 不呼叫 AI，只在圖上框出腳本偵測到的文字範圍（紅框是找到的文字和編號，藍色虛線是譯文會放的位置）；再點一次清除。翻譯範圍不是「畫面上的頁」時會框整話 |

### 存圖（「存」）

點「存」會把這一話所有的頁（包括還沒捲到的）存到電腦：

```
你選的資料夾/
└── 葬送のフリーレン/
    └── 12/
        ├── 12-01.jpg
        ├── 12-02.jpg
        └── …
```

- 存之前會跳出「漫畫名稱/話數」讓你確認，名稱是從網頁標題猜的，可以直接改。話數資料夾只用數字：`第12話`、`Chapter 12` 都存成 `12`。改過的漫畫名稱會記住，下一話自動套用。
- 檔名的話數取自第幾話的數字：`第12話`、`第十二話`、`Chapter 12` 都是 `12`；`Chapter 3.5` 是 `3.5`。找不到數字就用整個話名。
- 存的是網站上的原圖，不縮小、不重新壓縮。存圖時再按一次「存」會停止。
- **電腦的 Chrome、Edge**：第一次按會請你選一個存檔資料夾（例如 `D:\漫畫`），之後直接存進去；瀏覽器重開後會再問一次能不能寫入。每個漫畫網站要各選一次。在 ⚙︎ 可以更換資料夾，或改成打包 zip。
- **其他瀏覽器、iPhone**：打包成一個 zip 下載（例如 `葬送のフリーレン - 12.zip`），解壓縮後就是上面的資料夾。
- 用 canvas 畫或切塊打亂的圖（部分正版平台的防複製保護）存不了，會顯示幾頁失敗。

### 用 Claude 翻譯（⚙︎）

有 Claude API credits 的話，可以在 ⚙︎ 的「翻譯用的 AI」選 **Claude**，第一次翻譯會要你貼上 Claude API 金鑰（到 [platform.claude.com](https://platform.claude.com/keys/api-keys) 建立，要建在有 credits 的組織裡）。金鑰跟 Gemini 的一樣，只存在瀏覽器的腳本儲存空間。

- 預設模型 `claude-opus-5-5`，一頁大約 US$0.04（100 美元約可翻 2,400 頁）。在 ⚙︎「更換模型」可以改成便宜的 `claude-sonnet-5-5`（約 $0.02／頁）或 `claude-haiku-5-5`（約 $0.001／頁，品質較差）。
- 每翻完一頁，提示會顯示這頁和這個分頁累計大約花了多少（用回傳的 token 數估算，實際以 Claude Console 的帳單為準）。
- Claude 遇到它判斷不能處理的內容會拒絕翻譯；有開啟伺服器端的備援（server-side fallback），被拒絕時會自動換別的 Claude 模型重試一次，還是不行就顯示「Claude 拒絕翻譯這一頁」。
- 「整話」翻譯範圍一次會翻很多頁，用 Claude 時要注意花費。

### 翻譯範圍（⚙︎）

一整話放在同一頁、用捲軸往下看的網站，可以選：

- **跟著捲動**（預設）：點一次「譯」開啟自動翻譯，按鈕變成綠色「自」。畫面上的頁和往下一個畫面內的頁會自動翻譯，捲到哪翻到哪；再點一次關閉。只翻真的有看的頁，最省 Gemini 額度。
- **整話**：一次把這一話所有的頁排隊翻譯（同時 2 頁），從畫面上這頁開始往後翻。一話幾十頁就要呼叫 Gemini 幾十次，注意每日額度。
- **畫面上的頁**：只翻畫面上看得到的 1～2 頁（舊的做法）。

### 找字方式（⚙︎）

- **交給翻譯 AI**（預設）：送原圖給 Claude／Gemini，文字的位置、原文和譯文一次回報。不用下載模型，電腦和手機都一樣。AI 報的座標偶爾會偏，譯文可能蓋歪或露出一點原文；譯文蓋在文字範圍上，不會撐滿整個對話框。這個模式下按「框」沒有東西可看。
- **規則**：先在本機用圖形規則找字，畫上編號紅框再送給 AI，AI 只回答「幾號框是什麼字」；文字在對話框裡時譯文會鋪滿對話框內側。灰底、網點、手寫字常常找不到。

以前電腦上的「AI 模型」（在瀏覽器裡跑 comic-text-detector）已經拿掉：它要額外載入 onnxruntime 函式庫，懷疑是它讓 iPhone 的 Userscripts 整個腳本跑不起來。本地資料夾翻譯（見下面）仍然用這個模型。

還沒捲到、還沒載入的圖（`loading="lazy"`、`data-src`）會先讓它載入再翻。同一話的頁是用「跟畫面上的圖同一種 class，或在同一個容器裡」來判斷的。

## 本地翻譯電腦裡的圖片（整個資料夾）

用「存」存下來的漫畫，或電腦裡任何一個放漫畫圖片的資料夾，可以整個翻譯、嵌字，存成新的圖檔。翻譯有兩種：

- **Claude**（預設）：整頁圖連同編號紅框送給 Claude，認字和翻譯一起做。它看得到圖，知道是誰在說話，品質最好；用 Claude API credits，預設模型一頁約 US$0.04。
- **Sakura**（`--engine sakura`）：全部在自己電腦上跑（manga-ocr 認字 + Sakura 模型翻譯），不用網路、不用錢、沒有額度限制。

找字和嵌字兩種都一樣在本地做。

| 步驟 | 用什麼 | 檔案 |
| --- | --- | --- |
| 找字 | comic-text-detector | `tools/model/comictextdetector.pt.onnx`（95 MB） |
| 認字（只有 Sakura 需要） | [manga-ocr](https://github.com/kha-white/manga-ocr)（CPU） | `tools/model/manga-ocr-base/`（424 MB） |
| 翻譯（Claude） | Claude API（`anthropic` Python 套件），預設 `claude-opus-5-5` | 金鑰存在 `tools/claude_key.json`（不進 git） |
| 翻譯（Sakura） | [Sakura-GalTransl-7B v3.7](https://huggingface.co/SakuraLLM/Sakura-GalTransl-7B-v3.7) IQ4_XS，用 llama.cpp（Vulkan）在顯示卡上跑；再用 OpenCC 轉成台灣繁體。8 GB 顯示卡放不下 Q6_K，會被擠到一般記憶體而變慢、偶爾卡住；沒有 IQ4_XS 才用 Q6_K | `tools/model/Sakura-Galtransl-7B-v3.7-IQ4_XS.gguf`（4.3 GB）、`tools/llama.cpp/` |
| 嵌字 | Pillow，微軟正黑體 | — |

Python 套件裝在 `tools/.venv`（約 1.3 GB）。模型、llama.cpp、`.venv` 都不進 git，刪掉這幾個資料夾就全部移除。

### 使用

1. 雙擊 [`tools/translate_folder.bat`](tools/translate_folder.bat)，選一話的資料夾（例如 `D:\漫畫\葬送のフリーレン\12`），或選整部漫畫的資料夾（例如 `D:\漫畫\葬送のフリーレン`）：底下每一話依序跑完，模型只載入一次，已經翻好的話會跳過，適合一次補翻新下載的話。第一次會跳出視窗要你貼上 Claude API 金鑰，存在 `tools/claude_key.json`；要換金鑰就刪掉這個檔案。
2. 用瀏覽器打開書庫根目錄的 `看漫畫.html`（磁碟下第一層資料夾，例如漫畫放在 `E:\manga\某漫畫\第1話` 就是 `E:\manga\看漫畫.html`）。整個書庫只有這一個網頁，每次翻譯完會自動更新。
   - 首頁是書庫：依漫畫分組列出每一話（封面、頁數、翻譯日期），可以搜尋、照名稱或最近翻譯排序。
   - 點某一話就在同一頁讀，上方和最後有上一話／下一話／回書庫。顯示的是原圖，譯文是一塊一塊疊在對話框上的圖層。
   - 點某個對話框：只有那一句切換日文原文／譯文。右下角「譯」按鈕或按 `T`：整話一起開關。
   - 滑鼠停在對話框上會顯示日文和譯文。
   - 翻頁：點畫面上半到上一頁、下半到下一頁（也可以用鍵盤的 ←／→、PageUp／PageDown、空白鍵）。一頁比畫面高時，會先捲到這頁沒看到的部分。右下角「整頁」把每頁縮到剛好一個畫面高，一次翻一整頁，網頁會記住這個設定。
   - Claude 和本地模型的譯文分開存（`翻譯/claude/`、`翻譯/sakura/`），互不覆蓋。同一話兩種都翻過，閱讀時上方可以切換「Claude／本地」，網頁會記住你選哪個；書庫的每一話下面會標出有哪幾種。
   - 圖層和網頁用的資料都在那兩個資料夾裡，原圖不會被改。搬了資料夾就重跑一次 `--step typeset`，或執行 `tools\.venv\Scripts\python.exe tools\mtlocal\viewer.py E:\manga` 重建書庫。
   - 要嵌好字的整張圖（例如放到手機看）：加 `--full`，會在 `翻譯` 裡另外存一份，檔名跟原圖一樣。

視窗裡會列出每頁的日文 → 譯文和大約花費，最後顯示這次總共大約花多少（用回傳的 token 數估算）。

其他選項（加在 bat 或 `translate_folder.py` 後面）：

- `--engine sakura`：改用本地 Sakura 翻譯，不花錢。雙擊 [`tools/translate_folder_local.bat`](tools/translate_folder_local.bat) 就是這個。
- `--batch`：用 Claude 的批次 API，**半價**；送出後通常幾分鐘到一小時內全部翻好，視窗會一直等到完成。各頁同時翻，所以沒有前幾頁的上下文，名字靠術語表統一。
- 換 Claude 模型：在 `tools/claude_key.json` 加一行 `"model": "claude-sonnet-5-5"`（或 `claude-haiku-5-5`）。

一頁大約：找字 0.4 秒；Claude 翻譯十幾秒到幾十秒；Sakura 認字 0.4 秒 + 翻譯 5～7 秒（RX 6650 XT，模型第一次載入要幾秒到幾十秒）。

### 四個步驟可以分開跑

找字的結果存在 `翻譯/_work/`（`detect.json` 每頁的框、文字像素遮罩），兩種翻譯共用；譯文存在 `翻譯/claude/pages.json` 或 `翻譯/sakura/pages.json`（每個框的位置、日文 `ja`、譯文 `zh`）。下一步讀上一步的結果：

```
tools\.venv\Scripts\python.exe tools\translate_folder.py "資料夾" --step detect      找字
tools\.venv\Scripts\python.exe tools\translate_folder.py "資料夾" --step ocr         認字（只有 --engine sakura 需要）
tools\.venv\Scripts\python.exe tools\translate_folder.py "資料夾" --step translate   翻譯
tools\.venv\Scripts\python.exe tools\translate_folder.py "資料夾" --step typeset     嵌字
```

- 已經做過的頁會跳過，中途關掉再執行會接著做；要重做加 `--redo`（例如 `--step translate --redo` 全部重翻）。
- 譯文不滿意：直接改那種翻譯的 `pages.json` 裡的 `zh`，再用同一種翻譯跑 `--step typeset`（本地版要加 `--engine sakura`），不用重翻。
- 認錯字（Sakura）：改 `ja`、刪掉那一段的 `zh`，再跑 `--engine sakura --step translate,typeset`。
- Claude 翻譯的頁會在 `pages.json` 記下 `"translated": "claude"` 和那頁的花費 `cost_usd`；Claude 另外找到、沒有框住的字會加一個 `"extra": true` 的框。

### 術語表（角色名字一致）

在這一話或漫畫名稱的資料夾放 `術語表.txt`，一行一個「日文->中文」，可以加 `#備註`：

```
フリーレン->芙莉蓮
ハイター->海塔 #勇者小隊的僧侶
```

翻譯時也會帶前面翻過的句子當上下文；接著上次翻時，會用前幾頁已經翻好的譯文。

**自動累積**：用 Claude 翻譯時，Claude 會回報每頁出現的人名、地名、組織和專有名詞的譯法，新的詞會自動加到漫畫名稱資料夾的 `術語表.txt` 最後面（「以下是 Claude 翻譯時自動加的」那一行下面）。之後每一頁、每一話都照它翻，名字就不會一話一個樣。本地版（Sakura）也會讀這個檔案。

- 譯法不喜歡：直接改那一行的中文，之後都照改過的翻；不要的詞整行刪掉。
- 已經翻好的話不會自動套用新的譯法，要重翻那幾頁才會改。
- 以前就翻好、還沒有術語表的漫畫，可以先整理一份（只送已經翻好的文字，一部幾十話大約 $0.3）：

```powershell
tools\.venv\Scripts\python.exe tools\translate_folder.py "E:\manga\某漫畫" --glossary
```

### 限制

- Sakura 看不到圖，不知道哪句是誰說的；認字認錯，翻譯就會跟著錯。手寫字、很大的狀聲詞多半認不好。（Claude 沒有這個問題。）
- 找不到對話框（例如字寫在圖上）時，譯文只放在原文的範圍裡，字會比較小。
- 連在一起的雙泡對話框還不會拆開。
- Sakura 模型的授權是 CC-BY-NC-SA 4.0，只能非商業使用。

## 運作方式

1. 把畫面上的漫畫圖片縮到最長邊 1600px。
2. 「交給翻譯 AI」（預設）：原圖連同提示詞送給 Claude／Gemini，AI 回傳每段文字的座標、日文原文和譯文。
3. 「規則」：先在本機找出一顆顆四周是底色（白底黑字或黑底白字）、大小像字的墨色小塊，把排在一起的組成一塊文字範圍；同一個對話框（被黑線圍住的白色區域）裡的幾行字合成一塊。在要送出的圖上用紅框和編號標出這些範圍，AI 只要回答「這句在幾號框」；沒被框到的文字另外回傳座標。
4. 啟動時如果出錯，或 10 秒還沒畫出按鈕，畫面底部會出現紅框說明原因。
5. 譯文裡如果還有日文假名，單獨再送一次補翻。
6. 依框號放譯文：文字在對話框裡就鋪滿對話框內側，不在對話框裡就蓋住文字範圍；同一個框的多段譯文會合併。
7. 每一幀跟著圖片的位置移動，捲動、翻頁、縮放都能對齊。

API 金鑰存在 Userscripts 的儲存空間裡，漫畫網站讀不到，也不會寫進這個檔案。

## 已知限制

- AI 偶爾會回答錯的框號，譯文就會放到別的框。
- 用規則找字時：寫在網點、灰色背景上的字，手寫字和很大的狀聲詞，常常找不到，會改用 AI 估的座標；圖上的眼睛、小花紋偶爾會被當成字；兩個靠得很近的對話框偶爾會被框成一塊。
- 交給翻譯 AI 找字時：座標偶爾會偏；譯文只蓋住文字範圍，不會鋪滿整個對話框。
- 免費額度有每日上限；Google 可能會用免費方案收到的內容改進產品。
