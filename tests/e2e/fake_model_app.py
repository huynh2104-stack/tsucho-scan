# -*- coding: utf-8 -*-
"""Máy chủ THẬT của app nhưng mô hình đọc sổ là GIẢ — chỉ dùng cho tests/e2e/scan_flow.py ($0).

    uvicorn tests.e2e.fake_model_app:app --port 8792

Thay đúng một hàm (`extract._call_gemini`), mọi thứ khác — hàng đợi, luồng sự kiện, lưu kết quả, hạn mức — chạy thật.
Để ở đây chứ không làm công tắc trong mã sản phẩm: máy chủ thật không có đường nào bật được mô hình giả.

Trang nào đọc ra sao do MÀU góc trên trái của ảnh quyết định (xem `page_image`), nên kịch bản tự chọn được trang
nào chậm, trang nào hỏng.
"""
import io
import json
import os
import threading
import time
from pathlib import Path

from PIL import Image

os.environ.setdefault("GEMINI_API_KEY", "gia")
os.environ["EXTRACT_MODEL"] = "gemini-3.1-flash-lite"

import extract  # noqa: E402
from api import jobs  # noqa: E402
from api.main import app  # noqa: E402,F401

DELAY_S = float(os.environ.get("FAKE_DELAY", "1.2"))
# Trang "hỏng lần đầu": lần quét sau thì đọc được, để thử nút «Quét lại»
_seen: set[int] = set()
_lock = threading.Lock()

OK, BAD_ONCE = 0, 200


def page_image(no: int, kind: int = OK) -> bytes:
    """Ảnh trang số `no` (1..99); `kind` = BAD_ONCE thì lần đọc đầu trả JSON hỏng cả hai lượt thử."""
    im = Image.new("RGB", (600, 800), "white")
    im.paste((no, kind, 0), (0, 0, 40, 40))
    buf = io.BytesIO()
    im.save(buf, "PNG")
    return buf.getvalue()


def _fake(model, prompt, files, on_progress=None):
    r, g, _ = Image.open(io.BytesIO(files[0][1])).convert("RGB").getpixel((10, 10))
    time.sleep(DELAY_S)
    usage = {"input_tokens": 100, "output_tokens": 50}
    if g > 100:
        with _lock:
            _seen_n = sum(1 for x in _seen if x // 1000 == r)
            _seen.add(r * 1000 + _seen_n)
        if _seen_n < 2:                       # lần quét đầu gọi 2 lượt (đọc + thử lại), cả hai đều hỏng
            return "{hong", usage
    rows = [{"n": f"{i + 1:02d}", "d": f"07-05-{i + 1:02d}", "m": f"テスト{r}", "o": None, "i": 1000,
             "b": r * 100000 + (i + 1) * 1000} for i in range(5)]
    return json.dumps({"accounts": [{"bank": "福岡銀行", "rows": rows}]}, ensure_ascii=False), usage


extract._call_gemini = _fake


# Có file này thì mỗi luồng sự kiện tự đứt sau 0,7 giây — giống đường hầm chập chờn
FLAKY = Path(os.environ["TSUCHO_E2E_CACHE"]).parent / "chap-chon"
_real_stream = jobs.stream


def _flaky_stream(job, replay=True):
    end = time.monotonic() + 0.7
    for ev in _real_stream(job, replay):
        yield ev
        if FLAKY.exists() and time.monotonic() > end:
            return


jobs.stream = _flaky_stream


# Mạng thật có độ trễ: giữ một nhịp giữa tín hiệu «xong» và lúc kết quả tới trình duyệt, để chỗ nào hiện sai trong
# khoảng đó thì kịch bản luôn bắt được (chạy trên máy mình khoảng này chỉ vài mili giây, lúc thấy lúc không)
_real_json = jobs.to_json


def _slow_json(job):
    if job.status == "done":
        time.sleep(0.5)
    return _real_json(job)


jobs.to_json = _slow_json
# Câu trả lời giả không được lọt vào .cache thật của máy dev
extract.CACHE_DIR = Path(os.environ["TSUCHO_E2E_CACHE"])
