"""Trích xuất giao dịch từ ảnh/PDF sổ ngân hàng Nhật bằng Claude API (vision)."""

import base64
import hashlib
import io
import json
import logging
import os
import re
import tempfile
import threading
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

import anthropic
from dotenv import load_dotenv
from PIL import Image

# Model mặc định. Đổi bằng EXTRACT_MODEL trong .env:
#   gemini-*  → gọi Google Gemini API (cần GEMINI_API_KEY, có bậc miễn phí)
#   claude-*  → gọi Anthropic API (cần ANTHROPIC_API_KEY)
# (gemini-2.5-flash ngừng 01/12/2026: Google lặng lẽ chuyển yêu cầu sang gemini-3.5-flash-lite, model app CHƯA đo)
DEFAULT_MODEL = "gemini-3.1-flash-lite"
# Model đã ngừng → model thực sự trả lời. Chỉ để cảnh báo trong nhật ký; không tự đổi cấu hình của người vận hành
# (cache cũ gắn với tên model cũ vẫn dùng được, $0).
RETIRED_MODELS = {
    "gemini-2.5-flash": "gemini-3.5-flash-lite",
    "gemini-2.5-pro": "gemini-3.8-flash",
}
PROMPT_PATH = Path(__file__).parent / "prompts" / "extract_prompt.txt"
# Cache kết quả theo nội dung file: chạy lại cùng ảnh = không gọi API = $0
CACHE_DIR = Path(__file__).parent / ".cache"
# Tăng số này mỗi khi đổi tham số gọi API (schema, độ phân giải...) để cache cũ hết hạn
_CACHE_VERSION = "10"
# Ảnh sổ MẪU đi kèm app + câu trả lời mô hình đã đọc sẵn cho từng ảnh (xem samples/make_seeds.py).
# Quét đúng ảnh mẫu nguyên vẹn thì dùng câu trả lời này: $0, không tốn lượt, chạy cả khi hết hạn mức.
SAMPLE_DIR = Path(__file__).parent / "samples"
# Dừng một chút mỗi trang mẫu để người xem kịp thấy hiệu ứng "đang quét" (đọc sẵn thì xong tức thì)
SAMPLE_DELAY_S = float(os.environ.get("TSUCHO_SAMPLE_DELAY", "1.5"))
_sample_index: dict[str, dict] | None = None

# Giới hạn dung lượng (API: ảnh ~5MB, PDF ~32MB)
MAX_IMAGE_MB = 5
MAX_PDF_MB = 32

log = logging.getLogger("tsucho.extract")


def _env_int(name: str, default: int, low: int, high: int) -> int:
    """Số nguyên từ biến môi trường, kẹp trong [low, high]; gõ sai thì dùng mặc định."""
    try:
        return min(high, max(low, int(os.environ.get(name, default))))
    except ValueError:
        return default


def _scan_workers() -> int:
    """Số trang đọc cùng lúc trong MỘT lần quét. Bậc miễn phí hay bị 429 thì đặt TSUCHO_SCAN_WORKERS=1."""
    return _env_int("TSUCHO_SCAN_WORKERS", 3, 1, 8)


def _model_timeout_s() -> int:
    """Chờ một trang tối đa bao lâu. Bình thường ~10 giây; không giới hạn thì Gemini treo là "đang quét" mãi mãi."""
    return _env_int("TSUCHO_MODEL_TIMEOUT", 120, 10, 600)


# Trần số lời gọi model đồng thời của CẢ máy chủ: nhiều người quét cùng lúc cũng không dồn quá mức vào API.
# Tạo ở lần dùng đầu tiên, không phải lúc import: khi đó .env mới được nạp (xem _resolve_model).
_model_slots: threading.BoundedSemaphore | None = None
_slots_lock = threading.Lock()


def _slots() -> threading.BoundedSemaphore:
    global _model_slots
    with _slots_lock:
        if _model_slots is None:
            _model_slots = threading.BoundedSemaphore(_env_int("TSUCHO_MAX_MODEL_CALLS", 6, 1, 32))
        return _model_slots

# Lỗi của DỊCH VỤ chứ không phải của trang đang đọc: trang sau chắc chắn hỏng y hệt nên ngừng gọi tiếp ngay,
# thay vì bắt người dùng chờ từng trang thất bại.
SERVICE_KINDS = frozenset({"auth", "credit", "quota_day", "rate_limit", "busy", "network"})


class ExtractError(Exception):
    """Lỗi trích xuất — message đã thân thiện, in thẳng cho người dùng.

    Mang thêm `kind` (mã lỗi) để tầng web dịch sang tiếng của người đang xem;
    `info` chứa các con số cần ghép vào câu đã dịch (cỡ file, giới hạn...).
    """

    def __init__(self, message: str, *, kind: str = "", label: str = "",
                 reason: str = "", info: dict | None = None):
        super().__init__(message)
        self.kind = kind
        self.label = label
        self.reason = reason
        self.info = info or {}


class PageSkipped(ExtractError):
    """Riêng 1 trang không dùng được (bìa sổ, trang trắng, quá mờ).

    Khi chạy nhiều trang thì bỏ qua trang đó và đi tiếp, không làm hỏng cả lần
    chạy — PDF sổ ngân hàng gần như luôn có trang bìa và trang giải thích.

    Mang theo `kind` và `label` để tầng trên (api/jobs.py) viết lại câu thông
    báo bằng TÊN MẶT SỔ người dùng đang thấy. `reason` là lời model giải thích,
    thường bằng tiếng Anh — **không ghép vào message**, chỉ giữ để ghi log.
    """


class ScanCancelled(ExtractError):
    """Người dùng bấm Dừng trước khi đọc xong trang nào."""


# Luồng đang đọc trang nào thì giữ ở đây hàm hỏi "người dùng đã bấm Dừng chưa". Để theo luồng thay vì thêm tham số:
# hàm gọi model có chữ ký cố định (model, prompt, files, on_progress) mà test và make_seeds.py đang thay thế.
_ctx = threading.local()


def _check_stop() -> None:
    stop = getattr(_ctx, "stop", None)
    if stop is not None and stop():
        raise ScanCancelled("Đã dừng quét.", kind="cancelled")


def _wait(seconds: float) -> None:
    """Chờ rồi thử lại, nhưng bấm Dừng thì thoát ngay chứ không ngồi hết 60 giây."""
    end = time.monotonic() + seconds
    while (left := end - time.monotonic()) > 0:
        _check_stop()
        time.sleep(min(0.25, left))
    _check_stop()


def _emit(on_progress, stage: str, message: str, **extra) -> None:
    """Báo tiến độ cho phía gọi. CLI in ra màn hình, web đẩy vào thanh tiến độ.

    Module này KHÔNG được print: nó phải chạy được cả trong tiến trình nền của
    web, nơi stdout không ai đọc.
    """
    if on_progress is None:
        return
    on_progress({"stage": stage, "message": message, **extra})


def _load_system_prompt() -> str:
    return PROMPT_PATH.read_text(encoding="utf-8")


def _detect_media_type(data: bytes) -> str | None:
    """Nhận diện định dạng thật từ nội dung file (không tin đuôi file)."""
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:5] == b"%PDF-":
        return "application/pdf"
    return None


def _rotate_image(data: bytes, degrees_cw: int) -> bytes:
    """Xoay ảnh theo chiều kim đồng hồ, trả về bytes JPEG."""
    img = Image.open(io.BytesIO(data))
    rotated = img.rotate(-degrees_cw, expand=True).convert("RGB")
    buf = io.BytesIO()
    rotated.save(buf, format="JPEG", quality=90)
    return buf.getvalue()


def _split_pdf_pages(data: bytes, rotate: int = 0) -> list[bytes]:
    """Tách PDF nhiều trang thành danh sách PDF 1 trang (xoay nếu cần).

    Gửi cả tập nhiều trang trong 1 lần gọi làm model trả lời quá dài rồi bị cắt
    giữa chừng (MAX_TOKENS). Tách trang còn cho phép cache theo từng trang.
    PDF 1 trang không xoay thì giữ nguyên bytes gốc (cache cũ vẫn dùng được).
    """
    try:
        from pypdf import PdfReader, PdfWriter
    except ImportError as e:
        raise ExtractError(
            "Chưa cài thư viện đọc PDF. Chạy: python -m pip install pypdf"
        ) from e

    reader = PdfReader(io.BytesIO(data))
    if len(reader.pages) <= 1 and not rotate:
        return [data]

    pages = []
    for page in reader.pages:
        if rotate:
            page.rotate(rotate)   # bản scan bị lật ngược/nằm ngang
        writer = PdfWriter()
        writer.add_page(page)
        buf = io.BytesIO()
        writer.write(buf)
        pages.append(buf.getvalue())
    return pages


def _prepare_units(path: Path, rotate: int = 0) -> list[tuple[str, str, bytes]]:
    """Đọc file → danh sách đơn vị gọi API: (nhãn, media_type, bytes).

    Ảnh → 1 đơn vị. PDF nhiều trang → mỗi trang 1 đơn vị (xem _split_pdf_pages).
    """
    data = path.read_bytes()
    media_type = _detect_media_type(data)
    if media_type is None:
        raise ExtractError(
            f"Không nhận diện được định dạng của '{path.name}'. "
            "Hãy dùng ảnh JPG/PNG/WebP hoặc file PDF."
        )

    if media_type == "application/pdf":
        pages = _split_pdf_pages(data, rotate)
        units = [
            (path.name if len(pages) == 1 else f"{path.name} (trang {i + 1})",
             media_type, page)
            for i, page in enumerate(pages)
        ]
    else:
        if rotate:
            data = _rotate_image(data, rotate)
            media_type = "image/jpeg"
        units = [(path.name, media_type, data)]

    for label, mtype, blob in units:
        size_mb = len(blob) / (1024 * 1024)
        limit = MAX_PDF_MB if mtype == "application/pdf" else MAX_IMAGE_MB
        if size_mb > limit:
            raise ExtractError(
                f"'{label}' quá lớn ({size_mb:.1f}MB, giới hạn {limit}MB). "
                "Hãy giảm kích thước ảnh hoặc chia nhỏ PDF.",
                kind="too_large", label=label,
                info={"size_mb": round(size_mb, 1), "limit_mb": limit},
            )
    return units


def _parse_json(text: str) -> dict:
    """Lấy JSON từ câu trả lời của model (bỏ markdown fence nếu có)."""
    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end == -1:
        raise ExtractError(
            "Model không trả về JSON hợp lệ. Hãy thử lại hoặc dùng ảnh rõ nét hơn.", kind="bad_answer"
        )
    try:
        return json.loads(text[start : end + 1])
    except json.JSONDecodeError as e:
        raise ExtractError(f"JSON trả về bị lỗi ({e}). Hãy thử lại.", kind="bad_answer") from e


def _clean_extra(value) -> tuple[str | None, str | None]:
    """Làm sạch trường x → (備考, mã 取扱店 nếu x thuần là mã).

    KHÔNG cắt số bên trong text (bài học: "ﾃ 055" từng bị cắt mất "055");
    chỉ khi x thuần là 2-3 chữ số (709/720) mới coi là mã 取扱店 đi lạc.
    """
    if not value:
        return None, None
    s = str(value).strip()
    if re.fullmatch(r"\d{2,3}", s):
        return None, s
    return (s or None), None


def _clean_str(value) -> str | None:
    """Chuỗi sạch hoặc None (model đôi khi trả chuỗi "null")."""
    if value is None:
        return None
    s = str(value).strip()
    return None if not s or s.lower() in ("null", "none") else s


def _to_int(value) -> int | None:
    """Chuyển giá trị model trả về thành int (chấp nhận "95,200", "*110"...)."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return int(value)
    s = str(value).strip().strip("※*¥, ").replace(",", "")
    if not s:
        return None
    try:
        return int(s)
    except ValueError:
        return None


def parse_model_output(text: str) -> dict:
    """Chuyển output dạng nén của model thành cấu trúc chuẩn.

    Trả về {"accounts": [{"bank_name": ..., "transactions": [...]}]}
    hoặc {"error": ..., "message": ...} nếu model tự báo lỗi.
    """
    data = _parse_json(text)
    if data.get("error"):  # schema có thể chèn "error": null → chỉ nhận khi có giá trị
        return data

    accounts = []
    for acc in data.get("accounts") or []:
        transactions = []
        for row in acc.get("rows", []):
            # 2 định dạng: mảng theo vị trí (Claude) hoặc object có tên trường (Gemini)
            extra = kind = store = note = row_no = None
            if isinstance(row, dict):
                row_no = _to_int(row.get("n"))
                date_raw = row.get("d") or row.get("date")
                desc = row.get("m") or row.get("desc")
                out = row.get("o", row.get("out"))
                amount_in = row.get("i", row.get("in"))
                bal = row.get("b", row.get("bal"))
                kind = _clean_str(row.get("k"))
                extra = row.get("x")
                store = _clean_str(row.get("t"))
                note = _clean_str(row.get("note"))
                flag = row.get("L")
            elif isinstance(row, list) and len(row) >= 5:
                date_raw, desc, out, amount_in, bal = row[:5]
                flag = row[5] if len(row) > 5 else None
            else:
                continue  # bỏ dòng sai định dạng thay vì crash
            is_note = bool(note)
            extra_clean, stray_store = _clean_extra(extra)
            transactions.append({
                "row_no": row_no,                  # số thứ tự dòng in trên sổ (01..24)
                "date_raw": str(date_raw or ""),
                "kind": kind,                      # 区分: 200/100/振込/CDカード...
                "description": note if is_note else str(desc or ""),
                "amount_out": _to_int(out),
                "amount_in": _to_int(amount_in),
                "balance": _to_int(bal),
                # 備考: text in ở cột tiền (テ055, (282)...) — không phải số tiền
                "extra_text": extra_clean,
                "store_code": store or stray_store,  # 取扱店: 709/720...
                "is_note": is_note,                # dòng ghi chú, không phải giao dịch
                "confidence": "low" if flag in ("L", True) else "high",
            })
        bank = _clean_str(acc.get("bank"))
        accounts.append({
            "bank_name": bank,
            "store_no": _clean_str(acc.get("store_no")),
            "account_no": _clean_str(acc.get("account_no")),
            "holder": _clean_str(acc.get("holder")),
            "transactions": transactions,
        })
    return {"accounts": accounts}


def _nullable(kind: str) -> dict:
    return {"type": [kind, "null"]}


def _closed(properties: dict, required: list[str]) -> dict:
    return {"type": "object", "properties": properties, "required": required, "additionalProperties": False}


# Cùng các trường với _GEMINI_SCHEMA nhưng viết theo luật của Claude: object phải đóng, không có `nullable`, và tối đa
# 16 trường kiểu hợp (đang dùng 14). Mọi trường đều BẮT BUỘC (không có thì null): để tuỳ chọn thì model được phép
# bỏ qua cả khi trên ảnh có chữ. `error` đứng SAU `accounts` vì model viết đúng theo thứ tự khai báo.
_CLAUDE_ROW = {
    "n": _nullable("string"), "d": _nullable("string"), "k": _nullable("string"), "m": _nullable("string"),
    "x": _nullable("string"), "t": _nullable("string"),
    "o": _nullable("integer"), "i": _nullable("integer"), "b": _nullable("integer"),
    "L": {"type": "boolean"}, "note": _nullable("string"),
}
_CLAUDE_ACCOUNT = {
    "bank": _nullable("string"), "store_no": _nullable("string"),
    "account_no": _nullable("string"), "holder": _nullable("string"),
    "rows": {"type": "array", "items": _closed(_CLAUDE_ROW, list(_CLAUDE_ROW))},
}
_CLAUDE_SCHEMA = _closed({
    "accounts": {"type": "array", "items": _closed(_CLAUDE_ACCOUNT, list(_CLAUDE_ACCOUNT))},
    "error": {"type": "string", "enum": ["not_bankbook", "unreadable"]},
    "message": {"type": "string"},
}, ["accounts"])


def _claude_options(model: str) -> dict:
    """Tham số riêng của từng đời model. Gửi sai là API trả 400, không phải chỉ chạy kém."""
    config: dict = {"format": {"type": "json_schema", "schema": _CLAUDE_SCHEMA}}
    if model.startswith("claude-haiku-4-5"):
        return {"output_config": config}                      # đời này chưa có `effort`
    if model == "claude-sonnet-5":
        # Mặc định bật thinking → tắt để nhanh và không tốn token suy nghĩ (cách gọi đã đo trong README)
        return {"output_config": config, "thinking": {"type": "disabled"}}
    # Từ đời 5.5 không tắt thinking được nữa; chép chữ từ ảnh không cần nghĩ sâu nên để mức thấp
    config["effort"] = os.environ.get("EXTRACT_EFFORT") or "low"
    return {"output_config": config}


def _call_claude(model: str, prompt: str, files: list[tuple[str, bytes]],
                 on_progress=None) -> tuple[str, dict]:
    """Gọi Anthropic API → (text trả lời, usage). files = [(media_type, bytes), ...]"""
    blocks = []
    for media_type, data in files:
        source = {
            "type": "base64",
            "media_type": media_type,
            "data": base64.standard_b64encode(data).decode("utf-8"),
        }
        block_type = "document" if media_type == "application/pdf" else "image"
        blocks.append({"type": block_type, "source": source})
    # SDK tự thử lại khi quá tải / rớt mạng (tôn trọng retry-after), nên không cần vòng lặp chờ như bên Gemini
    client = anthropic.Anthropic(timeout=_model_timeout_s(), max_retries=4)

    try:
        # Streaming để tránh timeout khi PDF nhiều trang / nhiều giao dịch
        with client.messages.stream(
            model=model,
            max_tokens=32000,
            # Prompt dài và giống hệt nhau ở mọi trang → cache: từ trang thứ hai chỉ trả 5–10% giá phần này
            system=[{"type": "text", "text": prompt, "cache_control": {"type": "ephemeral"}}],
            messages=[
                {
                    "role": "user",
                    "content": blocks + [
                        {"type": "text", "text": "この通帳の取引明細を抽出してください。"},
                    ],
                }
            ],
            **_claude_options(model),
        ) as stream:
            response = stream.get_final_message()
    except (anthropic.AuthenticationError, anthropic.PermissionDeniedError) as e:
        raise ExtractError("API key không hợp lệ. Kiểm tra lại file .env.", kind="auth") from e
    except anthropic.RateLimitError as e:
        raise ExtractError("API đang bị giới hạn tốc độ. Chờ 1 phút rồi thử lại.", kind="rate_limit") from e
    except anthropic.APIStatusError as e:
        if "credit balance is too low" in str(e):
            raise ExtractError(
                "Tài khoản Anthropic đã hết tiền. Nạp thêm ở https://platform.claude.com rồi quét lại.", kind="credit"
            ) from e
        kind = "busy" if e.status_code >= 500 else "api"
        raise ExtractError(f"Lỗi API ({e.status_code}): {e.message}", kind=kind) from e
    except anthropic.APIConnectionError as e:
        raise ExtractError("Không kết nối được API. Kiểm tra mạng internet.", kind="network") from e

    if response.stop_reason == "max_tokens":
        raise ExtractError(
            "Kết quả quá dài, bị cắt giữa chừng. Hãy chia PDF thành các phần nhỏ hơn.", kind="too_long"
        )
    if response.stop_reason == "refusal":
        raise ExtractError("Model từ chối đọc trang này.", kind="api")
    if response.stop_reason != "end_turn":           # vd. schema_enforcement_failed: gửi lại có thể được
        raise ExtractError(f"Model dừng bất thường ({response.stop_reason}). Hãy thử lại.", kind="bad_answer")

    text = "".join(b.text for b in response.content if b.type == "text")
    um = response.usage
    usage = {
        "input_tokens": um.input_tokens,                 # KHÔNG gồm phần cache bên dưới
        "output_tokens": um.output_tokens,
        "cache_write_tokens": um.cache_creation_input_tokens or 0,
        "cache_read_tokens": um.cache_read_input_tokens or 0,
    }
    return text, usage


# Schema ép Gemini trả JSON đúng cấu trúc (constrained decoding):
# không thể hỏng JSON, không thể lẫn ô giữa các trường.
# Trường theo bố cục sổ (đã được user duyệt qua Claude Cowork):
# n=số thứ tự dòng in ở lề trái (01..24) — dùng để phát hiện dòng bị bỏ sót,
# d=日付, k=区分 (200/100/振込/CDカード...), m=摘要 (tên đối tác, KHÔNG chứa số),
# x=備考 (テ055, (282)...), t=取扱店 (709/720...), o=出金, i=入金, b=残高,
# L=số mờ, note=dòng ghi chú không phải giao dịch (繰越, 未記帳...)
_GEMINI_SCHEMA = {
    "type": "object",
    "properties": {
        "error": {"type": "string", "nullable": True},
        "message": {"type": "string", "nullable": True},
        "accounts": {
            "type": "array",
            "nullable": True,
            "items": {
                "type": "object",
                "properties": {
                    "bank": {"type": "string", "nullable": True},
                    "store_no": {"type": "string", "nullable": True},
                    "account_no": {"type": "string", "nullable": True},
                    "holder": {"type": "string", "nullable": True},
                    "rows": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "n": {"type": "string", "nullable": True},
                                "d": {"type": "string", "nullable": True},
                                "k": {"type": "string", "nullable": True},
                                "m": {"type": "string", "nullable": True},
                                "x": {"type": "string", "nullable": True},
                                "t": {"type": "string", "nullable": True},
                                "o": {"type": "integer", "nullable": True},
                                "i": {"type": "integer", "nullable": True},
                                "b": {"type": "integer", "nullable": True},
                                "L": {"type": "boolean", "nullable": True},
                                "note": {"type": "string", "nullable": True},
                            },
                            "required": ["d", "m", "o", "i", "b"],
                        },
                    },
                },
                "required": ["rows"],
            },
        },
    },
}


def _call_gemini(model: str, prompt: str, files: list[tuple[str, bytes]],
                 on_progress=None) -> tuple[str, dict]:
    """Gọi Google Gemini API → (text trả lời, usage). files = [(media_type, bytes), ...]"""
    try:
        import httpx                                  # đi kèm google-genai
        from google import genai
        from google.genai import errors as genai_errors
        from google.genai import types as genai_types
    except ImportError as e:
        raise ExtractError(
            "Chưa cài SDK Gemini. Chạy: python -m pip install google-genai"
        ) from e

    client = genai.Client(
        api_key=os.environ["GEMINI_API_KEY"],
        http_options=genai_types.HttpOptions(timeout=_model_timeout_s() * 1000),   # SDK tính bằng mili giây
    )

    config_kwargs = {}
    if model.startswith("gemini-2.5-flash"):
        # Họ 2.5-flash mặc định có thể bật thinking → tắt cho nhanh và rẻ
        config_kwargs["thinking_config"] = genai_types.ThinkingConfig(thinking_budget=0)
    try:
        # Mặc định Gemini nén ảnh rất nhỏ (~1 ô 768px) làm nát chữ kana nhỏ.
        # Tăng độ phân giải: tốn thêm ít token input nhưng đọc chữ chính xác hơn hẳn.
        config_kwargs["media_resolution"] = (
            genai_types.MediaResolution.MEDIA_RESOLUTION_HIGH
        )
    except AttributeError:
        pass  # SDK cũ không có tham số này → dùng mặc định

    response = None
    # Bậc miễn phí giới hạn theo PHÚT (~10 req/phút) — PDF nhiều trang chắc chắn
    # chạm ngưỡng, nên chờ lâu dần thay vì bỏ cuộc sau 3 lần.
    backoff = [20, 30, 45, 60, 60]
    net_backoff = [3, 10]            # rớt mạng / quá giờ: thử lại nhanh hơn, ít lần hơn
    net_fail = attempt = 0
    while True:
        try:
            response = client.models.generate_content(
                model=model,
                contents=[
                    genai_types.Part.from_bytes(data=data, mime_type=media_type)
                    for media_type, data in files
                ] + ["この通帳の取引明細を抽出してください。"],
                config=genai_types.GenerateContentConfig(
                    system_instruction=prompt,
                    temperature=0,
                    max_output_tokens=65535,  # nhiều trang/nhiều dòng cần chỗ trả lời
                    response_mime_type="application/json",
                    response_schema=_GEMINI_SCHEMA,  # ép cấu trúc, không thể hỏng JSON
                    **config_kwargs,
                ),
            )
            break
        except httpx.TransportError as e:            # rớt mạng, quá giờ (_model_timeout_s)...
            if net_fail < len(net_backoff):
                wait = net_backoff[net_fail]
                net_fail += 1
                _emit(on_progress, "retry", f"Mất kết nối, thử lại sau {wait} giây...", wait=wait, code="network")
                _wait(wait)
                continue
            raise ExtractError(
                "Không kết nối được tới Gemini. Kiểm tra mạng internet rồi quét lại.", kind="network"
            ) from e
        except genai_errors.APIError as e:
            code = getattr(e, "code", None)
            detail = f"{e} {getattr(e, 'details', '')}"
            if code in (401, 403):
                raise ExtractError(
                    "GEMINI_API_KEY không hợp lệ. Lấy key miễn phí tại "
                    "https://aistudio.google.com/apikey rồi điền vào .env.", kind="auth"
                ) from e
            # Hai loại 429 mà CHỜ LÀ VÔ ÍCH: tài khoản trả trước hết tiền, và hết hạn mức của cả ngày.
            if code in (402, 429) and re.search(r"credits? (?:are|is) depleted", detail, re.I):
                raise ExtractError(
                    "Tài khoản Gemini đã hết tiền trả trước. Nạp thêm ở https://aistudio.google.com rồi quét lại "
                    "— các trang đã xong được giữ, không tốn thêm.", kind="credit"
                ) from e
            if code == 429 and "PerDay" in detail:
                raise ExtractError(
                    "Đã hết hạn mức gọi Gemini của hôm nay. Mai quét tiếp, hoặc bật trả phí ở "
                    "https://aistudio.google.com — các trang đã xong được giữ.", kind="quota_day"
                ) from e
            # Lỗi tạm thời (quá tải/giới hạn tốc độ) → chờ rồi tự thử lại
            if code in (429, 500, 503, 504) and attempt < len(backoff):
                wait = backoff[attempt]
                # Google thường dặn sẵn cần chờ bao lâu ("retryDelay": "7s") — nghe theo, thêm 1 giây cho chắc
                told = re.search(r"retryDelay['\"]?\s*:\s*['\"](\d+)", detail)
                if told:
                    wait = min(90, int(told.group(1)) + 1)
                attempt += 1
                _emit(
                    on_progress, "retry",
                    f"Gemini bận ({code}), chờ {wait} giây rồi thử lại...",
                    wait=wait, code=code,
                )
                _wait(wait)
                continue
            if code == 429:
                raise ExtractError(
                    "Gemini đang giới hạn tốc độ (bậc miễn phí có hạn mức theo phút/ngày). "
                    "Chờ vài phút rồi chạy lại — các trang đã xong đã lưu cache nên "
                    "chạy lại không tốn thêm lượt gọi.", kind="rate_limit"
                ) from e
            if code in (500, 503, 504):
                raise ExtractError(
                    "Gemini đang quá tải. Chờ vài phút rồi quét lại — các trang đã xong được giữ.", kind="busy"
                ) from e
            raise ExtractError(
                f"Lỗi Gemini API ({code}): {getattr(e, 'message', e)}", kind="api"
            ) from e

    finish = str(response.candidates[0].finish_reason) if response.candidates else ""
    if "MAX_TOKENS" in finish:
        raise ExtractError(
            "Kết quả quá dài, bị cắt giữa chừng. Hãy chia PDF thành các phần nhỏ hơn.", kind="too_long"
        )

    text = response.text or ""
    if not text:
        raise ExtractError("Gemini không trả về nội dung. Hãy thử lại hoặc đổi model.", kind="bad_answer")

    um = response.usage_metadata
    usage = {
        "input_tokens": getattr(um, "prompt_token_count", 0) or 0,
        # Token "suy nghĩ" nằm ở trường riêng nhưng tính tiền như token ra — bỏ sót là báo chi phí thấp hơn thật
        "output_tokens": (getattr(um, "candidates_token_count", 0) or 0)
        + (getattr(um, "thoughts_token_count", 0) or 0),
    }
    return text, usage


def _resolve_model() -> str:
    """Model đang cấu hình. Dùng chung cho quét thật và `cache_status` — hai nơi
    mà lệch nhau thì báo "có sẵn" nhưng quét vẫn tốn tiền."""
    load_dotenv()
    model = (
        os.environ.get("EXTRACT_MODEL")
        or os.environ.get("CLAUDE_MODEL")  # tên cũ, giữ để tương thích
        or DEFAULT_MODEL
    )
    if model in RETIRED_MODELS and model not in _warned:
        _warned.add(model)
        log.warning("EXTRACT_MODEL=%s đã ngừng; nhà cung cấp đang trả lời bằng %s. Nên đổi sang %s.",
                    model, RETIRED_MODELS[model], DEFAULT_MODEL)
    return model


_warned: set[str] = set()


def _load_units(paths: list[Path], rotate: int) -> list[tuple[int, str, tuple | None, ExtractError | None]]:
    """Mọi đơn vị cần đọc, theo thứ tự: (số thứ tự file, nhãn, đơn vị, lỗi).

    File hỏng/quá lớn không làm đổ cả lượt: nó chiếm đúng một chỗ kèm lỗi của nó, các file khác đọc bình thường.
    """
    out = []
    for f, path in enumerate(paths):
        try:
            out.extend((f, unit[0], unit, None) for unit in _prepare_units(path, rotate))
        except ExtractError as e:
            out.append((f, path.name, None, e))
    return out


@contextmanager
def _model_slot():
    """Xin một chỗ gọi model (trần chung của cả máy chủ). Đang xếp hàng mà bấm Dừng thì thôi luôn."""
    slots = _slots()
    while not slots.acquire(timeout=0.25):
        _check_stop()
    try:
        yield
    finally:
        slots.release()


def extract_transactions(file_paths, rotate: int = 0, use_cache: bool = True,
                         on_progress=None, workers: int | None = None, should_stop=None) -> dict:
    """Trích xuất giao dịch bằng model cấu hình trong .env, trả về:

    {"accounts": [...], "usage": {...}, "model": ..., "cached": bool, "skipped": [...], "pages": int,
     "failed": [{"unit", "file", "label", "kind", "message", "reason", "info"}], "cancelled": [số thứ tự đơn vị],
     "unit_files": [đơn vị thứ i thuộc file thứ mấy]}

    file_paths: 1 đường dẫn hoặc danh sách nhiều trang của CÙNG các sổ.
    rotate: xoay ảnh N độ theo chiều kim đồng hồ trước khi gửi (90/180/270).
    use_cache: True → cùng file + cùng thiết lập thì lấy kết quả cũ, không tốn phí.
    on_progress: hàm nhận dict tiến độ từng trang (xem _emit); None = im lặng. Có thể được gọi từ NHIỀU luồng.
    workers: số trang đọc cùng lúc; None = theo TSUCHO_SCAN_WORKERS. Thứ tự kết quả luôn theo thứ tự file.
    should_stop: hàm trả True khi người dùng bấm Dừng. Trang đang đọc dở vẫn đọc nốt (đã trả tiền), trang chưa
        đọc thì bỏ, phần đã xong vẫn trả về.

    MỘT trang hỏng không làm mất các trang khác: nó nằm trong `failed`, và người gọi PHẢI báo ra. Chỉ raise
    ExtractError khi không đọc được trang nào (ScanCancelled nếu vì người dùng dừng).
    """
    if isinstance(file_paths, (str, Path)):
        file_paths = [file_paths]
    model = _resolve_model()

    is_gemini = model.startswith("gemini")
    if is_gemini and not os.environ.get("GEMINI_API_KEY"):
        raise ExtractError(
            "Chưa có GEMINI_API_KEY. Lấy key miễn phí tại "
            "https://aistudio.google.com/apikey rồi điền vào .env.", kind="auth"
        )
    if not is_gemini and not os.environ.get("ANTHROPIC_API_KEY"):
        raise ExtractError(
            "Chưa có ANTHROPIC_API_KEY. Hãy sao chép .env.example thành .env và điền key.", kind="auth"
        )

    paths = [Path(p) for p in file_paths]
    for path in paths:
        if not path.is_file():
            raise ExtractError(f"Không tìm thấy file: {path}")

    # Mỗi trang gọi riêng (cache theo trang) rồi nối sổ bằng chuỗi 残高 ở bước sau
    prompt = _load_system_prompt()
    caller = _call_gemini if is_gemini else _call_claude
    units = _load_units(paths, rotate)
    total = len(units)

    lock = threading.Lock()
    usage_total = {"input_tokens": 0, "output_tokens": 0}
    service_error: list[ExtractError] = []       # lỗi dịch vụ đầu tiên: các trang chưa đọc nhận luôn lỗi này
    finished = [0]

    def read_one(i: int) -> tuple[str, object]:
        """Đọc đơn vị i → ("ok", kết quả) | ("skipped" | "failed", ExtractError) | ("cancelled", None)."""
        _, label, unit, broken = units[i]

        def call(*args):
            _check_stop()                        # kể cả lượt thử lại vì JSON hỏng: đã bấm Dừng thì không trả tiền tiếp
            with _model_slot():
                # Phát NGAY TRƯỚC lời gọi: tầng web đếm sự kiện này để hoàn lại lượt chưa dùng (api/jobs.py)
                _emit(on_progress, "call", label, index=i + 1)
                text, usage = caller(*args)
            with lock:
                for k, v in usage.items():
                    usage_total[k] = usage_total.get(k, 0) + v
            return text, usage

        if broken is not None:
            return "failed", broken
        if service_error:
            return "failed", service_error[0]
        _ctx.stop = should_stop
        try:
            _check_stop()
            _emit(on_progress, "page", f"[{i + 1}/{total}] {label}", index=i + 1, total=total, label=label)
            return "ok", _extract_single(unit, rotate, use_cache, model, prompt, call, on_progress)
        except ScanCancelled:
            return "cancelled", None
        except PageSkipped as e:                 # bìa sổ / trang trắng / không phải sổ: bỏ qua, chạy tiếp
            _emit(on_progress, "skip", f"bỏ qua: {e}", label=label, reason=str(e), index=i + 1)
            return "skipped", e
        except ExtractError as e:
            if e.kind in SERVICE_KINDS:
                with lock:
                    service_error.append(e)
            return "failed", e
        except Exception as e:                   # lỗi ngoài dự tính cũng chỉ được làm hỏng đúng trang này
            log.exception("Lỗi không mong đợi khi đọc %s", label)
            return "failed", ExtractError(f"Lỗi không mong đợi khi đọc '{label}': {e}", kind="unexpected")
        finally:
            _ctx.stop = None

    def run(i: int) -> tuple[str, object]:
        status, value = read_one(i)
        with lock:
            finished[0] += 1
            done = finished[0]
        extra = {"code": value.kind} if isinstance(value, ExtractError) else {}
        if status == "ok":
            extra["cached"] = value["cached"]
        _emit(on_progress, "page_done", units[i][1], index=i + 1, total=total, done=done, status=status, **extra)
        return status, value

    n_workers = min(workers or _scan_workers(), total)
    if n_workers <= 1:
        outcomes = [run(i) for i in range(total)]
    else:
        pool = ThreadPoolExecutor(n_workers, thread_name_prefix="scan-page")
        try:
            outcomes = list(pool.map(run, range(total)))
        finally:
            # Ctrl+C ở CLI: đừng đọc nốt (và trả tiền) những trang còn xếp hàng
            pool.shutdown(wait=True, cancel_futures=True)

    accounts: list = []
    skipped, failed, cancelled = [], [], []
    all_cached = True
    for i, (status, value) in enumerate(outcomes):
        if status == "ok":
            for acc in value["accounts"]:
                # Nhớ trang nguồn: thông tin trang bìa chỉ được lan sang TRANG KHÁC,
                # không lan giữa 2 sổ nằm chung một ảnh (xem apply_cover_metadata)
                acc["source_unit"] = i
            accounts.extend(value["accounts"])
            all_cached = all_cached and value["cached"]
        elif status == "skipped":
            skipped.append(units[i][1])
        elif status == "cancelled":
            cancelled.append(i)
        else:
            failed.append({
                "unit": i, "file": units[i][0], "label": units[i][1], "kind": value.kind,
                "message": str(value), "reason": value.reason, "info": value.info,
            })

    if not accounts:
        # Không có gì để trả về. Ưu tiên báo lỗi thật; một trang duy nhất bị bỏ qua thì báo đúng lý do của nó.
        first = next((v for st, v in outcomes if st == "failed"), None)
        if first is None and cancelled:
            first = ScanCancelled("Đã dừng quét.", kind="cancelled")
        if first is None and total == 1:
            first = outcomes[0][1]
        raise first or ExtractError(
            "Không đọc được giao dịch nào. Đã bỏ qua: " + ", ".join(skipped), kind="none_read"
        )

    return {
        "accounts": accounts,
        "model": model,
        "usage": usage_total,
        "cached": all_cached,
        "skipped": skipped,
        "pages": total,
        "failed": failed,
        "cancelled": cancelled,
        "unit_files": [u[0] for u in units],
    }


def _sample_seeds() -> dict[str, dict]:
    """sha256 của ảnh mẫu → câu trả lời đọc sẵn. Đọc thư mục samples/ một lần."""
    global _sample_index
    if _sample_index is None:
        index: dict[str, dict] = {}
        for f in sorted(SAMPLE_DIR.glob("*.json")):
            try:
                seed = json.loads(f.read_text(encoding="utf-8"))
                index[seed["sha256"]] = seed["result"]
            except (OSError, ValueError, KeyError, TypeError):
                continue                    # file mẫu hỏng: coi như không có, quét thật
        _sample_index = index
    return _sample_index


def is_sample_file(path) -> bool:
    """File này có phải ảnh mẫu NGUYÊN VẸN không (quét nó không gọi mô hình)."""
    try:
        return hashlib.sha256(Path(path).read_bytes()).hexdigest() in _sample_seeds()
    except OSError:
        return False


def _cache_key(data: bytes, rotate: int, model: str, prompt: str) -> str:
    """Khoá cache của một đơn vị. ĐỪNG đổi công thức: lệch một ký tự là cache của
    mọi người dùng mất hiệu lực và họ phải trả tiền quét lại (có test đóng băng)."""
    return hashlib.sha256(
        data
        + f"|v{_CACHE_VERSION}|{rotate}|{model}|".encode()
        + prompt.encode()
    ).hexdigest()


# Nhớ đệm băm của từng đơn vị theo (đường dẫn, mtime, size, rotate): giao diện gọi ước tính
# mỗi lần đổi lựa chọn, đọc + băm lại 100 mặt x 4MB mất ~0,8 giây. Lưu hasher đã update(data)
# để ghép hậu tố khoá bằng .copy() — sha256 là băm dòng nên ra ĐÚNG khoá của `_cache_key`.
_UNIT_CACHE_MAX = 512
_unit_cache: OrderedDict = OrderedDict()
_unit_lock = threading.Lock()


def _unit_hashes(path: Path, rotate: int) -> list:
    """[(sha256 hex của data, hasher đã update(data))] cho từng đơn vị của file."""
    st = path.stat()
    key = (str(path.resolve()), st.st_mtime_ns, st.st_size, rotate)
    with _unit_lock:
        hit = _unit_cache.get(key)
        if hit is not None:
            _unit_cache.move_to_end(key)
            return hit
    units = _prepare_units(path, rotate)       # lỗi thì ném ra, không nhớ đệm
    val = []
    for _label, _mt, data in units:
        h = hashlib.sha256(data)
        val.append((h.hexdigest(), h))
    with _unit_lock:
        _unit_cache[key] = val
        while len(_unit_cache) > _UNIT_CACHE_MAX:
            _unit_cache.popitem(last=False)    # bỏ mục cũ nhất
    return val


def cache_status(file_paths, rotate: int = 0, model: str | None = None) -> list[dict]:
    """Với mỗi file: {"units", "free", "bad", "sample"}.

    units = số đơn vị (trang); free = số đơn vị KHÔNG phải gọi model (ảnh mẫu hoặc đã có
    file cache); sample = riêng số ảnh mẫu (đã nằm trong free); bad = file hỏng / quá lớn /
    không đọc được — tính 1 đơn vị, không free, nhưng cũng KHÔNG gọi model (lúc quét thật
    `extract_transactions` báo lỗi trước), nên đừng tính là trang tốn tiền.

    Chỉ tính khoá và nhìn đĩa, không gọi API. "File cache có tồn tại không" kiểm mỗi lần.
    """
    if isinstance(file_paths, (str, Path)):
        file_paths = [file_paths]
    model = model or _resolve_model()
    suffix = f"|v{_CACHE_VERSION}|{rotate}|{model}|".encode() + _load_system_prompt().encode()
    seeds = _sample_seeds()
    out = []
    for p in file_paths:
        try:
            hashes = _unit_hashes(Path(p), rotate)
        except (ExtractError, OSError):
            out.append({"units": 1, "free": 0, "bad": 1, "sample": 0})
            continue
        free = sample = 0
        for hexd, h in hashes:
            if not rotate and hexd in seeds:
                free += 1
                sample += 1
                continue
            c = h.copy()
            c.update(suffix)
            if (CACHE_DIR / f"{c.hexdigest()}.json").is_file():
                free += 1
        out.append({"units": len(hashes), "free": free, "bad": 0, "sample": sample})
    return out


def _read_cache(cache_file: Path) -> dict | None:
    """Kết quả đã lưu, hoặc None. File cụt (máy tắt đúng lúc đang ghi) coi như chưa có, để trang đó được đọc lại."""
    try:
        result = json.loads(cache_file.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        log.warning("Bỏ file cache hỏng: %s", cache_file.name)
        return None
    result["cached"] = True
    return result


def _write_cache(cache_file: Path, result: dict) -> None:
    """Ghi ra file tạm rồi đổi tên: người đọc cùng lúc không bao giờ thấy file viết dở."""
    CACHE_DIR.mkdir(exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=CACHE_DIR, suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(json.dumps(result, ensure_ascii=False))
        os.replace(tmp, cache_file)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


# Khoá theo từng trang đang đọc: {khoá cache: [Lock, số luồng đang giữ/chờ]}
_inflight: dict[str, list] = {}
_inflight_lock = threading.Lock()


@contextmanager
def _only_one(key: str):
    """Hai luồng cùng cần một trang giống hệt nhau thì luồng sau chờ rồi lấy cache, không trả tiền hai lần."""
    with _inflight_lock:
        entry = _inflight.setdefault(key, [threading.Lock(), 0])
        entry[1] += 1
    try:
        with entry[0]:
            yield
    finally:
        with _inflight_lock:
            entry[1] -= 1
            if not entry[1]:
                _inflight.pop(key, None)


def _extract_single(unit: tuple[str, str, bytes], rotate: int, use_cache: bool,
                    model: str, prompt: str, caller, on_progress=None,
                    sample: bool = True) -> dict:
    """Trích xuất 1 đơn vị = 1 ảnh hoặc 1 trang PDF (có cache riêng theo nội dung)."""
    label, media_type, data = unit
    seed = _sample_seeds().get(hashlib.sha256(data).hexdigest()) if sample and not rotate else None
    if seed is not None:
        if SAMPLE_DELAY_S > 0:
            time.sleep(SAMPLE_DELAY_S)
        result = json.loads(json.dumps(seed))          # bản sao: bước sau sửa tại chỗ
        result["usage"] = {"input_tokens": 0, "output_tokens": 0}
        result["cached"] = True
        return result
    key = _cache_key(data, rotate, model, prompt)
    cache_file = CACHE_DIR / f"{key}.json"
    if not use_cache:
        return _read_page(label, media_type, data, model, prompt, caller, on_progress, cache_file)
    if (hit := _read_cache(cache_file)) is not None:
        return hit
    with _only_one(key):
        if (hit := _read_cache(cache_file)) is not None:      # luồng khác vừa đọc xong đúng trang này
            return hit
        return _read_page(label, media_type, data, model, prompt, caller, on_progress, cache_file)


def _read_page(label: str, media_type: str, data: bytes, model: str, prompt: str, caller, on_progress,
               cache_file: Path) -> dict:
    """Gọi model đọc một trang rồi lưu cache."""
    files = [(media_type, data)]

    # Model thỉnh thoảng trả JSON hỏng giữa chừng → tự thử lại 1 lần
    for attempt in range(2):
        try:
            text, usage = caller(model, prompt, files, on_progress)
            result = parse_model_output(text)
            break
        except ExtractError as e:
            if e.kind != "bad_answer" or attempt:
                raise

    # Model tự báo lỗi: ảnh mờ hoặc không phải sổ ngân hàng
    if "error" in result:
        reason = result.get("message", "")
        if result["error"] == "not_bankbook":
            raise PageSkipped(
                f"'{label}' không phải sổ ngân hàng (通帳).",
                kind="not_bankbook", label=label, reason=reason,
            )
        raise PageSkipped(
            f"'{label}' quá mờ hoặc không đọc được. Hãy chụp lại rõ nét hơn.",
            kind="unreadable", label=label, reason=reason,
        )

    accounts = result.get("accounts", [])
    if not any(acc["transactions"] for acc in accounts):
        # Trang bìa: không có giao dịch nhưng có 銀行名/店番号/口座番号/名義 —
        # giữ lại để điền vào phần đầu file Excel (xem apply_cover_metadata)
        has_meta = any(
            acc.get(k) for acc in accounts
            for k in ("bank_name", "store_no", "account_no", "holder")
        )
        if not has_meta:
            raise PageSkipped(
                f"Không tìm thấy giao dịch nào trong '{label}'.",
                kind="no_rows", label=label,
            )

    result["usage"] = usage
    result["cached"] = False

    # Lưu cache để lần chạy sau với cùng file không tốn phí
    _write_cache(cache_file, result)
    return result
