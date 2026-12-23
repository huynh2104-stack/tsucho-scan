"""Quét song song, cô lập lỗi từng trang, dừng giữa chừng (đợt 3, 12/2026).

Mọi thứ $0: người gọi model là hàm giả, cache trỏ vào thư mục tạm. Không bao giờ gọi Gemini/Claude thật.
"""

import json
import threading
import time
from collections import OrderedDict

import pytest

import core
import extract
from extract import ExtractError


def _tra_loi(so_du: int, ten: str = "") -> str:
    """Câu trả lời của model cho một trang có đúng một dòng, số dư = `so_du` để nhận ra trang."""
    return json.dumps({"accounts": [{
        "bank": "福岡銀行", "store_no": None, "account_no": None, "holder": None,
        "rows": [{"n": "01", "d": "07-05-01", "m": ten, "o": None, "i": so_du, "b": so_du}],
    }]}, ensure_ascii=False)


@pytest.fixture
def moi_truong(tmp_path, monkeypatch):
    monkeypatch.setattr(extract, "CACHE_DIR", tmp_path / "cache")
    monkeypatch.setattr(extract, "SAMPLE_DELAY_S", 0)
    monkeypatch.setattr(extract, "_unit_cache", OrderedDict())
    monkeypatch.setenv("EXTRACT_MODEL", "gemini-3.1-flash-lite")
    monkeypatch.setenv("GEMINI_API_KEY", "khong-dung-toi")
    monkeypatch.delenv("TSUCHO_SCAN_WORKERS", raising=False)
    return tmp_path


def _trang(tmp_path, n: int) -> list:
    """n ảnh JPEG giả khác nhau; số thứ tự nằm trong nội dung để model giả biết đang đọc trang nào."""
    ds = []
    for i in range(n):
        p = tmp_path / f"t{i + 1}.jpg"
        p.write_bytes(b"\xff\xd8\xff" + f"trang-{i + 1}".encode())
        ds.append(p)
    return ds


def _so_trang(files) -> int:
    return int(files[0][1].split(b"trang-")[1])


def _gan(monkeypatch, ham):
    monkeypatch.setattr(extract, "_call_gemini", ham)
    monkeypatch.setattr(extract, "_call_claude", ham)


USAGE = {"input_tokens": 10, "output_tokens": 5}


# ── Song song ─────────────────────────────────────────────────────────

def test_quet_song_song_van_giu_dung_thu_tu(moi_truong, monkeypatch):
    """Trang đầu chậm nhất vẫn phải đứng đầu: chuỗi số dư nối theo thứ tự trang."""
    dang, dinh, khoa = [0], [0], threading.Lock()

    def gia(model, prompt, files, on_progress=None):
        i = _so_trang(files)
        with khoa:
            dang[0] += 1
            dinh[0] = max(dinh[0], dang[0])
        time.sleep(0.02 * (7 - i))
        with khoa:
            dang[0] -= 1
        return _tra_loi(i * 1000), dict(USAGE)

    _gan(monkeypatch, gia)
    kq = extract.extract_transactions(_trang(moi_truong, 6), workers=3)
    assert [a["source_unit"] for a in kq["accounts"]] == list(range(6))
    assert [a["transactions"][0]["balance"] for a in kq["accounts"]] == [1000 * (i + 1) for i in range(6)]
    assert 2 <= dinh[0] <= 3, f"phải chạy song song nhưng không quá 3 luồng, đo được {dinh[0]}"
    assert kq["usage"] == {"input_tokens": 60, "output_tokens": 30}


def test_tran_so_loi_goi_model_dong_thoi_tren_ca_may_chu(moi_truong, monkeypatch):
    """Hai người quét cùng lúc: tổng số lời gọi đồng thời không vượt trần chung."""
    monkeypatch.setattr(extract, "_model_slots", threading.BoundedSemaphore(2))
    dang, dinh, khoa = [0], [0], threading.Lock()

    def gia(model, prompt, files, on_progress=None):
        with khoa:
            dang[0] += 1
            dinh[0] = max(dinh[0], dang[0])
        time.sleep(0.02)
        with khoa:
            dang[0] -= 1
        return _tra_loi(_so_trang(files)), dict(USAGE)

    _gan(monkeypatch, gia)
    ds = _trang(moi_truong, 8)
    luong = [threading.Thread(target=extract.extract_transactions, args=(phan,), kwargs={"workers": 4})
             for phan in (ds[:4], ds[4:])]
    for t in luong:
        t.start()
    for t in luong:
        t.join(10)
    assert dinh[0] == 2


def test_hai_trang_giong_het_nhau_chi_goi_model_mot_lan(moi_truong, monkeypatch):
    """Quét song song không được trả tiền hai lần cho hai ảnh trùng byte (quét tuần tự thì cache đã lo)."""
    goi = []

    def gia(model, prompt, files, on_progress=None):
        goi.append(1)
        time.sleep(0.05)
        return _tra_loi(500), dict(USAGE)

    _gan(monkeypatch, gia)
    a = moi_truong / "a.jpg"
    b = moi_truong / "b.jpg"
    a.write_bytes(b"\xff\xd8\xffgiong-nhau")
    b.write_bytes(a.read_bytes())
    kq = extract.extract_transactions([a, b], workers=2)
    assert len(goi) == 1
    assert len(kq["accounts"]) == 2
    assert not extract._inflight, "khoá theo trang phải được dọn sau khi dùng"


def test_moi_trang_co_mot_su_kien_page_done(moi_truong, monkeypatch):
    def gia(model, prompt, files, on_progress=None):
        if _so_trang(files) == 2:
            return '{"error": "unreadable", "message": "blur"}', dict(USAGE)
        return _tra_loi(_so_trang(files)), dict(USAGE)

    _gan(monkeypatch, gia)
    sk = []
    extract.extract_transactions(_trang(moi_truong, 3), workers=3, on_progress=sk.append)
    xong = {e["index"]: e for e in sk if e["stage"] == "page_done"}
    assert {i: e["status"] for i, e in xong.items()} == {1: "ok", 2: "skipped", 3: "ok"}
    assert sorted(e["done"] for e in xong.values()) == [1, 2, 3]
    assert all(e["total"] == 3 for e in xong.values())


# ── Lỗi một trang không kéo đổ cả lượt ────────────────────────────────

def test_mot_trang_hong_thi_cac_trang_khac_van_con(moi_truong, monkeypatch):
    """Lỗi cũ: trang 2 trả JSON hỏng → mất luôn kết quả của trang 1 và 3 dù đã trả tiền đọc."""
    def gia(model, prompt, files, on_progress=None):
        if _so_trang(files) == 2:
            return "{hỏng", dict(USAGE)
        return _tra_loi(_so_trang(files)), dict(USAGE)

    _gan(monkeypatch, gia)
    kq = extract.extract_transactions(_trang(moi_truong, 3))
    assert [a["source_unit"] for a in kq["accounts"]] == [0, 2]
    assert [(f["unit"], f["kind"]) for f in kq["failed"]] == [(1, "bad_answer")]
    # Trang hỏng đã gọi model 2 lần (thử lại một lần): token của CẢ HAI lần phải tính vào chi phí
    assert kq["usage"] == {"input_tokens": 40, "output_tokens": 20}


def test_file_hong_dung_rieng_trang_do(moi_truong, monkeypatch):
    _gan(monkeypatch, lambda m, p, f, on_progress=None: (_tra_loi(_so_trang(f)), dict(USAGE)))
    ds = _trang(moi_truong, 3)
    ds[1].write_bytes(b"day khong phai anh")
    kq = extract.extract_transactions(ds)
    assert [a["source_unit"] for a in kq["accounts"]] == [0, 2]
    assert [f["unit"] for f in kq["failed"]] == [1]


def test_loi_dich_vu_thi_ngung_goi_tiep(moi_truong, monkeypatch):
    """Hết tiền / hết hạn mức ngày: trang sau chắc chắn hỏng y hệt → đừng bắt người dùng chờ từng trang."""
    goi = []

    def gia(model, prompt, files, on_progress=None):
        goi.append(_so_trang(files))
        if _so_trang(files) >= 2:
            raise ExtractError("hết tiền", kind="credit")
        return _tra_loi(1), dict(USAGE)

    _gan(monkeypatch, gia)
    kq = extract.extract_transactions(_trang(moi_truong, 6), workers=1)
    assert goi == [1, 2]
    assert [f["unit"] for f in kq["failed"]] == [1, 2, 3, 4, 5]
    assert {f["kind"] for f in kq["failed"]} == {"credit"}


def test_tat_ca_hong_thi_van_bao_loi_nhu_cu(moi_truong, monkeypatch):
    def gia(model, prompt, files, on_progress=None):
        raise ExtractError("khoá sai", kind="auth")

    _gan(monkeypatch, gia)
    with pytest.raises(ExtractError) as e:
        extract.extract_transactions(_trang(moi_truong, 3))
    assert e.value.kind == "auth"


# ── Dừng giữa chừng ───────────────────────────────────────────────────

def test_dung_giua_chung_giu_trang_da_doc(moi_truong, monkeypatch):
    dung = threading.Event()

    def gia(model, prompt, files, on_progress=None):
        if _so_trang(files) == 2:
            dung.set()                       # người dùng bấm Dừng lúc đang đọc trang 2
        return _tra_loi(_so_trang(files)), dict(USAGE)

    _gan(monkeypatch, gia)
    kq = extract.extract_transactions(_trang(moi_truong, 5), workers=1, should_stop=dung.is_set)
    # Trang 2 đã trả tiền rồi thì phải giữ; 3-5 chưa gọi thì thôi
    assert [a["source_unit"] for a in kq["accounts"]] == [0, 1]
    assert kq["cancelled"] == [2, 3, 4]
    assert kq["failed"] == []


def test_dung_truoc_khi_doc_trang_nao(moi_truong, monkeypatch):
    _gan(monkeypatch, lambda *a, **k: pytest.fail("đã dừng thì không được gọi model"))
    with pytest.raises(extract.ScanCancelled):
        extract.extract_transactions(_trang(moi_truong, 2), should_stop=lambda: True)


def test_dang_cho_thu_lai_ma_bam_dung_thi_thoat_ngay(moi_truong, monkeypatch):
    """Đang chờ 60 giây vì Gemini bận mà bấm Dừng thì không phải ngồi đợi hết 60 giây."""
    dung = threading.Event()

    def gia(model, prompt, files, on_progress=None):
        threading.Timer(0.1, dung.set).start()
        extract._wait(60)
        pytest.fail("phải thoát trước khi chờ xong")

    _gan(monkeypatch, gia)
    t0 = time.monotonic()
    with pytest.raises(extract.ScanCancelled):
        extract.extract_transactions(_trang(moi_truong, 1), should_stop=dung.is_set)
    assert time.monotonic() - t0 < 3


# ── Cache ─────────────────────────────────────────────────────────────

def test_cache_hong_thi_doc_lai_chu_khong_chet_mai(moi_truong, monkeypatch):
    """Máy tắt đúng lúc đang ghi cache → file cụt. Trước đây trang đó hỏng vĩnh viễn."""
    goi = []

    def gia(model, prompt, files, on_progress=None):
        goi.append(1)
        return _tra_loi(7), dict(USAGE)

    _gan(monkeypatch, gia)
    ds = _trang(moi_truong, 1)
    extract.extract_transactions(ds)
    f = next((moi_truong / "cache").glob("*.json"))
    f.write_text('{"accounts": [{"tr', encoding="utf-8")
    kq = extract.extract_transactions(ds)
    assert len(goi) == 2 and kq["accounts"][0]["transactions"][0]["balance"] == 7
    assert json.loads(f.read_text(encoding="utf-8"))["accounts"]
    assert not list((moi_truong / "cache").glob("*.tmp"))


# ── Gọi Gemini thật (client giả) ──────────────────────────────────────

class _GeminiGia:
    """Thay `genai.Client`: chạy lần lượt các bước trong `kich_ban` (ngoại lệ thì ném, còn lại thì trả)."""

    def __init__(self, kich_ban):
        self.kich_ban = list(kich_ban)
        self.tuy_chon = None
        self.lan = 0
        self.models = self

    def __call__(self, **kw):
        self.tuy_chon = kw
        return self

    def generate_content(self, **kw):
        self.lan += 1
        buoc = self.kich_ban.pop(0)
        if isinstance(buoc, Exception):
            raise buoc
        return buoc


def _tra(text, vao=100, ra=20, nghi=0):
    from types import SimpleNamespace as N

    return N(text=text, candidates=[N(finish_reason="STOP")],
             usage_metadata=N(prompt_token_count=vao, candidates_token_count=ra, thoughts_token_count=nghi))


def _loi_api(code, msg, details=None):
    from google.genai import errors

    return errors.APIError(code, {"error": {"code": code, "message": msg, "status": "X", "details": details or []}})


@pytest.fixture
def gemini(monkeypatch):
    from google import genai

    cho = []
    monkeypatch.setattr(extract, "_wait", cho.append)

    def dat(*kich_ban):
        g = _GeminiGia(kich_ban)
        monkeypatch.setattr(genai, "Client", g)
        g.cho = cho
        return g

    monkeypatch.setenv("GEMINI_API_KEY", "k")
    return dat


def _goi():
    return extract._call_gemini("gemini-3.1-flash-lite", "p", [("image/jpeg", b"x")])


def test_gemini_co_gioi_han_thoi_gian_cho(gemini, monkeypatch):
    monkeypatch.setenv("TSUCHO_MODEL_TIMEOUT", "45")           # đặt SAU khi import (như .env) vẫn phải có tác dụng
    g = gemini(_tra("{}"))
    _goi()
    assert g.tuy_chon["http_options"].timeout == 45_000, "đơn vị của SDK là mili giây"


def test_tran_loi_goi_doc_bien_moi_truong_luc_dung(monkeypatch):
    monkeypatch.setattr(extract, "_model_slots", None)
    monkeypatch.setenv("TSUCHO_MAX_MODEL_CALLS", "2")
    s = extract._slots()
    assert [s.acquire(blocking=False) for _ in range(3)] == [True, True, False]
    assert extract._slots() is s, "cả máy chủ dùng chung MỘT trần"


def test_gemini_token_suy_nghi_cung_tinh_tien(gemini):
    gemini(_tra("{}", vao=100, ra=20, nghi=30))
    assert _goi()[1] == {"input_tokens": 100, "output_tokens": 50}


@pytest.mark.parametrize("code", [429, 402])
def test_gemini_het_tien_bao_ngay_khong_cho(gemini, code):
    g = gemini(_loi_api(code, "Your prepayment credits are depleted. Please go to AI Studio."))
    with pytest.raises(ExtractError) as e:
        _goi()
    assert e.value.kind == "credit" and g.lan == 1 and g.cho == []


def test_gemini_het_han_muc_ngay_bao_ngay_khong_cho(gemini):
    g = gemini(_loi_api(429, "You exceeded your current quota, please check your plan and billing details.", [
        {"@type": "type.googleapis.com/google.rpc.QuotaFailure",
         "violations": [{"quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]}]))
    with pytest.raises(ExtractError) as e:
        _goi()
    assert e.value.kind == "quota_day" and g.lan == 1 and g.cho == []


def test_gemini_ban_thi_cho_dung_so_giay_google_dan(gemini):
    g = gemini(
        _loi_api(429, "quota", [{"@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": "7s"}]),
        _tra('{"accounts": []}'),
    )
    assert _goi()[0] == '{"accounts": []}'
    assert g.cho == [8]


def test_gemini_ban_mai_thi_bo_cuoc_voi_ma_loi(gemini):
    g = gemini(*[_loi_api(503, "overloaded") for _ in range(6)])
    with pytest.raises(ExtractError) as e:
        _goi()
    assert e.value.kind == "busy" and g.cho == [20, 30, 45, 60, 60]


def test_gemini_rot_mang_thi_thu_lai_roi_bao_loi_mang(gemini):
    import httpx

    g = gemini(httpx.ConnectError("rớt"), _tra('{"accounts": []}'))
    assert _goi()[0] == '{"accounts": []}'
    assert len(g.cho) == 1

    g = gemini(*[httpx.ReadTimeout("treo") for _ in range(3)])
    with pytest.raises(ExtractError) as e:
        _goi()
    assert e.value.kind == "network" and g.lan == 3


def test_gemini_tu_choi_noi_dung_la_loi_rieng_trang_do(gemini):
    """Không có candidate (bị bộ lọc chặn): lỗi của trang này, không phải của dịch vụ."""
    from types import SimpleNamespace as N

    gemini(N(text=None, candidates=[], usage_metadata=N(prompt_token_count=1, candidates_token_count=0)))
    with pytest.raises(ExtractError) as e:
        _goi()
    assert e.value.kind not in extract.SERVICE_KINDS


# ── core.scan ─────────────────────────────────────────────────────────

def test_core_chuyen_tiep_trang_hong_va_trang_da_dung(moi_truong, monkeypatch):
    def gia(model, prompt, files, on_progress=None):
        if _so_trang(files) == 2:
            return "{hỏng", dict(USAGE)
        return _tra_loi(_so_trang(files)), dict(USAGE)

    _gan(monkeypatch, gia)
    kq = core.scan(_trang(moi_truong, 3))
    assert [f["unit"] for f in kq.failed] == [1] and kq.cancelled == []
    assert kq.to_dict()["failed"][0]["kind"] == "bad_answer"


def test_so_luong_lay_tu_bien_moi_truong(monkeypatch):
    monkeypatch.delenv("TSUCHO_SCAN_WORKERS", raising=False)
    assert extract._scan_workers() == 3
    monkeypatch.setenv("TSUCHO_SCAN_WORKERS", "1")
    assert extract._scan_workers() == 1
    monkeypatch.setenv("TSUCHO_SCAN_WORKERS", "99")
    assert extract._scan_workers() == 8, "chặn trên: gõ nhầm số lớn không được mở 99 luồng"
    monkeypatch.setenv("TSUCHO_SCAN_WORKERS", "abc")
    assert extract._scan_workers() == 3
