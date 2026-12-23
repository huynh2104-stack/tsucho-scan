"""Lõi dùng chung cho CLI và web.

`scan()` chạy trọn quy trình trích xuất → kiểm tra và trả về DỮ LIỆU, không in ra
màn hình, không đọc argv, không tự ghi file. `main.py` (CLI) và API web cùng gọi
hàm này để logic chỉ tồn tại một bản duy nhất.

    result = scan(["input/so.jpg"], rotate=180)
    result.to_excel("output/so.xlsx")

Muốn hiện tiến độ thì truyền `on_progress` — CLI in ra màn hình, web đẩy vào
thanh tiến độ. Xem `extract._emit` để biết các loại sự kiện.
"""

from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Sequence

from export import export_accounts, verification_summary
from extract import ExtractError, extract_transactions  # noqa: F401  (ExtractError dùng lại ở CLI/API)
from validate import (
    apply_cover_metadata,
    merge_accounts,
    split_mixed_accounts,
    validate_transactions,
)

# Giá USD / 1 triệu token (input, output) để ước tính chi phí mỗi lần chạy. Tra lại 23/12/2026:
#   https://platform.claude.com/docs/en/about-claude/pricing · https://ai.google.dev/gemini-api/docs/pricing
PRICES = {
    "claude-opus-5-6": (4.0, 20.0),
    "claude-sonnet-5-6": (2.0, 10.0),
    "claude-sonnet-5-5": (2.0, 10.0),
    "claude-sonnet-5": (2.0, 10.0),
    "claude-sonnet-4-6": (3.0, 15.0),
    "claude-haiku-5-5": (0.10, 0.50),        # giá cho yêu cầu ≤ 100.000 token — một trang sổ chỉ ~10.000
    "claude-haiku-4-5": (1.0, 5.0),
    "gemini-3.8-flash": (1.50, 7.50),        # giá từ 01/01/2027 (trước đó khuyến mãi một nửa)
    "gemini-3.5-flash-lite": (0.30, 2.50),
    "gemini-3.1-flash-lite": (0.25, 1.50),
    "gemini-2.5-flash": (0.30, 2.50),        # đã ngừng: Google trả lời bằng gemini-3.5-flash-lite, cùng giá
}

# Prompt cache của Claude: ghi = 1,25 lần giá vào; đọc = 10% giá vào, riêng Opus/Sonnet từ đời 5.5 là 5%
CACHE_WRITE = 1.25
CACHE_READ = {"claude-opus-5-6": 0.05, "claude-sonnet-5-6": 0.05, "claude-sonnet-5-5": 0.05}

# Giá ƯỚC TÍNH mỗi trang (USD), lấy từ số ĐO THỰC TẾ ghi trong README — chỉ để báo
# trước cho người dùng, không phải hoá đơn. Số thật vẫn tính từ token ở estimate_cost.
# Model nào CHƯA đo trên sổ thật bằng đường gọi hiện tại thì để trống (ước tính = None), đừng suy từ
# bảng giá: số token mỗi trang khác nhau nhiều giữa các model.
PAGE_USD = {
    "gemini-2.5-flash": 0.006,
    "gemini-3.1-flash-lite": 0.004,
    "claude-haiku-4-5": 0.007,
}

ProgressFn = Callable[[dict], None]


def estimate_pages_usd(model: str, pages: int) -> float | None:
    """Ước tính chi phí quét `pages` trang mới. None nếu chưa biết giá model."""
    per = PAGE_USD.get(model)
    return None if per is None else per * pages


def estimate_cost(model: str, usage: dict) -> float | None:
    """Chi phí ước tính (USD) của một lần chạy. None nếu chưa biết giá model."""
    price = PRICES.get(model)
    if not price:
        return None
    return (
        usage.get("input_tokens", 0) * price[0]
        + usage.get("cache_write_tokens", 0) * price[0] * CACHE_WRITE
        + usage.get("cache_read_tokens", 0) * price[0] * CACHE_READ.get(model, 0.1)
        + usage.get("output_tokens", 0) * price[1]
    ) / 1e6


@dataclass
class ScanResult:
    """Kết quả một lần quét: các sổ đã kiểm tra + thông tin lần chạy.

    `accounts` giữ nguyên kiểu dict như các module khác đang dùng (export/eval),
    để không phải sửa lan man. Chỗ nào cần JSON cho web thì gọi `to_dict()`.
    """

    accounts: list[dict]
    model: str
    usage: dict
    cached: bool
    source_name: str = ""
    skipped: list[str] = field(default_factory=list)
    pages: int = 0
    # Trang KHÔNG đọc được / chưa đọc vì người dùng dừng. Người gọi PHẢI báo ra: thiếu trang mà im lặng thì
    # file Excel trông vẫn bình thường trong khi mất hẳn giao dịch. Xem `extract.extract_transactions`.
    failed: list[dict] = field(default_factory=list)
    cancelled: list[int] = field(default_factory=list)
    unit_files: list[int] = field(default_factory=list)

    @property
    def cost_usd(self) -> float | None:
        """None nếu lấy từ cache (không gọi API) hoặc chưa biết giá model."""
        if self.cached:
            return 0.0
        return estimate_cost(self.model, self.usage)

    @property
    def verification(self) -> list[dict]:
        """Mức độ bảo đảm của từng sổ — thứ phải hiện ở đầu mỗi kết quả."""
        out = []
        for i, acc in enumerate(self.accounts):
            summary = verification_summary(acc["transactions"])
            summary["index"] = i
            summary["bank_name"] = acc.get("bank_name")
            summary["account_no"] = acc.get("account_no")
            out.append(summary)
        return out

    @property
    def totals(self) -> dict:
        """Cộng dồn cả lần quét. `chain_ok` False nghĩa là CÒN dòng phải soát.

        Lưu ý: `chain_ok` True vẫn KHÔNG bảo đảm đọc đúng — chuỗi số dư không
        phát hiện được dòng bị sót hay tên đối tác đọc sai.
        """
        rows = fixed = need = 0
        for v in self.verification:
            rows += v["rows"]
            fixed += v["fixed"]
            need += v["need_check"]
        return {
            "accounts": len(self.accounts),
            "rows": rows,
            "fixed": fixed,
            "need_check": need,
            "chain_ok": need == 0 and rows > 0,
        }

    def to_excel(self, output_path: str | Path) -> str:
        """Ghi file Excel. Raise PermissionError nếu file đang mở trong Excel."""
        return export_accounts(
            self.accounts, str(output_path), source_name=self.source_name
        )

    def to_dict(self) -> dict:
        """Payload JSON cho API web (không kèm ảnh gốc)."""
        return {
            "model": self.model,
            "cached": self.cached,
            "cost_usd": self.cost_usd,
            "usage": self.usage,
            "source_name": self.source_name,
            "pages": self.pages,
            "skipped": self.skipped,
            "failed": self.failed,
            "cancelled": self.cancelled,
            "totals": self.totals,
            "verification": self.verification,
            "accounts": self.accounts,
        }


def scan(
    files: str | Path | Sequence[str | Path],
    *,
    rotate: int = 0,
    use_cache: bool = True,
    banks: str | Sequence[str] | None = None,
    on_progress: ProgressFn | None = None,
    workers: int | None = None,
    should_stop: Callable[[], bool] | None = None,
) -> ScanResult:
    """Quét ảnh/PDF sổ ngân hàng → các sổ đã qua engine kiểm tra kép.

    files: nhiều trang của CÙNG (các) sổ thì đưa hết vào một lần gọi để chuỗi
        số dư nối liền giữa các trang.
    rotate: xoay 0/90/180/270 độ theo chiều kim đồng hồ trước khi gửi model.
    use_cache: True → cùng file + cùng thiết lập thì lấy kết quả cũ, $0.
    banks: ghi đè tên ngân hàng theo thứ tự sổ, cho trường hợp không có trang
        bìa nên model không tự đọc ra tên. Nhận list hoặc chuỗi "A,B".
    on_progress: hàm nhận dict tiến độ từng trang (có thể được gọi từ nhiều luồng).
    workers: số trang đọc cùng lúc, None = theo TSUCHO_SCAN_WORKERS.
    should_stop: hàm trả True khi người dùng bấm Dừng; phần đã đọc xong vẫn được trả về.

    Một trang hỏng không làm mất trang khác — xem `ScanResult.failed`. Chỉ raise ExtractError khi không
    đọc được trang nào (message đã thân thiện).
    """
    if isinstance(files, (str, Path)):
        files = [files]
    paths = [Path(p) for p in files]

    raw = extract_transactions(
        paths, rotate=rotate, use_cache=use_cache, on_progress=on_progress,
        workers=workers, should_stop=should_stop,
    )

    _emit(on_progress, "validate", "Đang kiểm tra chuỗi số dư...")

    # Gắn nguồn cho TỪNG DÒNG trước khi gộp: sau khi merge_accounts nối nhiều
    # trang thành một sổ thì không còn biết dòng nào từ ảnh nào nữa, mà web cần
    # biết để click ảnh là cuộn tới đúng phần kết quả của ảnh đó.
    for acc in raw["accounts"]:
        unit = acc.get("source_unit")
        for tx in acc["transactions"]:
            tx.setdefault("source_unit", unit)

    # Tách account mà model trộn nhầm 2 sổ → bìa sổ điền thông tin cho sổ sau nó
    # → gộp các khối thực chất là 1 sổ (chuỗi 残高 nối tiếp khớp).
    # THỨ TỰ NÀY QUAN TRỌNG, đừng đổi: xem docs/WEB_PLAN.md và MEMORY.
    accounts = merge_accounts(apply_cover_metadata(split_mixed_accounts(raw["accounts"])))

    if isinstance(banks, str):
        banks = banks.split(",")
    bank_names = [b.strip() for b in banks] if banks else []
    for i, acc in enumerate(accounts):
        if i < len(bank_names) and bank_names[i]:
            acc["bank_name"] = bank_names[i]
        acc["transactions"] = validate_transactions(acc["transactions"])

    result = ScanResult(
        accounts=accounts,
        model=raw["model"],
        usage=raw["usage"],
        cached=raw["cached"],
        source_name=", ".join(p.name for p in paths),
        skipped=raw.get("skipped", []),
        pages=raw.get("pages", len(paths)),
        failed=raw.get("failed", []),
        cancelled=raw.get("cancelled", []),
        unit_files=raw.get("unit_files", []),
    )
    _emit(on_progress, "done", "Xong", totals=result.totals)
    return result


def _emit(on_progress: ProgressFn | None, stage: str, message: str, **extra) -> None:
    if on_progress is not None:
        on_progress({"stage": stage, "message": message, **extra})
