"""Đường gọi Claude (extract._call_claude) theo API hiện hành — client giả, $0.

Luật lấy từ tài liệu Anthropic tra ngày 23/12/2026:
- claude-sonnet-5-5 / 5-6, opus-5-5 / 5-6: `thinking: disabled` bị trả 400; chỉnh độ sâu bằng `effort`.
- claude-haiku-4-5: không có `effort` (gửi là lỗi).
- Đầu ra có cấu trúc: mọi object phải `additionalProperties: false`; tối đa 16 trường kiểu hợp (["string","null"]).
"""

import json
from types import SimpleNamespace as N

import pytest

import core
import extract
from extract import ExtractError


class _ClaudeGia:
    def __init__(self, **tra_loi):
        self.goi = []
        self.tra_loi = {"stop_reason": "end_turn", "text": '{"accounts": []}', **tra_loi}

    def __call__(self, **kw):
        self.khoi_tao = kw
        self.messages = self
        return self

    def stream(self, **kw):
        self.goi.append(kw)
        return self

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def get_final_message(self):
        t = self.tra_loi
        return N(stop_reason=t["stop_reason"], stop_details=None,
                 content=[N(type="thinking", thinking=""), N(type="text", text=t["text"])],
                 usage=N(input_tokens=10, output_tokens=5, cache_creation_input_tokens=t.get("ghi", 0),
                         cache_read_input_tokens=t.get("doc", 0)))


@pytest.fixture
def claude(monkeypatch):
    def dat(**tra_loi):
        c = _ClaudeGia(**tra_loi)
        monkeypatch.setattr(extract.anthropic, "Anthropic", c)
        return c
    return dat


def _goi(model="claude-haiku-5-5"):
    return extract._call_claude(model, "PROMPT", [("image/jpeg", b"x")])


@pytest.mark.parametrize("model,thinking,effort", [
    ("claude-haiku-5-5", None, "low"),
    ("claude-sonnet-5-6", None, "low"),
    ("claude-sonnet-5-5", None, "low"),
    ("claude-opus-5-6", None, "low"),
    ("claude-sonnet-5", {"type": "disabled"}, None),     # giữ nguyên cách gọi đã đo trong README
    ("claude-haiku-4-5", None, None),
])
def test_tham_so_theo_tung_model(claude, model, thinking, effort):
    c = claude()
    _goi(model)
    kw = c.goi[0]
    assert kw.get("thinking") == thinking
    assert kw["output_config"].get("effort") == effort
    assert not {"temperature", "top_p", "top_k"} & set(kw)


def test_effort_chinh_duoc_qua_bien_moi_truong(claude, monkeypatch):
    monkeypatch.setenv("EXTRACT_EFFORT", "medium")
    c = claude()
    _goi()
    assert c.goi[0]["output_config"]["effort"] == "medium"


def _moi_object(schema):
    if isinstance(schema, dict):
        if schema.get("type") == "object":
            yield schema
        for v in schema.values():
            yield from _moi_object(v)


def test_schema_hop_le_voi_luat_cua_claude(claude):
    c = claude()
    _goi()
    fmt = c.goi[0]["output_config"]["format"]
    assert fmt["type"] == "json_schema"
    schema = fmt["schema"]
    assert "nullable" not in json.dumps(schema), "nullable là của OpenAPI: Claude 5.6 trả 400"
    hop = thieu = 0
    for o in _moi_object(schema):
        assert o["additionalProperties"] is False
        hop += sum(isinstance(p.get("type"), list) for p in o["properties"].values())
        thieu += len(set(o["properties"]) - set(o["required"]))
    assert hop <= 16 and thieu <= 24, (hop, thieu)
    dong = schema["properties"]["accounts"]["items"]["properties"]["rows"]["items"]["properties"]
    assert list(dong) == list("ndkmxtoib") + ["L", "note"], "đúng các trường mà parse_model_output đọc"


def test_tra_loi_theo_schema_doc_duoc(claude):
    dong = {"n": "01", "d": "07-05-01", "k": None, "m": "ア", "x": None, "t": None, "o": None, "i": 5, "b": 5, "L": False, "note": None}
    claude(text=json.dumps({"accounts": [{"bank": "福岡銀行", "store_no": None, "account_no": None, "holder": None, "rows": [dong]}]}))
    acc = extract.parse_model_output(_goi()[0])["accounts"][0]
    assert acc["bank_name"] == "福岡銀行" and acc["transactions"][0]["amount_in"] == 5
    assert acc["transactions"][0]["confidence"] == "high"
    claude(text='{"accounts": [], "error": "not_bankbook", "message": "x"}')
    assert extract.parse_model_output(_goi()[0])["error"] == "not_bankbook"


@pytest.mark.parametrize("stop,kind", [
    ("max_tokens", "too_long"), ("refusal", "api"), ("schema_enforcement_failed", "bad_answer"),
])
def test_dung_bat_thuong_la_loi_rieng_trang_do(claude, stop, kind):
    claude(stop_reason=stop, text="")
    with pytest.raises(ExtractError) as e:
        _goi()
    assert e.value.kind == kind and kind not in extract.SERVICE_KINDS


def test_prompt_duoc_cache_va_tinh_tien_dung(claude):
    """Prompt chính dài và giống hệt nhau ở mọi trang: từ trang thứ hai chỉ trả 10% giá phần đó."""
    c = claude(ghi=1000, doc=8000)
    _, usage = _goi()
    assert c.goi[0]["system"] == [{"type": "text", "text": "PROMPT", "cache_control": {"type": "ephemeral"}}]
    assert usage == {"input_tokens": 10, "output_tokens": 5, "cache_write_tokens": 1000, "cache_read_tokens": 8000}
    # haiku-5-5: 0,10 vào / 0,50 ra; ghi cache 1,25×; đọc cache 0,1×
    assert core.estimate_cost("claude-haiku-5-5", usage) == pytest.approx(
        (10 * 0.10 + 5 * 0.50 + 1000 * 0.125 + 8000 * 0.01) / 1e6)


def _loi(cls, status, msg="x"):
    import httpx2

    req = httpx2.Request("POST", "https://api.anthropic.com/v1/messages")
    return cls(msg, response=httpx2.Response(status, request=req), body={"error": {"message": msg}})


@pytest.mark.parametrize("loi,kind", [
    (lambda a: _loi(a.AuthenticationError, 401), "auth"),
    (lambda a: _loi(a.PermissionDeniedError, 403), "auth"),
    (lambda a: _loi(a.BadRequestError, 400, "Your credit balance is too low to access the Anthropic API."), "credit"),
    (lambda a: _loi(a.RateLimitError, 429), "rate_limit"),
    (lambda a: _loi(a.InternalServerError, 529, "overloaded"), "busy"),
    (lambda a: _loi(a.BadRequestError, 400, "image too large"), "api"),
])
def test_ma_loi(claude, monkeypatch, loi, kind):
    c = claude()
    e0 = loi(extract.anthropic)

    def hong(**kw):
        raise e0

    monkeypatch.setattr(c, "stream", hong, raising=False)
    with pytest.raises(ExtractError) as e:
        _goi()
    assert e.value.kind == kind


def test_co_gioi_han_thoi_gian_cho(claude):
    c = claude()
    _goi()
    assert c.khoi_tao["timeout"] == extract._model_timeout_s() == 120
