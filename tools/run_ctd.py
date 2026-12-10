"""comic-text-detector 測試工具：對漫畫頁跑模型，輸出畫上紅框（文字塊）和綠色（文字像素）的縮圖。

用法：
  pip install onnxruntime opencv-python-headless numpy
  # 模型放在 tools/model/comictextdetector.pt.onnx（見 docs/text-detector.md）
  python tools/run_ctd.py <輸出資料夾> page1.png page2.png ...

前後處理就是瀏覽器版要照做的參考實作。
輸出資料夾裡另有 boxes.json：每頁的框（原圖像素 x, y, w, h），可以跟瀏覽器版的結果比對。
"""
import sys, time, glob, os, json
import numpy as np, cv2, onnxruntime as ort
MODEL = os.environ.get('CTD_MODEL') or os.path.join(os.path.dirname(os.path.abspath(__file__)), 'model', 'comictextdetector.pt.onnx')
sess = ort.InferenceSession(MODEL, providers=['CPUExecutionProvider'])
out = sys.argv[1]; os.makedirs(out, exist_ok=True)
S = 1024
results = {}
for f in sys.argv[2:]:
    img = cv2.imread(f)
    h, w = img.shape[:2]
    r = min(S / h, S / w)
    nw, nh = int(round(w * r)), int(round(h * r))
    im = cv2.resize(cv2.cvtColor(img, cv2.COLOR_BGR2RGB), (nw, nh), interpolation=cv2.INTER_LINEAR)
    im = cv2.copyMakeBorder(im, 0, S - nh, 0, S - nw, cv2.BORDER_CONSTANT, value=(0, 0, 0))
    x = (im.transpose(2, 0, 1)[None].astype(np.float32) / 255)
    t = time.time()
    blk, seg, det = sess.run(None, {'images': x})
    dt = time.time() - t
    p = blk[0]
    conf = p[:, 4:5] * p[:, 5:]
    score = conf.max(1)
    keep = score > 0.4
    p, score = p[keep], score[keep]
    boxes = [[float(a - c / 2), float(b - d / 2), float(c), float(d)] for a, b, c, d in p[:, :4]]
    idx = cv2.dnn.NMSBoxes(boxes, score.tolist(), 0.4, 0.35)
    idx = np.array(idx).reshape(-1)
    bx = [[v / r for v in boxes[i]] for i in idx]
    # reading order: top-to-bottom rows, right-to-left
    bx.sort(key=lambda b: (round(b[1] / (h / 12)), -(b[0] + b[2])))
    # text-pixel mask
    m = seg[0, 0][:nh, :nw]
    m = cv2.resize(m, (w, h)) > 0.3
    vis = img.copy()
    over = vis.copy(); over[m] = (0, 200, 0)
    vis = cv2.addWeighted(over, 0.35, vis, 0.65, 0)
    for k, (bx0, by0, bw, bh) in enumerate(bx):
        cv2.rectangle(vis, (int(bx0), int(by0)), (int(bx0 + bw), int(by0 + bh)), (0, 0, 230), 3)
        cv2.rectangle(vis, (int(bx0) - 2, int(by0) - 22), (int(bx0) + 30, int(by0)), (0, 0, 220), -1)
        cv2.putText(vis, str(k + 1), (int(bx0) + 2, int(by0) - 5), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 2)
    vis = cv2.resize(vis, (480, int(h * 480 / w)), interpolation=cv2.INTER_AREA)
    cv2.imwrite(os.path.join(out, os.path.basename(f)), vis)
    results[os.path.basename(f)] = {'size': [w, h], 'boxes': [[round(v, 1) for v in b] for b in bx]}
    print(os.path.basename(f), len(bx), f'{dt:.2f}s')
# 框的座標（原圖像素，x, y, w, h，已照閱讀順序排好），給瀏覽器版比對用
with open(os.path.join(out, 'boxes.json'), 'w', encoding='utf-8') as fp:
    json.dump(results, fp)
