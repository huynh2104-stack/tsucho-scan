"""Nắn phối cảnh: kéo 4 góc / thanh trượt dọc–ngang.

Ảnh chụp sổ bằng điện thoại cầm chếch xuống thì trang ra HÌNH THANG — dòng ở xa
xích lại gần nhau. Xoay ảnh không cứu được vì đó là biến dạng phối cảnh.
"""

import json

import numpy as np
import pytest
from PIL import Image, ImageDraw

from api import workspace


@pytest.fixture
def ws(tmp_path, monkeypatch):
    monkeypatch.setattr(workspace, "DATA_DIR", tmp_path)
    monkeypatch.setattr(workspace, "WS_DIR", tmp_path / "ws")
    monkeypatch.setattr(workspace, "_cache", {})
    return workspace.create(owner="u1")


def ke_o(w=400, h=300, quad=None):
    """Ảnh có một khung chữ nhật đen; `quad` để vẽ nó thành hình thang."""
    img = Image.new("RGB", (w, h), (250, 250, 250))
    dr = ImageDraw.Draw(img)
    pts = quad or [(0, 0), (w - 1, 0), (w - 1, h - 1), (0, h - 1)]
    dr.line([*pts, pts[0]], fill=(20, 20, 20), width=3)
    return img


def them(ws, img) -> workspace.Sheet:
    import io

    buf = io.BytesIO()
    img.save(buf, "PNG")
    return workspace.add_upload(ws, "anh.png", buf.getvalue())[0]


def goc_khung(path) -> tuple[float, float, float, float]:
    """(trái, phải ở HÀNG TRÊN, trái, phải ở HÀNG DƯỚI) của vệt đen, theo tỉ lệ."""
    a = np.asarray(Image.open(path).convert("L"), dtype=np.float32)
    h, w = a.shape

    def be_rong(y: int) -> tuple[float, float]:
        toi = np.where(a[y] < 128)[0]
        return (toi[0] / w, toi[-1] / w) if len(toi) else (0.0, 0.0)

    t0, t1 = be_rong(int(h * 0.12))
    d0, d1 = be_rong(int(h * 0.88))
    return t0, t1, d0, d1


def test_nan_hinh_thang_thanh_chu_nhat(ws):
    """Khung hình thang → sau khi nắn, hàng trên và hàng dưới rộng bằng nhau."""
    w, h = 400, 300
    thang = [(80, 20), (320, 20), (390, 280), (10, 280)]   # trên hẹp, dưới rộng
    sheet = them(ws, ke_o(w, h, thang))

    t0, t1, d0, d1 = goc_khung(sheet.dir(ws.id) / "current.png")
    assert (t1 - t0) < (d1 - d0) * 0.75, "ảnh mẫu phải thật sự là hình thang"

    workspace.perspective(
        ws, sheet, [(x / w, y / h) for x, y in thang]
    )
    t0, t1, d0, d1 = goc_khung(sheet.dir(ws.id) / "current.png")
    tren, duoi = t1 - t0, d1 - d0
    assert abs(tren - duoi) < 0.08, f"nắn xong vẫn lệch: trên {tren:.3f} dưới {duoi:.3f}"


def test_giu_nguyen_khi_bon_goc_la_ca_anh(ws):
    """Kéo 4 góc đúng bằng khung ảnh thì ảnh gần như không đổi."""
    sheet = them(ws, ke_o())
    truoc = np.asarray(Image.open(sheet.dir(ws.id) / "current.png").convert("L"), np.float32)
    workspace.perspective(ws, sheet, [(0, 0), (1, 0), (1, 1), (0, 1)])
    sau = np.asarray(Image.open(sheet.dir(ws.id) / "current.png").convert("L"), np.float32)
    assert float(np.abs(truoc - sau).mean()) < 2.0


def test_danh_dau_da_chinh_va_bat_quet_lai(ws):
    sheet = them(ws, ke_o())
    sheet.scanned = True
    workspace.perspective(ws, sheet, [(0.1, 0.05), (0.9, 0.05), (1, 1), (0, 1)])
    assert sheet.warped and sheet.edited()
    assert not sheet.scanned, "ảnh đổi rồi thì kết quả cũ không còn khớp"


def test_hoan_tac_duoc(ws):
    sheet = them(ws, ke_o())
    truoc = (sheet.dir(ws.id) / "current.png").read_bytes()
    workspace.perspective(ws, sheet, [(0.2, 0.1), (0.8, 0.1), (1, 1), (0, 1)])
    assert (sheet.dir(ws.id) / "current.png").read_bytes() != truoc
    workspace.undo(ws, sheet)
    assert (sheet.dir(ws.id) / "current.png").read_bytes() == truoc


def test_ve_anh_goc_xoa_ca_nan_phoi_canh(ws):
    sheet = them(ws, ke_o())
    workspace.perspective(ws, sheet, [(0.2, 0.1), (0.8, 0.1), (1, 1), (0, 1)])
    workspace.reset_sheet(ws, sheet)
    assert not sheet.warped and not sheet.edited()


@pytest.mark.parametrize(
    "quad",
    [
        [(0.45, 0), (0.55, 0), (0.55, 1), (0.45, 1)],     # bẹp ngang
        [(0, 0.45), (1, 0.45), (1, 0.55), (0, 0.55)],     # bẹp dọc
    ],
)
def test_tu_giac_bet_bi_tu_choi(ws, quad):
    """Kéo nhầm 4 góc chụm lại thì báo lỗi, không đẻ ra ảnh vô nghĩa."""
    sheet = them(ws, ke_o())
    with pytest.raises(ValueError, match="quá hẹp"):
        workspace.perspective(ws, sheet, quad)


# ── Điểm giữa cạnh: sổ không bẹt phẳng ───────────────────────────────

def test_diem_giua_dung_trung_diem_thi_khong_doi_gi(ws):
    """Để 4 điểm giữa đúng ở trung điểm = cạnh thẳng = y hệt phối cảnh thuần."""
    sheet_a = them(ws, ke_o())
    sheet_b = them(ws, ke_o())
    goc = [(0.1, 0.05), (0.9, 0.05), (0.95, 0.95), (0.05, 0.95)]
    giua = [
        ((goc[i][0] + goc[(i + 1) % 4][0]) / 2, (goc[i][1] + goc[(i + 1) % 4][1]) / 2)
        for i in range(4)
    ]
    workspace.perspective(ws, sheet_a, goc)
    workspace.perspective(ws, sheet_b, goc, giua)

    a = np.asarray(Image.open(sheet_a.dir(ws.id) / "current.png").convert("L"), np.float32)
    b = np.asarray(Image.open(sheet_b.dir(ws.id) / "current.png").convert("L"), np.float32)
    assert float(np.abs(a - b).mean()) < 3.0


def test_uon_thang_canh_cong_thanh_thang(ws):
    """Cạnh trên CONG (sổ cong sấp) → kéo điểm giữa lên là nắn thẳng lại."""
    w, h = 400, 300
    img = Image.new("RGB", (w, h), (250, 250, 250))
    dr = ImageDraw.Draw(img)
    # Mép trên của "trang" võng xuống giữa: vẽ bằng nhiều đoạn ngắn
    vong = 40
    truoc = None
    for i in range(41):
        u = i / 40
        x = 20 + u * (w - 40)
        y = 30 + vong * 4 * u * (1 - u)          # võng xuống ở giữa
        if truoc:
            dr.line([truoc, (x, y)], fill=(20, 20, 20), width=3)
        truoc = (x, y)
    sheet = them(ws, img)

    def do_vong(path) -> float:
        """Chênh lệch y của vệt đen giữa MÉP và GIỮA — 0 là đã thẳng."""
        a = np.asarray(Image.open(path).convert("L"), dtype=np.float32)
        hh, ww = a.shape

        def y_toi(x: int) -> float:
            toi = np.where(a[:, x] < 128)[0]
            return float(toi[0]) / hh if len(toi) else 0.0

        return abs(y_toi(int(ww * 0.5)) - y_toi(int(ww * 0.06)))

    truoc_vong = do_vong(sheet.dir(ws.id) / "current.png")
    assert truoc_vong > 0.08, "ảnh mẫu phải thật sự cong"

    goc = [(20 / w, 30 / h), ((w - 20) / w, 30 / h), (1.0, 1.0), (0.0, 1.0)]
    giua = [(0.5, (30 + vong) / h), (1.0, 0.5), (0.5, 1.0), (0.0, 0.5)]
    workspace.perspective(ws, sheet, goc, giua)

    sau_vong = do_vong(sheet.dir(ws.id) / "current.png")
    assert sau_vong < truoc_vong / 2, f"vẫn cong: {truoc_vong:.3f} → {sau_vong:.3f}"


def test_doi_dung_bon_diem_giua(ws):
    sheet = them(ws, ke_o())
    with pytest.raises(ValueError, match="điểm giữa"):
        workspace.perspective(ws, sheet, [(0, 0), (1, 0), (1, 1), (0, 1)], [(0.5, 0)])


def test_doi_dung_bon_goc(ws):
    sheet = them(ws, ke_o())
    with pytest.raises(ValueError, match="4 góc"):
        workspace.perspective(ws, sheet, [(0, 0), (1, 0), (1, 1)])


# ── Cờ «đã đọc» đi theo ẢNH, không theo thao tác ─────────────────────────

def _anh_chup() -> bytes:
    """Ảnh JPEG có thẻ EXIF hướng chụp + dpi, như ảnh điện thoại thật."""
    import io

    img = ke_o()
    exif = Image.Exif()
    exif[0x0112] = 6
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=90, exif=exif, dpi=(72, 72))
    return buf.getvalue()


@pytest.mark.parametrize("ten", ["anh.png", "anh.jpg"])
def test_xoay_di_xoay_ve_thi_van_la_da_doc(ws, ten):
    if ten.endswith("jpg"):
        sheet = workspace.add_upload(ws, ten, _anh_chup())[0]
    else:
        sheet = them(ws, ke_o())
    sheet.mark_scanned()
    workspace.rotate(ws, sheet, 90)
    assert not sheet.scanned, "đang nằm ngang thì chưa khớp với bảng"
    workspace.rotate(ws, sheet, 270)
    assert sheet.scanned, "về đúng ảnh đã đọc thì không bắt quét lại"
    workspace.adjust(ws, sheet, brightness=1.3)
    assert not sheet.scanned
    workspace.undo(ws, sheet)
    assert sheet.scanned


def test_ho_so_cu_chua_co_dau_anh(ws):
    """Hồ sơ lưu trước khi có `scanned_sha` vẫn được hưởng: cờ đã đọc = ảnh chưa đổi từ lúc đọc."""
    sheet = them(ws, ke_o())
    cu = workspace.Sheet(id="x", name="n", origin="o", sha256=sheet.sha256, scanned=True)
    assert cu.scanned_sha == sheet.sha256
    chua = workspace.Sheet(id="y", name="n", origin="o", sha256=sheet.sha256)
    chua.match_scanned()
    assert not chua.scanned, "chưa đọc lần nào thì không tự thành đã đọc"


def test_ban_app_cu_van_doc_duoc_ho_so_ban_moi_ghi(ws):
    """Lên bản mới rồi quay về bản cũ: mặt sổ không được có khoá lạ, và nhớ ảnh đã đọc qua lần khởi động lại."""
    sheet = them(ws, ke_o())
    sheet.mark_scanned()
    workspace.rotate(ws, sheet, 90)
    ws.save()
    meta = ws.dir() / "meta.json"
    raw = json.loads(meta.read_text(encoding="utf-8"))
    assert "scanned_sha" not in raw["sheets"][0]

    raw["sheets"][0]["khoa_cua_ban_sau_nay"] = 1
    meta.write_text(json.dumps(raw), encoding="utf-8")
    workspace._cache.clear()
    lai = workspace.load(ws.id)
    assert not lai.sheets[0].scanned
    workspace.rotate(lai, lai.sheets[0], 270)
    assert lai.sheets[0].scanned


def test_hoan_tac_nan_tra_ca_co_da_nan(ws):
    """Còn sót cờ `warped` thì lần quét sau gửi bản nén lại thay vì file gốc → trượt cache, mất tiền oan."""
    sheet = them(ws, ke_o())
    workspace.perspective(ws, sheet, [(0.2, 0.1), (0.8, 0.1), (1, 1), (0, 1)])
    workspace.undo(ws, sheet)
    assert not sheet.warped and not sheet.edited()
