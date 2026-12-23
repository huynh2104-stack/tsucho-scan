# tsucho-scan

Chuyển ảnh/PDF sổ ngân hàng Nhật (通帳) thành file Excel, đọc bằng mô hình AI (Gemini hoặc Claude) rồi tự
kiểm lại từng dòng bằng chuỗi số dư.

Có hai cách dùng: **web app** (xem [docs/CHAY_WEB.md](docs/CHAY_WEB.md)) và **dòng lệnh** (bên dưới).

## Cài đặt

```bash
# 1. Cài thư viện
python -m pip install -r requirements.txt

# 2. Tạo file .env và điền API key
copy .env.example .env
# Mở .env, điền GEMINI_API_KEY=... (hoặc ANTHROPIC_API_KEY=... nếu dùng model claude-*)
```

## Cách chạy

Đặt ảnh (jpg/png/webp) hoặc PDF sổ ngân hàng vào thư mục `input/`, rồi:

```bash
python main.py input/ten_anh.jpg -o output/ket_qua.xlsx

# Nếu trang giao dịch bị nằm ngang trong bản scan → xoay trước khi gửi
# (rất quan trọng với Claude: chữ xoay ngang làm model đọc sai nặng)
python main.py input/ten_anh.jpg --rotate 270

# Đặt tên cho sổ mà model không tự nhận ra tên ngân hàng (theo thứ tự sheet)
python main.py input/ten_anh.jpg --banks "福岡銀行,西日本シティ銀行"
```

Không truyền `-o` thì kết quả tự lưu vào `output/<tên đầu vào đầu tiên>.xlsx`.
**Nhiều trang của cùng sổ**: đưa hết vào một lệnh (`python main.py p3.jpg p4.jpg`) —
mỗi trang được trích riêng (cache theo trang) rồi tự nối sổ bằng chuỗi số dư.

Form Excel (học theo skill bank-passbook-to-excel người dùng đã duyệt):
- Đầu sheet: khối thông tin 銀行 / 店番号 / 口座番号 / 名義 / 出典 + chú giải màu.
- Cột theo bố cục sổ: 年月日(西暦) (ô ngày thật) | 区分 | 摘要 | (備考) |
  お支払金額 | お預り金額 | 差引残高 | (取扱店) | 残高チェック | 確認メモ.
  Cột 備考 (テ055, (282)...) và 取扱店 (709/720...) chỉ hiện khi sổ có dữ liệu đó.
- **残高チェック**: công thức Excel sống từng dòng (OK/NG) — sửa tay số liệu là
  Excel tự kiểm lại.
- Ô **vàng nhạt FFF2CC** = chưa chắc chắn (số mờ chưa kiểm chứng được, lệch checksum
  kèm 差額 ở 確認メモ); ô **xanh C6EFCE** = kiểm tra kép đã tự sửa cột. Cờ "số mờ"
  của model chỉ giữ khi chuỗi số dư KHÔNG xác minh được dòng đó.
- Dòng ghi chú của sổ (繰越, 未記帳...) in nghiêng xám, không có số tiền.
- Khối **■ 集計レポート**: 期首残高/期末残高/増減, số lần + tổng 預り/支払, dòng 検算 —
  toàn công thức sống. Kèm **入金・出金の内訳** theo đối tác bằng `COUNTIFS/SUMIFS`.

## Đo độ chính xác (trước khi tin kết quả)

Tự viết file chuẩn cho vài dòng đầu (nhìn sổ gõ tay), rồi:

```bash
python eval.py output/ket_qua.xlsx file_chuan.xlsx
```

In bảng điểm: đúng/sai từng cột (ngày・出金・入金・残高), 摘要 (đúng/gần/sai),
mất dòng, và text ở cột tiền có được giữ không. Mọi thay đổi prompt/model
nên chạy qua thước đo này trước khi kết luận tốt hơn hay tệ hơn.

## Chọn model / chi phí

Model đặt trong `.env` bằng `EXTRACT_MODEL` (xem `.env.example`). Tên bắt đầu `gemini-*` gọi Google,
`claude-*` gọi Anthropic. Không đặt gì thì dùng `gemini-3.1-flash-lite`.

**Đã đo trên sổ thật** (tháng 7/2026, chấm bằng `eval.py`):

| Model | Chi phí/trang | Số tiền・残高 | Chữ (摘要) | Ghi chú |
|---|---|---|---|---|
| `gemini-3.1-flash-lite` (**mặc định**) | ~$0.004 | 残高 đúng 93/93 và 95/95 dòng (scan thẳng); 379/405 với PDF 24 trang lộn ngược | Đúng 75/93 và 91/95; 240/405 với PDF đó | Đang chạy thật. Google ngừng **07/05/2027** |
| `claude-sonnet-5` | $0.014 | Đúng 100% | Đúng | Chuẩn nhất đã thử hồi đó; cần `--rotate` khi trang nằm ngang |
| `claude-haiku-4-5` | $0.007 | Đúng 100%* | Sai nhiều | Có trang mất cả cột 残高 |
| `gemini-2.5-flash` | — | — | — | **Đã ngừng 01/12/2026**: Google tự chuyển sang `gemini-3.5-flash-lite` |

\* nhầm cột 出金/入金 nhưng phần lớn được kiểm tra kép tự sửa; nếu cả sổ mất 残高 thì toàn bộ dòng bị
đánh dấu「残高が読取れず検証不可」thay vì báo "sạch" ảo.

**Chưa đo, đáng thử** (bảng giá tra 23/12/2026, USD cho 1 triệu token vào / ra):

| Model | Giá | |
|---|---|---|
| `gemini-3.1-flash-lite` | 0.25 / 1.50 | để so sánh |
| `claude-haiku-5-5` | 0.10 / 0.50 | rẻ hơn model mặc định |
| `gemini-3.5-flash-lite` | 0.30 / 2.50 | model Google chỉ định thay thế |
| `claude-sonnet-5-6` | 2.00 / 10.00 | |
| `claude-opus-5-6` | 4.00 / 20.00 | |

Đổi model thì cache của model cũ không dùng được cho model mới (và ngược lại vẫn còn nguyên), nên phải
trả tiền quét lại. Luôn chấm bằng `eval.py` trước khi đổi mặc định.

Lấy `GEMINI_API_KEY` (không cần thẻ): <https://aistudio.google.com/apikey>. Bậc miễn phí chỉ khoảng
**20 lượt/ngày** (đo với `gemini-2.5-flash`, 28/07/2026) và Google được dùng dữ liệu để cải thiện sản phẩm, nên **sổ
thật của khách phải dùng khoá trả phí**.

**Cache:** kết quả được lưu trong `.cache/` theo nội dung file — chạy lại cùng
ảnh (cùng góc xoay, model) thì **miễn phí, không gọi API**. Bỏ qua bằng `--no-cache`.

Mỗi lần chạy CLI đều in số token + chi phí ước tính.

## Khi quét nhiều trang

- Đọc **3 trang cùng lúc** (`TSUCHO_SCAN_WORKERS`, 1–8). Khoá bậc miễn phí hay bị giới hạn tốc độ thì đặt `1`.
- **Một trang hỏng không làm mất các trang khác.** CLI in rõ thiếu trang nào và trả mã thoát `2`; chạy lại
  đúng lệnh đó để đọc nốt, trang đã xong lấy từ cache.
- Hết tiền trả trước hoặc hết hạn mức ngày thì báo ngay, không chờ vô ích.

## Chạy test

```bash
python -m pytest                       # lõi + máy chủ
cd web && npm test                     # logic giao diện
cd web && npm run build && cd ..       # rồi bấm thử bằng trình duyệt thật ($0, không gọi AI):
python tests/e2e/smoke.py              #   28 bước với sổ mẫu
python tests/e2e/scan_flow.py          #   luồng quét: song song, trang hỏng, dừng, rớt mạng, F5
```

## Cấu trúc

| File | Vai trò |
|---|---|
| `extract.py` | Gọi Gemini/Claude đọc từng trang (song song, có cache) → JSON giao dịch |
| `core.py` | `scan()`: trọn quy trình, dùng chung cho dòng lệnh và web |
| `validate.py` | Checksum số dư, chuyển ngày 和暦 → YYYY-MM-DD, đánh dấu dòng cần kiểm tra |
| `export.py` | Xuất Excel bằng openpyxl |
| `review.py` | Định nghĩa «dòng cần soát» dùng chung cho Excel và web |
| `main.py` | CLI |
| `api/`, `web/` | Web app: máy chủ FastAPI và giao diện Next.js |
| `prompts/extract_prompt.txt` | System prompt cho model |
