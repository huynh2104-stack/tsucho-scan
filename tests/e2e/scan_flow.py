# -*- coding: utf-8 -*-
"""E2E luồng QUÉT bằng trình duyệt thật + mô hình đọc sổ giả ($0): đọc song song, một mặt hỏng, dừng, rớt mạng, F5.

smoke.py chỉ quét sổ mẫu (đọc sẵn, xong gần như tức thì) nên không chạm được những tình huống này.

    cd web && npm run build && cd ..
    python tests/e2e/scan_flow.py --server-python .venv/Scripts/python.exe

Máy chủ chạy từ tests/e2e/fake_model_app.py trên dữ liệu tạm, KHÔNG đụng `.data` hay `.cache` thật.
"""
from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.request import urlopen

sys.path.insert(0, str(Path(__file__).resolve().parent))
from smoke import ROOT, port_is_free, stale_reason, step_register, step_skip_tour, wait_until  # noqa: E402


def make_pages(folder: Path, nos: list[int], bad: set[int] = frozenset()) -> list[str]:
    """Ảnh trang giả — cùng công thức với fake_model_app.page_image (không import nó: nó kéo cả app vào)."""
    from PIL import Image

    out = []
    for no in nos:
        im = Image.new("RGB", (600, 800), "white")
        im.paste((no, 200 if no in bad else 0, 0), (0, 0, 40, 40))
        p = folder / f"p{no:02d}.png"
        im.save(p)
        out.append(str(p))
    return out


def ws_of(pg, base):
    ws_id = pg.request.get(f"{base}/api/ws").json()["workspaces"][0]["id"]
    return pg.request.get(f"{base}/api/ws/{ws_id}").json()


def rows_by_name(pg, base) -> dict[str, int]:
    w = ws_of(pg, base)
    name = {s["id"]: s["name"] for s in w["sheets"]}
    return {name[k]: sum(len(b["rows"]) for b in r["blocks"]) for k, r in w["results"].items()}


def used(pg, base) -> int:
    return pg.request.get(f"{base}/api/auth/me").json()["quota"]["used"]


def card(pg, name: str):
    return pg.locator('[data-tour="rail"] li', has_text=name).first


def upload(pg, base, files: list[str]) -> list[str]:
    before = len(ws_of(pg, base)["sheets"])
    pg.locator("input[type=file]").first.set_input_files(files)
    wait_until(lambda: len(ws_of(pg, base)["sheets"]) == before + len(files)
               and all(s["status"] == "ready" for s in ws_of(pg, base)["sheets"]), "tải ảnh lên xong", 30)
    return [Path(f).stem for f in files]


def tick_only(pg, names: list[str]) -> None:
    for li in pg.locator('[data-tour="rail"] li').all():
        box = li.locator('[role="checkbox"]')
        want = any(n in li.inner_text() for n in names)
        if (box.get_attribute("aria-checked") == "true") != want:
            box.click()


def start_scan(pg) -> None:
    pg.locator('button[data-tour="scan"]').click()
    # Tài khoản thử: hỏi lại trước khi gọi AI
    pg.get_by_role("alertdialog").get_by_role("button", name="Quét", exact=True).click(timeout=8000)
    pg.locator("[data-testid=scan-stop]").wait_for(timeout=8000)


def scan_over(pg) -> None:
    wait_until(lambda: pg.locator("[data-testid=scan-stop]").count() == 0, "quét xong", 60)


def step_parallel_and_failure(pg, base, ctx):
    names = upload(pg, base, make_pages(ctx["tmp"], list(range(1, 9)), bad={3}))
    tick_only(pg, names)
    t0 = time.time()
    start_scan(pg)
    peak = 0
    while pg.locator("[data-testid=scan-stop]").count():
        rail = pg.locator('[data-tour="rail"]').inner_text()
        assert "Không có giao dịch" not in rail, "mặt vừa đọc xong (bảng chưa về) không được ghi «Không có giao dịch»"
        peak = max(peak, pg.locator('[data-tour="rail"] li', has_text="Đang quét").count())
        time.sleep(0.05)
        assert time.time() - t0 < 60
    took = time.time() - t0
    assert peak >= 2, f"phải thấy nhiều mặt cùng đọc, chỉ thấy {peak}"
    alert = pg.get_by_role("alert").filter(has_text="Đã đọc xong 7 mặt")
    alert.wait_for(timeout=5000)
    assert "p03" in alert.inner_text(), alert.inner_text()
    assert "Không quét được" in card(pg, "p03").inner_text()
    got = rows_by_name(pg, base)
    assert len(got) == 7 and not any("p03" in k for k in got), got
    assert pg.locator("tr[data-row]").count() > 0, "khung kết quả phải tự mở mặt vừa đọc"
    left = pg.request.get(f"{base}/api/auth/me").json()["quota"]["left"]
    wait_until(lambda: str(left) in pg.locator("[data-testid=trial-bar]").inner_text(), "thanh dùng thử đếm lại lượt", 5)
    ctx["shot"](pg, "1-mot-mat-hong")
    return f"8 mặt trong {took:.1f}s (tuần tự cần ≥ {8 * ctx['delay']:.1f}s), cùng lúc {peak} mặt; 7 mặt còn, p03 được nêu tên"


def step_retry(pg, base, ctx):
    pg.locator("[data-testid=scan-retry]", has_text="Quét lại (1)").click()
    dlg = pg.get_by_role("alertdialog").get_by_role("button", name="Quét", exact=True)
    dlg.click(timeout=8000)
    wait_until(lambda: len(rows_by_name(pg, base)) == 8, "mặt hỏng đọc được ở lần sau", 30)
    scan_over(pg)
    assert "Không quét được" not in card(pg, "p03").inner_text()
    assert pg.get_by_role("alert").filter(has_text="mặt").count() == 0
    return "bấm «Quét lại (1)» → chỉ đọc đúng mặt hỏng, đủ 8 mặt"


def step_stop(pg, base, ctx):
    names = upload(pg, base, make_pages(ctx["tmp"], list(range(11, 21))))
    tick_only(pg, names)
    u0 = used(pg, base)
    start_scan(pg)
    wait_until(lambda: re.match(r"[1-9]/10", pg.locator('button[data-tour="scan"]').inner_text().strip()),
               "có mặt đầu tiên xong", 30)
    ctx["shot"](pg, "2-dang-quet")
    pg.locator("[data-testid=scan-stop]").click()
    toast = pg.locator("[data-testid=toast]")
    toast.wait_for(timeout=15000)
    m = re.search(r"Giữ kết quả (\d+) mặt đã đọc, còn (\d+) mặt", toast.inner_text())
    assert m, toast.inner_text()
    read, left = int(m[1]), int(m[2])
    ctx["shot"](pg, "3-da-dung")
    assert read + left == 10 and read >= 1 and left >= 1
    assert len(rows_by_name(pg, base)) == 8 + read
    wait_until(lambda: used(pg, base) - u0 == read, "hoàn lượt cho mặt chưa đọc", 5)
    assert pg.locator('[data-tour="rail"] li', has_text="Đang chờ").count() == 0, "thẻ không được kẹt ở «Đang chờ»"
    toast.get_by_role("button", name=f"Quét tiếp ({left})").click()
    pg.get_by_role("alertdialog").get_by_role("button", name="Quét", exact=True).click(timeout=8000)
    wait_until(lambda: len(rows_by_name(pg, base)) == 18, "quét tiếp nốt phần còn lại", 60)
    scan_over(pg)
    assert used(pg, base) - u0 == 10
    return f"dừng khi mới đọc {read}/10: giữ {read}, hoàn {left} lượt; «Quét tiếp» đọc đúng {left} mặt còn lại"


def step_flaky(pg, base, ctx):
    names = upload(pg, base, make_pages(ctx["tmp"], list(range(31, 41))))
    tick_only(pg, names)
    flag = ctx["tmp"] / "chap-chon"
    flag.touch()
    drops = []
    pg.on("requestfinished", lambda r: drops.append(1) if r.url.endswith("/events") else None)
    start_scan(pg)
    early = []

    def full():
        n = sum(1 for k in rows_by_name(pg, base) if k.startswith(("p3", "p40")))
        if pg.locator("[data-testid=scan-stop]").count() == 0 and n < 10:
            early.append(n)
        return n == 10

    wait_until(full, "máy chủ đọc xong", 60)
    scan_over(pg)
    flag.unlink()
    assert not early, "luồng đứt mà giao diện đã tưởng quét xong"
    assert len(drops) >= 2, f"kịch bản phải làm đứt luồng vài lần, mới đứt {len(drops)}"
    wait_until(lambda: "5 dòng" in card(pg, "p40").inner_text(), "thẻ cuối hiện kết quả", 10)
    return f"luồng sự kiện đứt {len(drops)} lần giữa chừng, giao diện tự nối lại và không báo xong sớm"


def step_offline(pg, base, ctx):
    names = upload(pg, base, make_pages(ctx["tmp"], list(range(41, 47))))
    tick_only(pg, names)
    start_scan(pg)
    pg.context.set_offline(True)
    pg.locator("[data-testid=scan-hint]", has_text="Mất kết nối").wait_for(timeout=20000)
    ctx["shot"](pg, "4-mat-mang")
    assert pg.locator("[data-testid=scan-stop]").count() == 1, "mất mạng mà giao diện đã tưởng quét xong"
    pg.context.set_offline(False)
    scan_over(pg)
    wait_until(lambda: "5 dòng" in card(pg, "p46").inner_text(), "có mạng lại thì kết quả tự về", 20)
    assert pg.get_by_role("alert").filter(has_text=re.compile("fetch|kết nối")).count() == 0
    return "mất mạng đúng lúc quét xong: báo «Mất kết nối, đang nối lại…»; có mạng lại thì kết quả tự về"


def step_reload_then_stop(pg, base, ctx):
    names = upload(pg, base, make_pages(ctx["tmp"], list(range(51, 61))))
    tick_only(pg, names)
    start_scan(pg)
    pg.reload()
    stop = pg.locator("[data-testid=scan-stop]")
    stop.wait_for(timeout=10000)
    stop.click()
    pg.locator("[data-testid=toast]", has_text="Đã dừng").wait_for(timeout=15000)
    scan_over(pg)
    assert pg.locator('button[data-tour="scan"]').count() == 1
    return "F5 giữa lúc quét → vẫn thấy tiến độ và bấm Dừng được"


STEPS = [
    ("1. Vào app", step_register), ("2. Bỏ qua hướng dẫn", step_skip_tour),
    ("3. Đọc song song, một mặt hỏng không kéo đổ cả lượt", step_parallel_and_failure),
    ("4. Quét lại đúng mặt hỏng", step_retry),
    ("5. Dừng giữa chừng rồi quét tiếp", step_stop),
    ("6. Luồng sự kiện đứt liên tục", step_flaky),
    ("7. Mất mạng đúng lúc quét xong", step_offline),
    ("8. F5 giữa lúc quét rồi dừng", step_reload_then_stop),
]


def run(base: str, tmp: Path, shots: Path | None, delay: float) -> int:
    from playwright.sync_api import sync_playwright

    def shot(pg, name):
        if shots:
            shots.mkdir(parents=True, exist_ok=True)
            pg.screenshot(path=str(shots / f"{name}.png"))

    ctx = {"tmp": tmp, "shot": shot, "delay": delay}
    ok, errors = 0, []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        context = browser.new_context(locale="vi-VN", viewport={"width": 1440, "height": 900})
        context.add_init_script("try { localStorage.setItem('tsucho.lang', 'vi'); } catch (e) {}")
        pg = context.new_page()
        pg.set_default_timeout(10000)
        pg.on("pageerror", lambda e: errors.append(str(e)))
        for title, fn in STEPS:
            t0 = time.time()
            try:
                detail = fn(pg, base, ctx)
                print(f"[PASS] {title} ({time.time() - t0:.1f}s) — {detail}", flush=True)
                ok += 1
            except Exception as e:  # noqa: BLE001
                print(f"[FAIL] {title} — {str(e).strip().splitlines()[0] if str(e).strip() else type(e).__name__}", flush=True)
                shot(pg, f"loi-{title.split('.')[0]}")
                if os.environ.get("E2E_TRACE"):
                    import traceback
                    traceback.print_exc()
                break
        browser.close()
    for e in errors[:5]:
        print(f"[WARN] lỗi JavaScript: {e[:200]}")
    print(f"\nKết quả: {ok}/{len(STEPS)} bước đạt", flush=True)
    return 0 if ok == len(STEPS) and not errors else 1


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description="E2E luồng quét với mô hình giả, $0")
    ap.add_argument("--port", type=int, default=8792)
    ap.add_argument("--server-python", default=sys.executable)
    ap.add_argument("--shots", type=Path, default=None, help="thư mục lưu ảnh chụp từng tình huống")
    ap.add_argument("--delay", type=float, default=1.2, help="mỗi trang giả đọc mất bao lâu (giây)")
    args = ap.parse_args()
    if reason := stale_reason():
        print(f"[FAIL] {reason}")
        return 2
    if not port_is_free(args.port):
        print(f"[FAIL] cổng {args.port} đang bận")
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="tsucho-e2e-scan-"))
    blank = ("TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET",
             "LINE_CHANNEL_ID", "LINE_CHANNEL_SECRET", "RESEND_API_KEY", "TSUCHO_PUBLIC_URL", "TSUCHO_ADMIN_EMAILS")
    env = {**os.environ, **{k: "" for k in blank}, "TSUCHO_DATA_DIR": str(tmp / "data"), "PYTHONUTF8": "1",
           "TSUCHO_LOCAL_OCR": "0", "TSUCHO_SCAN_WORKERS": "3", "FAKE_DELAY": str(args.delay),
           "TSUCHO_E2E_CACHE": str(tmp / "cache"), "TSUCHO_TRIAL_SCAN_LIMIT": "200", "TSUCHO_TRIAL_IP_LIMIT": "500",
           "TSUCHO_TRIAL_DAILY_TOTAL": "500", "TSUCHO_GLOBAL_DAILY_SCANS": "500"}
    log = open(tmp / "uvicorn.log", "w", encoding="utf-8")
    server = subprocess.Popen(
        [os.path.abspath(args.server_python), "-W", "ignore", "-m", "uvicorn", "fake_model_app:app",
         "--app-dir", str(Path(__file__).resolve().parent), "--port", str(args.port)],
        cwd=ROOT, env={**env, "PYTHONPATH": str(ROOT)}, stdout=log, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{args.port}"
    try:
        def healthy():
            if server.poll() is not None:
                raise SystemExit(f"máy chủ thoát sớm:\n{(tmp / 'uvicorn.log').read_text(encoding='utf-8')[-2000:]}")
            try:
                return urlopen(f"{base}/api/health", timeout=2).status == 200
            except OSError:
                return False

        wait_until(healthy, "máy chủ trả lời", 60)
        return run(base, tmp, args.shots, args.delay)
    finally:
        server.terminate()
        try:
            server.wait(15)
        except subprocess.TimeoutExpired:
            server.kill()
        log.close()
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
