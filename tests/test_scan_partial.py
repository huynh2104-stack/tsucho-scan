"""Một mặt sổ hỏng / người dùng bấm Dừng: phần đã đọc phải còn, hạn mức phải trả đúng (đợt 3, 12/2026).

Đi trọn đường API → job → kho kết quả. $0: người gọi model là hàm giả.
"""

import json
import threading
import time

import pytest

import extract
from api import auth, jobs, quota, results, workspace
from test_scan_estimate import _jpeg, _them_mat, client, model  # noqa: F401  (fixture dùng lại)


def _tra_loi(so_du: int) -> tuple[str, dict]:
    return json.dumps({"accounts": [{
        "bank": "福岡銀行", "rows": [{"n": "01", "d": "07-05-01", "m": "ア", "o": None, "i": so_du, "b": so_du}],
    }]}, ensure_ascii=False), {"input_tokens": 10, "output_tokens": 5}


@pytest.fixture
def ho_so(client, model, monkeypatch):  # noqa: F811
    """Tài khoản thường (có hạn mức) + hồ sơ 4 mặt a, b, c, d. Trả về hàm gắn model giả theo tên mặt."""
    monkeypatch.setenv("TSUCHO_SCAN_WORKERS", "1")
    monkeypatch.setenv("TSUCHO_TRIAL_SCAN_LIMIT", "10")
    auth.create_trial_user("chu", "1")
    client.post("/api/auth/trial", json={"id": "chu", "password": "1"})
    ws_id = client.post("/api/ws").json()["id"]
    anh = {k: _jpeg(30 + i) for i, k in enumerate("abcd")}
    for k, data in anh.items():
        _them_mat(ws_id, k, data)

    def gan(ham):
        def gia(model_name, prompt, files, on_progress=None):
            return ham(next(k for k, d in anh.items() if d == files[0][1]))
        monkeypatch.setattr(extract, "_call_gemini", gia)

    return ws_id, gan


def _cho(job_id, giay=10):
    het = time.monotonic() + giay
    while time.monotonic() < het:
        j = jobs.get(job_id)
        if j._closed:
            return j
        time.sleep(0.01)
    raise AssertionError("job không kết thúc")


def _quet(client, ws_id, ids="abcd", **them):  # noqa: F811
    r = client.post(f"/api/ws/{ws_id}/scan", json={"sheet_ids": list(ids), **them})
    assert r.status_code == 200, r.text
    return r.json()["id"]


def _da_dung() -> int:
    return quota.used(auth.get_trial("chu")[0].id)


def _so_du(ws_id) -> dict:
    return {sid: [tx["balance"] for b in r["blocks"] for tx in b["rows"]] for sid, r in results.load_all(ws_id).items()}


def test_mot_mat_hong_ba_mat_kia_van_luu(client, ho_so):  # noqa: F811
    ws_id, gan = ho_so
    gan(lambda k: ("{hỏng", {"input_tokens": 1, "output_tokens": 1}) if k == "b" else _tra_loi(100 + ord(k)))
    j = _cho(_quet(client, ws_id))
    assert j.status == "done"
    assert _so_du(ws_id) == {k: [100 + ord(k)] for k in "acd"}, "mặt hỏng không được ghi kết quả rỗng"
    cuoi = j._log[-1]
    assert cuoi["stage"] == "finished" and not cuoi["cancelled"]
    assert [(f["sheet_id"], f["code"]) for f in cuoi["failed"]] == [("b", "bad_answer")]
    assert client.get(f"/api/jobs/{j.id}").json()["failed"][0]["sheet_id"] == "b"
    # Mặt b chưa hề quét được → không được coi là "đã quét"
    co = {s.id: s.scanned for s in workspace.load(ws_id).sheets}
    assert co == {"a": True, "b": False, "c": True, "d": True}


def test_quet_lai_ma_hong_thi_giu_ket_qua_cu(client, ho_so):  # noqa: F811
    """Người dùng đã soát mặt b, quét lại thì dịch vụ sập: công soát cũ phải còn nguyên."""
    ws_id, gan = ho_so
    gan(lambda k: _tra_loi(100 + ord(k)))
    _cho(_quet(client, ws_id))

    def hong(k):
        if k == "b":
            raise extract.ExtractError("lạ", kind="api")
        return _tra_loi(1)

    gan(hong)
    _cho(_quet(client, ws_id, "ab", no_cache=True))
    assert _so_du(ws_id)["b"] == [100 + ord("b")] and _so_du(ws_id)["a"] == [1]
    assert next(s for s in workspace.load(ws_id).sheets if s.id == "b").scanned, "kết quả cũ vẫn khớp ảnh"


def test_mat_hong_noi_ten_nguoi_dung_thay(client, ho_so):  # noqa: F811
    ws_id, gan = ho_so
    next(s for s in workspace.load(ws_id).sheets if s.id == "c").name = "2月の通帳"

    def hong(k):
        if k == "c":
            raise extract.ExtractError("'source.jpg' hỏng", kind="api")
        return _tra_loi(5)

    gan(hong)
    f = _cho(_quet(client, ws_id)).failed[0]
    assert f["sheet"] == "2月の通帳" and "source.jpg" not in f["message"]


def test_dung_giu_mat_da_doc_va_hoan_luot_chua_dung(client, ho_so):  # noqa: F811
    ws_id, gan = ho_so
    dang_doc, tiep = threading.Event(), threading.Event()

    def cham(k):
        if k == "b":
            dang_doc.set()
            assert tiep.wait(5)
        return _tra_loi(100 + ord(k))

    gan(cham)
    jid = _quet(client, ws_id)
    assert dang_doc.wait(5)
    assert _da_dung() == 4                                   # giữ chỗ cho cả 4 mặt ngay từ đầu
    r = client.post(f"/api/jobs/{jid}/cancel")
    assert r.status_code == 200 and r.json()["stopping"] is True
    tiep.set()
    j = _cho(jid)
    assert j.status == "done" and j._log[-1]["cancelled"] is True and j._log[-1]["failed"] == []
    assert set(_so_du(ws_id)) == {"a", "b"}, "mặt b đang đọc dở đã trả tiền rồi nên phải giữ"
    assert _da_dung() == 2, "hai mặt chưa đọc phải được hoàn lượt"
    assert {s.id: s.scanned for s in workspace.load(ws_id).sheets} == {"a": True, "b": True, "c": False, "d": False}


def test_dung_truoc_khi_doc_mat_nao(client, ho_so, monkeypatch):  # noqa: F811
    ws_id, gan = ho_so
    gan(lambda k: pytest.fail("không được gọi model"))
    goc = jobs.start
    monkeypatch.setattr(jobs, "start", lambda job, use_cache=True: (jobs.cancel(job), goc(job, use_cache)))
    j = _cho(_quet(client, ws_id))
    assert j.status == "done" and j.error is None
    assert j._log[-1]["stage"] == "finished" and j._log[-1]["cancelled"] is True
    assert _so_du(ws_id) == {} and _da_dung() == 0


def test_dich_vu_tu_choi_thi_hoan_het_luot(client, ho_so):  # noqa: F811
    """Tài khoản Gemini của máy chủ hết tiền: không phải lỗi của khách, không được trừ lượt của họ."""
    ws_id, gan = ho_so

    def het_tien(k):
        raise extract.ExtractError("hết tiền", kind="credit")

    gan(het_tien)
    j = _cho(_quet(client, ws_id))
    assert j.status == "error" and j.error_code == "credit"
    assert _da_dung() == 0


def test_hai_mat_giong_nhau_chi_tru_mot_luot(client, ho_so):  # noqa: F811
    ws_id, gan = ho_so
    gan(lambda k: _tra_loi(9))
    _them_mat(ws_id, "a2", _jpeg(30))                        # cùng byte với mặt a
    j = _cho(_quet(client, ws_id, ["a", "a2"]))
    assert j.status == "done" and _da_dung() == 1


def test_nguoi_khac_khong_dung_duoc(client, ho_so):  # noqa: F811
    ws_id, gan = ho_so
    cho = threading.Event()
    gan(lambda k: (cho.wait(5), _tra_loi(1))[1])
    jid = _quet(client, ws_id, "a")
    client.post("/api/auth/logout")
    assert client.post(f"/api/jobs/{jid}/cancel").status_code == 401
    auth.create_trial_user("ke-la", "1")
    client.post("/api/auth/trial", json={"id": "ke-la", "password": "1"})
    assert client.post(f"/api/jobs/{jid}/cancel").status_code == 404
    cho.set()
    assert _cho(jid)._log[-1]["cancelled"] is False


def test_xoa_ho_so_dang_quet_thi_ngung_goi_model(client, ho_so):  # noqa: F811
    ws_id, gan = ho_so
    dang_doc, tiep, goi = threading.Event(), threading.Event(), []

    def cham(k):
        goi.append(k)
        dang_doc.set()
        assert tiep.wait(5)
        return _tra_loi(1)

    gan(cham)
    jid = _quet(client, ws_id)
    assert dang_doc.wait(5)
    assert client.delete(f"/api/ws/{ws_id}").status_code == 200
    tiep.set()
    _cho(jid)
    assert goi == ["a"] and not (workspace.WS_DIR / ws_id).exists()


def test_job_cu_duoc_don_khoi_bo_nho(monkeypatch):
    """Máy chủ laptop chạy hàng tháng không tắt: kết quả đã lưu ra đĩa thì đừng giữ mãi trong RAM."""
    monkeypatch.setattr(jobs, "_jobs", {})
    cu = jobs.create("w", ["s"], ["p"])
    cu._closed, cu.status, cu.closed_at = True, "done", time.time() - jobs.KEEP_S - 1
    chay = jobs.create("w", ["s"], ["p"])
    chay.created_at = 0                                      # cũ nhưng CHƯA xong thì không được dọn
    moi = jobs.create("w", ["s"], ["p"])
    assert jobs.get(cu.id) is None and jobs.get(chay.id) is chay and jobs.get(moi.id) is moi
