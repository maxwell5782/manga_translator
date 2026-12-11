"""第 1 步 找字：comic-text-detector 找出文字框和文字像素（遮罩）。前後處理跟 tools/run_ctd.py、瀏覽器版一樣。"""
import cv2
import numpy as np

from . import MODEL_DIR

MODEL = MODEL_DIR / 'comictextdetector.pt.onnx'
S = 1024
SCORE = 0.4   # 信心門檻（跟網頁版的預設一樣）
NMS = 0.35    # 重疊超過這個比例只留一個
MASK = 0.3    # 文字像素的門檻


class Detector:
    def __init__(self):
        import onnxruntime as ort
        if not MODEL.exists():
            raise FileNotFoundError(f'找不到找字模型：{MODEL}')
        self.sess = ort.InferenceSession(str(MODEL), providers=['CPUExecutionProvider'])

    def run(self, img):
        """img：BGR 圖。回傳 (boxes, mask)：boxes 是 [x, y, w, h]（原圖像素，照閱讀順序），mask 是 uint8 的文字像素（0/255）。"""
        h, w = img.shape[:2]
        r = min(S / h, S / w)
        nw, nh = int(round(w * r)), int(round(h * r))
        im = cv2.resize(cv2.cvtColor(img, cv2.COLOR_BGR2RGB), (nw, nh), interpolation=cv2.INTER_LINEAR)
        im = cv2.copyMakeBorder(im, 0, S - nh, 0, S - nw, cv2.BORDER_CONSTANT, value=(0, 0, 0))
        x = im.transpose(2, 0, 1)[None].astype(np.float32) / 255
        blk, seg, _ = self.sess.run(None, {'images': x})
        p = blk[0]
        score = (p[:, 4:5] * p[:, 5:]).max(1)
        keep = score > SCORE
        p, score = p[keep], score[keep]
        cand = [[float(a - c / 2), float(b - d / 2), float(c), float(d)] for a, b, c, d in p[:, :4]]
        idx = np.array(cv2.dnn.NMSBoxes(cand, score.tolist(), SCORE, NMS)).reshape(-1)
        boxes = []
        for i in idx:
            bx, by, bw, bh = (v / r for v in cand[i])
            x0, y0 = max(0.0, bx), max(0.0, by)
            x1, y1 = min(float(w), bx + bw), min(float(h), by + bh)
            if x1 - x0 >= 4 and y1 - y0 >= 4:
                boxes.append([round(x0, 1), round(y0, 1), round(x1 - x0, 1), round(y1 - y0, 1)])
        # 閱讀順序：由上而下分列，同一列由右到左
        boxes.sort(key=lambda b: (round(b[1] / (h / 12)), -(b[0] + b[2])))
        m = cv2.resize(seg[0, 0][:nh, :nw], (w, h)) > MASK
        return boxes, m.astype(np.uint8) * 255
