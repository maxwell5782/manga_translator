"""第 3 步 翻譯：Sakura-GalTransl（llama.cpp 的 llama-server，用顯示卡跑）翻成簡體中文，再用 OpenCC 轉成台灣繁體。"""
import subprocess
import time

import requests

from . import MODEL_DIR, TOOLS

# 有 IQ4_XS（4 GB）就用它：整個放得進 8 GB 顯示卡，不會被擠到一般記憶體而卡住；沒有才用 Q6_K（5.8 GB）
MODELS = [MODEL_DIR / 'Sakura-Galtransl-7B-v3.7-IQ4_XS.gguf', MODEL_DIR / 'Sakura-Galtransl-7B-v3.7.gguf']
MODEL = next((m for m in MODELS if m.exists()), MODELS[-1])
SERVER = TOOLS / 'llama.cpp' / 'llama-server.exe'
PORT = 8089
URL = f'http://127.0.0.1:{PORT}'

# 模型頁面上的 prompt 模板（Sakura-GalTransl v3）
SYSTEM = ('你是一个视觉小说翻译模型，可以通顺地使用给定的术语表以指定的风格将日文翻译成简体中文，并联系上下文正确使用人称代词，'
          '注意不要混淆使役态和被动态的主语和宾语，不要擅自添加原文中没有的特殊符号，也不要擅自增加或减少换行。')
HISTORY_LINES = 10   # 帶前面翻過的幾句當上下文
BATCH = 10           # 一次翻幾句（模型頁面建議 7–10 句）
TIMEOUT = 120        # 一次請求最多等幾秒；正常一批只要幾秒，等這麼久多半是 llama-server 卡住了
MAX_LEN = 150        # 一句超過這麼長多半是認字認出的亂碼（例如廣告頁的小字），不翻


class Server:
    """啟動 llama-server，翻完關掉。已經有一個在跑（例如自己開的）就直接用。"""

    def __init__(self, device='Vulkan0', log=print):
        self.proc = None
        if self.alive():
            log(f'    使用已經在跑的 llama-server（{URL}）')
            return
        if not MODEL.exists():
            raise FileNotFoundError(f'找不到翻譯模型：{MODEL}')
        if not SERVER.exists():
            raise FileNotFoundError(f'找不到 llama-server：{SERVER}')
        log(f'    啟動翻譯模型 {MODEL.name}（第一次載入要幾十秒）…')
        self.proc = subprocess.Popen(
            [str(SERVER), '-m', str(MODEL), '--device', device, '-ngl', '999', '-c', '4096',
             '--host', '127.0.0.1', '--port', str(PORT), '-np', '1'],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        for _ in range(600):
            if self.proc.poll() is not None:
                err = self.proc.stderr.read().decode('utf-8', 'replace')[-1500:]
                raise RuntimeError('llama-server 啟動失敗：\n' + err)
            if self.alive():
                return
            time.sleep(0.5)
        self.close()
        raise RuntimeError('llama-server 等了 5 分鐘還沒好')

    @staticmethod
    def alive():
        try:
            return requests.get(URL + '/health', timeout=2).status_code == 200
        except requests.RequestException:
            return False

    def close(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.proc = None


def load_glossary(*folders):
    """術語表.txt：一行一個「日文->中文 #備註」，放在這一話或漫畫名稱的資料夾。"""
    lines = []
    for d in folders:
        f = d / '術語表.txt'
        if f.exists():
            for ln in f.read_text(encoding='utf-8-sig').splitlines():
                ln = ln.strip()
                if '->' in ln and not ln.startswith('#'):
                    lines.append(ln)
    return lines


class Translator:
    def __init__(self, glossary=()):
        from opencc import OpenCC
        self.s2t = OpenCC('s2twp')   # 簡體 → 台灣繁體和用語
        self.t2s = OpenCC('t2s')     # 術語表裡的中文先轉簡體給模型
        self.glossary = '\n'.join(self.t2s.convert(g) for g in glossary)
        self.history = []            # 前面翻過的句子（簡體），當上下文

    def _ask(self, lines):
        user = ''
        if self.history:
            user += '历史翻译：' + '\n'.join(self.history[-HISTORY_LINES:]) + '\n'
        user += '参考以下术语表（可为空，格式为src->dst #备注）：\n' + self.glossary + '\n'
        user += '根据以上术语表的对应关系和备注，结合历史剧情和上下文，将下面的文本从日文翻译成简体中文：\n' + '\n'.join(lines)
        r = requests.post(URL + '/v1/chat/completions', json={
            'messages': [{'role': 'system', 'content': SYSTEM}, {'role': 'user', 'content': user}],
            'temperature': 0.3, 'top_p': 0.8, 'frequency_penalty': 0.1,
            'max_tokens': 80 + 60 * sum(len(s) for s in lines) // 10 + 40 * len(lines),
        }, timeout=TIMEOUT)
        r.raise_for_status()
        return r.json()['choices'][0]['message']['content'].strip()

    def translate(self, lines):
        """lines：一頁的日文句子。回傳同樣數量的繁體中文。"""
        out = []
        for i in range(0, len(lines), BATCH):
            part = [ln.replace('\n', ' ') for ln in lines[i:i + BATCH]]
            got = [s.strip() for s in self._ask(part).split('\n') if s.strip()]
            if len(got) != len(part):
                # 行數對不上（模型合併或拆開了句子）：一句一句重翻
                got = [self._ask([s]).replace('\n', ' ') for s in part]
            self.history += got
            out += [self.s2t.convert(s) for s in got]
        return out
