# -*- coding: utf-8 -*-
"""Chụp lại các cảnh app thật cho video (canh/*.webp) và ảnh app của trang giới thiệu.

Không tốn tiền AI: dùng hai sổ mẫu công khai đã có kết quả đọc sẵn. Không đụng dữ
liệu thật: chép ứng dụng ra thư mục tạm, chạy máy chủ riêng với dữ liệu tạm.

CHE TÊN NGƯỜI: trước khi mở app, các dòng có tên người trong sổ ゆうちょ được tô kín
trên ảnh và thay bằng ●●●●● trong kết quả đọc sẵn, nên ảnh, bảng và kính lúp đều che
giống nhau. Đổi ảnh sổ mẫu thì phải đo lại bảng HANG.

Cần có: ứng dụng đã dựng (web/out) và môi trường .venv của nó.
    python tsucho-scan-homepage/tools/video/chup-canh.py --app D:/Project/tsucho-scan
    python tsucho-scan-homepage/tools/video/chup-canh.py --app … --ra thu-muc-khac   # xem thử, chưa thay
Đổi bố cục app thì soát lại các toạ độ trong video-gioi-thieu.html (cảnh s2, s3, s5, s7).
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from PIL import Image, ImageDraw
from playwright.sync_api import sync_playwright

DAY = Path(__file__).resolve().parent
SHOTS = DAY.parent.parent / "public" / "shots"
# Dòng có tên người trong samples/yucho.jpg: (x trái, y trái, x phải, y phải, cao), đo trên bản xem rộng 1816 px
HANG = {3: (916, 277, 1302, 275, 48), 5: (916, 388, 1304, 384, 48), 7: (914, 504, 1306, 501, 48),
        8: (914, 563, 1306, 560, 48), 16: (908, 1268, 1198, 1270, 58), 19: (906, 1459, 1174, 1462, 58),
        22: (908, 1669, 1322, 1671, 50)}


def che_ten(mau: Path) -> None:
    im = Image.open(mau / "yucho.jpg").convert("RGB")
    k, ve = im.width / 1816, ImageDraw.Draw(im)
    for x0, y0, x1, y1, h in HANG.values():
        nen = im.crop((int(x0 * k) + 20, int((y0 - h / 2) * k) - 6, int(x1 * k) - 20, int((y0 - h / 2) * k) - 2))
        c = tuple(int(v * 0.86) for v in nen.resize((1, 1), Image.BOX).getpixel((0, 0)))
        ve.polygon([(x0 * k, (y0 - h / 2) * k), (x1 * k, (y1 - h / 2) * k),
                    (x1 * k, (y1 + h / 2) * k), (x0 * k, (y0 + h / 2) * k)], fill=c)
    im.save(mau / "yucho.jpg", "JPEG", quality=93, subsampling=0)
    p = mau / "yucho.json"
    j = json.loads(p.read_text(encoding="utf-8"))
    for t in j["result"]["accounts"][0]["transactions"]:
        if t["row_no"] in HANG:
            t["description"] = "●●●●●"
    j["sha256"] = hashlib.sha256((mau / "yucho.jpg").read_bytes()).hexdigest()   # app nhận ra sổ mẫu theo mã này
    p.write_text(json.dumps(j, ensure_ascii=False), encoding="utf-8")


@contextlib.contextmanager
def mo_app(goc: Path, py: Path, cong: int, w: int, h: int, sf: float):
    url = f"http://localhost:{cong}"
    bo = ("TURNSTILE", "GOOGLE_", "LINE_CHANNEL", "RESEND", "TSUCHO_MAIL", "GEMINI", "ANTHROPIC")
    env = {k: "" if any(x in k.upper() for x in bo) else v for k, v in os.environ.items()}
    du_lieu = tempfile.mkdtemp(prefix="canh-")
    env.update(GEMINI_API_KEY="khong-dung-that", TSUCHO_DATA_DIR=du_lieu, PYTHONIOENCODING="utf-8")
    mk = "Mau7-" + os.urandom(8).hex()
    tao = ("import sys\nfrom api import auth\nauth.init_db() if hasattr(auth,'init_db') else None\n"
           "auth.create_user('demo@example.com',sys.argv[1],verified=True,display_name='demo')")
    subprocess.run([str(py), "-W", "ignore", "-c", tao, mk], cwd=goc, env=env, check=True)
    may = subprocess.Popen([str(py), "-W", "ignore", "-m", "uvicorn", "api.main:app", "--port", str(cong)],
                           cwd=goc, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            try:
                urllib.request.urlopen(url + "/api/auth/methods")
                break
            except OSError:
                time.sleep(0.3)
        with sync_playwright() as p:
            br = p.chromium.launch()
            cx = br.new_context(viewport={"width": w, "height": h}, device_scale_factor=sf, locale="ja-JP")
            cx.add_init_script("localStorage.setItem('tsucho.lang','ja');localStorage.setItem('tsucho.theme','light')")
            pg = cx.new_page()
            pg.goto(url + "/login/")
            r = pg.request.post(url + "/api/auth/login", data={"email": "demo@example.com", "password": mk},
                                headers={"Origin": url})
            assert r.ok, r.status
            pg.goto(url + "/")
            pg.wait_for_timeout(2000)
            pg.keyboard.press("Escape")
            pg.wait_for_timeout(400)
            yield pg
            br.close()
    finally:
        may.terminate()
        may.wait(10)
        shutil.rmtree(du_lieu, ignore_errors=True)


def nhap(pg, *tep: Path) -> None:
    with pg.expect_file_chooser() as fc:
        pg.get_by_role("button", name="取込", exact=True).click()
    fc.value.set_files([str(t) for t in tep])


def tranh_chuot(pg) -> None:
    v = pg.viewport_size
    pg.mouse.move(v["width"] - 5, v["height"] - 5)
    pg.wait_for_timeout(500)


def quet_so_mau(pg) -> None:
    pg.locator('[data-tour="viewer"] button:visible').last.click()
    pg.locator('[data-tour="rail"] li').first.wait_for(timeout=20000)
    pg.wait_for_timeout(1000)
    pg.locator('[data-tour="scan"]').click()
    pg.locator("tr[data-row]").first.wait_for(timeout=30000)
    pg.wait_for_timeout(1200)
    pg.locator('[data-tour="rail"] li', has_text="ゆうちょ銀行通帳").first.click()
    pg.wait_for_timeout(2500)


def canh_nhap(goc, py, tam):
    """s2: bàn trống → đang tách từng mặt → xong (PDF 2 mặt + 1 ảnh tự vẽ)."""
    mau = goc / "samples"
    a, b = (Image.open(mau / f).convert("RGB") for f in ("fukuoka.jpg", "yucho.jpg"))
    a.save(tam / "通帳.pdf", save_all=True, append_images=[b], resolution=200, quality=90)
    subprocess.run([str(py), "-W", "ignore", "-c",
                    "import sys;from api import sample;sample._draw_sheet('見本銀行 サンプル通帳',sample._SHEET_A,None)"
                    ".convert('RGB').save(sys.argv[1],quality=92)", str(tam / "通帳_続き.jpg")], cwd=goc, check=True)
    with mo_app(goc, py, 8795, 1376, 860, 2.5) as pg:
        tranh_chuot(pg)
        pg.screenshot(path=tam / "nhap-0.png")
        nhap(pg, tam / "通帳.pdf", tam / "通帳_続き.jpg")
        pg.wait_for_timeout(250)
        pg.screenshot(path=tam / "nhap-1.png")
        pg.locator('[data-tour="rail"] li').nth(2).wait_for(timeout=60000)
        pg.wait_for_timeout(4000)
        tranh_chuot(pg)
        pg.screenshot(path=tam / "nhap-2.png")


def canh_nan(goc, py, tam):
    """s3: kéo thật bốn góc + hai điểm giữa cạnh (31 nhịp), rồi bấm「補正を適用」."""
    w, h = 1823, 2016
    goc4 = {1: (150, 68), 2: (1608, 26), 3: (1792, 1968), 4: (20, 1964)}
    giua = {2: (1650, 996), 4: (144, 1012)}
    clip = {"x": 216, "y": 52, "width": 863, "height": 722}
    with mo_app(goc, py, 8796, 1700, 900, 2) as pg:
        pg.evaluate("localStorage.setItem('tsucho.split','0.3');localStorage.setItem('tsucho.autoprep','0')")
        pg.reload()
        pg.wait_for_timeout(1200)
        shutil.copy(goc / "samples" / "fukuoka.jpg", tam / "福岡銀行通帳.jpg")
        nhap(pg, tam / "福岡銀行通帳.jpg")
        pg.locator('[data-tour="rail"] li').first.wait_for(timeout=60000)
        pg.wait_for_timeout(1800)
        pg.locator('[data-tour="viewer"] button:visible', has_text="台形補正").first.click()
        pg.wait_for_timeout(1500)
        tranh_chuot(pg)
        anh = pg.locator('[data-tour="viewer"] img').first.bounding_box()
        pg.screenshot(path=tam / "nan-00.png", clip=clip)
        n = 0
        for nhan, diem, nhip in [(f"角{i}", d, 6) for i, d in goc4.items()] + [(f"辺の中点{i}", d, 3) for i, d in giua.items()]:
            r = pg.locator(f'[data-tour="viewer"] [aria-label^="{nhan}"]').first.bounding_box()
            x0, y0 = r["x"] + r["width"] / 2, r["y"] + r["height"] / 2
            x1, y1 = anh["x"] + diem[0] / w * anh["width"], anh["y"] + diem[1] / h * anh["height"]
            pg.mouse.move(x0, y0)
            pg.mouse.down()
            for i in range(1, nhip + 1):
                t = i / nhip
                t = t * t * (3 - 2 * t)
                pg.mouse.move(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t)
                pg.wait_for_timeout(60)
                n += 1
                pg.screenshot(path=tam / f"nan-{n:02d}.png", clip=clip)
            pg.mouse.up()
            pg.wait_for_timeout(60)
        pg.locator('[data-tour="viewer"] button:visible', has_text="補正を適用").first.click()
        pg.wait_for_timeout(4000)
        tranh_chuot(pg)
        pg.screenshot(path=tam / "nan-sau.png", clip=clip)


def canh_so(goc, py, tam):
    """s5: trước và sau khi chọn dòng 11. s7: hộp xuất file."""
    with mo_app(goc, py, 8797, 1376, 860, 2.5) as pg:
        quet_so_mau(pg)
        tranh_chuot(pg)
        pg.screenshot(path=tam / "so-0.png")
        pg.locator("tr[data-row]").nth(10).locator("td").nth(1).click()
        pg.wait_for_timeout(4500)
        tranh_chuot(pg)
        pg.screenshot(path=tam / "so-1.png")
        pg.locator('[data-tour="export"]').first.click()
        pg.wait_for_timeout(900)
        d = pg.locator("[role=dialog]").last
        d.locator("input[type=text],input:not([type])").last.fill("通帳明細")
        d.locator("text=表示中の面のみ").first.click()
        pg.evaluate("document.activeElement.blur()")
        tranh_chuot(pg)
        pg.screenshot(path=tam / "xuat.png", clip=d.bounding_box())


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--app", type=Path, required=True, help="thư mục gốc ứng dụng (có web/out và .venv)")
    ap.add_argument("--ra", type=Path, default=DAY / "canh")
    ap.add_argument("--anh-trang", type=Path, default=SHOTS / "app-giay-2.webp", help="ảnh app của trang giới thiệu")
    a = ap.parse_args()
    goc0 = a.app.resolve()
    py = goc0 / ".venv" / "Scripts" / "python.exe"
    if not (goc0 / "web" / "out" / "index.html").exists() or not py.exists():
        sys.exit("Thiếu web/out hoặc .venv trong thư mục ứng dụng.")
    a.ra.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="chup-canh-", ignore_cleanup_errors=True) as td:
        tam, goc = Path(td), Path(td) / "app"
        subprocess.run(["git", "clone", "-q", "--depth", "1", goc0.as_uri(), str(goc)], check=True)
        shutil.copytree(goc0 / "web" / "out", goc / "web" / "out", dirs_exist_ok=True)
        che_ten(goc / "samples")
        with ThreadPoolExecutor(3) as ex:
            for f in [ex.submit(c, goc, py, tam) for c in (canh_nhap, canh_nan, canh_so)]:
                f.result()

        def luu(im, ten, q):
            im.convert("RGB").save(a.ra / f"{ten}.webp", "WEBP", quality=q, method=6)

        for i in range(3):
            luu(Image.open(tam / f"nhap-{i}.png").crop((0, 0, 1945, 1600)), f"nhap-{i}", 88)
        for ten in [f"nan-{i:02d}" for i in range(31)] + ["nan-sau"]:
            luu(Image.open(tam / f"{ten}.png").resize((992, 830), Image.LANCZOS), ten, 90)
        im = Image.open(goc / "samples" / "fukuoka.jpg")
        luu(im.resize((1000, round(im.height * 1000 / im.width)), Image.LANCZOS), "nan-goc", 88)
        for ten in ("so-0", "so-1"):
            luu(Image.open(tam / f"{ten}.png").resize((2752, 1720), Image.LANCZOS), ten, 88)
        luu(Image.open(tam / "xuat.png"), "xuat", 90)
        Image.open(tam / "so-1.png").convert("RGB").resize((2200, 1375), Image.LANCZOS).save(
            a.anh_trang, "WEBP", quality=84, method=6)
    print(f"Xong: {len(list(a.ra.glob('*.webp')))} ảnh cảnh trong {a.ra}; ảnh trang: {a.anh_trang}")


if __name__ == "__main__":
    main()
