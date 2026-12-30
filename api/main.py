"""API web cho tsucho-scan.

Chạy:  python -m uvicorn api.main:app --reload --port 8000
Thử:   http://localhost:8000/docs

Toàn bộ xử lý đi qua `core.scan()` — không có logic đọc sổ nào ở đây.
"""

import asyncio
import json
import os
import re
import secrets
from pathlib import Path
from typing import Annotated
from urllib.parse import quote, urlsplit

from fastapi import Body, Cookie, Depends, FastAPI, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from export import export_accounts
from core import estimate_pages_usd
from extract import _resolve_model, cache_status

from . import (
    auth, autofix, captcha, corrections, demo, export_csv, imgjobs, jobs, mailer, oauth, prefs, quota, results, rowmap, rowanchors,
    sample, workspace,
)

def _docs_enabled() -> bool:
    """/docs, /redoc, /openapi.json chỉ bật ở máy phát triển (TSUCHO_PUBLIC_URL không đặt hoặc là localhost)."""
    return auth.public_is_local()


def _app_kwargs() -> dict:
    return {} if _docs_enabled() else {"docs_url": None, "redoc_url": None, "openapi_url": None}


app = FastAPI(title="tsucho-scan API", version="0.3.0", **_app_kwargs())

auth.init_db()
mailer.warn_if_unconfigured()
captcha.warn_if_unconfigured()
auth.start_purge_thread()          # dọn tài khoản «お試し» một chạm bỏ không (lúc khởi động + mỗi 6 giờ)
# Tài khoản dùng thử (nếu máy chủ có khai báo TSUCHO_DEMO_ACCOUNTS)
demo.tao_neu_thieu()

# Trang web nào được phép gọi API này. Mặc định là Next.js chạy máy mình lúc
# phát triển; khi triển khai thì đặt biến môi trường:
#     TSUCHO_ORIGINS=https://tsucho.vercel.app
# Nhiều tên miền thì ngăn bằng dấu phẩy.
#
# ⚠ TUYỆT ĐỐI không để "*": API này nhận cookie phiên, mở cho mọi trang web
# nghĩa là bất kỳ site nào cũng đọc được sổ ngân hàng của người đang đăng nhập.
def _cors_origins() -> list[str]:
    """Máy thật (TSUCHO_PUBLIC_URL không phải localhost) mà không khai TSUCHO_ORIGINS → KHÔNG mở CORS cho localhost:3000."""
    default = "http://localhost:3000,http://127.0.0.1:3000" if auth.public_is_local() else ""
    return [o.strip() for o in os.getenv("TSUCHO_ORIGINS", default).split(",") if o.strip() and o.strip() != "*"]


_ORIGINS = _cors_origins()

if _ORIGINS:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=_ORIGINS,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        # Không expose thì JS không đọc được tên file đính kèm khi tải về
        expose_headers=["Content-Disposition"],
    )


# Mọi route đụng tới dữ liệu sổ đều nhận `user: CurrentUser` — chưa đăng nhập
# thì FastAPI trả 401 trước khi vào thân hàm, không sót route nào.
CurrentUser = Annotated[auth.User, Depends(auth.require_user)]


def _ws(ws_id: str, user: auth.User) -> workspace.Workspace:
    """Nạp workspace VÀ kiểm tra quyền sở hữu.

    Trả 404 (không phải 403) khi workspace của người khác: nói "có tồn tại
    nhưng anh không được xem" là đã tiết lộ thông tin rồi.
    """
    ws = workspace.load(ws_id)
    if not ws or ws.owner != user.id:
        raise HTTPException(404, "Không tìm thấy không gian làm việc")
    return ws


def _sheet(ws: workspace.Workspace, sheet_id: str) -> workspace.Sheet:
    s = ws.find(sheet_id)
    if not s:
        raise HTTPException(404, "Không tìm thấy mặt sổ")
    return s


def _sheet_ready(ws: workspace.Workspace, sheet_id: str) -> workspace.Sheet:
    """Như `_sheet` nhưng chỉ nhận mặt sổ đã xử lý xong.

    Mặt sổ còn đang tách trang / kiểm hướng ở luồng nền (hoặc bị hỏng) chưa có ảnh ổn định:
    sửa hay quét lúc này sẽ đè lên việc nền hoặc mở file chưa tồn tại. Trả 409 kèm MÃ để
    giao diện tự dịch, cùng lối với các lỗi khác.
    """
    s = _sheet(ws, sheet_id)
    if s.status != "ready":
        raise HTTPException(409, {"kind": "not_ready", "status": s.status})
    return s


@app.get("/api/health")
def health() -> dict:
    return {"ok": True}


# ── Lớp bảo vệ chung cho mọi phản hồi ────────────────────────────────

_UNSAFE = {"POST", "PUT", "PATCH", "DELETE"}
_NO_STORE_PAGES = ("/verify", "/reset", "/forgot")         # trang nhận token trong URL: không cache & no-referrer
# GIS (nút Google) cần Referrer-Policy strict-origin-when-cross-origin; trang nhận token trong URL vẫn no-referrer
_REFERRER_DEFAULT = (b"referrer-policy", b"strict-origin-when-cross-origin")
_REFERRER_NONE = (b"referrer-policy", b"no-referrer")
# (Audit 3) CSP đầy đủ cho trang app + GIS + Turnstile, giữ nguyên frame-ancestors 'none'
_CSP = (
    b"default-src 'self'; "
    b"script-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/client https://challenges.cloudflare.com; "
    b"style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style; "
    b"img-src 'self' data: blob: https://*.googleusercontent.com; "
    b"font-src 'self' data:; "
    b"connect-src 'self' https://accounts.google.com/gsi/ https://challenges.cloudflare.com; "
    b"frame-src https://accounts.google.com/gsi/ https://challenges.cloudflare.com; "
    b"object-src 'none'; "
    b"base-uri 'self'; "
    b"form-action 'self'; "
    b"frame-ancestors 'none'"
)
_SECURITY_HEADERS = [
    (b"x-content-type-options", b"nosniff"),
    (b"content-security-policy", _CSP),
    (b"x-frame-options", b"DENY"),
]
_LOCAL_ORIGIN = re.compile(r"http://(localhost|127\.0\.0\.1)(:\d+)?")
_MAX_AUTH_BODY = 64 * 1024                     # thân POST /api/auth/* tối đa 64KB (413)


def _origin_allowed(origin: str) -> bool:
    """Origin của một yêu cầu đổi trạng thái có hợp lệ không.

    Được: địa chỉ công khai của app (TSUCHO_PUBLIC_URL) và các địa chỉ khai tường minh trong TSUCHO_ORIGINS.
    localhost/127.0.0.1 CHỈ được khi TSUCHO_PUBLIC_URL không đặt hoặc chính nó là localhost (máy phát triển) —
    máy chủ thật không nhận yêu cầu từ trang web chạy trên máy người khác giả danh localhost.
    """
    o = origin.strip().rstrip("/").lower()
    public = os.getenv("TSUCHO_PUBLIC_URL", "").strip().rstrip("/").lower()
    explicit = {x.strip().rstrip("/").lower() for x in os.getenv("TSUCHO_ORIGINS", "").split(",") if x.strip()}
    if o in explicit or (public and o == public):
        return True
    if not public or _LOCAL_ORIGIN.fullmatch(public):
        return bool(_LOCAL_ORIGIN.fullmatch(o)) or o in {x.lower() for x in _ORIGINS}
    return False


class SecurityMiddleware:
    """ASGI thuần (không đụng luồng SSE): (1) kiểm `Origin` / `Sec-Fetch-Site` / `Referer` mọi POST/PUT/PATCH/DELETE
    dưới /api/; (2) chặn thân POST /api/auth/* vượt 64KB kể cả chunked; (3) thêm header bảo mật + CSP vào MỌI phản hồi;
    (4) `Cache-Control: no-store` cho /verify/, /reset/, /forgot/ và toàn bộ /api/auth/*; (5) trang tĩnh `no-cache`,
    /_next/static/ giữ lâu (tên file đã có mã băm)."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        path = scope.get("path", "")
        headers = dict(scope.get("headers") or [])
        origin = headers.get(b"origin")
        if scope.get("method") in _UNSAFE and path.startswith("/api/"):
            bad = False
            if origin is not None:
                bad = not _origin_allowed(origin.decode("latin-1"))
            else:
                # (Audit 3) Không có Origin: kiểm thêm Sec-Fetch-Site và Referer nếu trình duyệt gửi kèm
                sfs = headers.get(b"sec-fetch-site")
                if sfs is not None and sfs.decode("latin-1").strip().lower() not in ("same-origin", "none"):
                    bad = True
                elif (ref := headers.get(b"referer")) is not None:
                    u = urlsplit(ref.decode("latin-1"))
                    if u.scheme and u.netloc and not _origin_allowed(f"{u.scheme}://{u.netloc}"):
                        bad = True
            if bad:
                resp = JSONResponse({"detail": {"kind": "bad_origin"}}, status_code=403)
                await self._with_headers(resp, path)(scope, receive, send)
                return
        if scope.get("method") == "POST" and path.startswith("/api/auth/"):
            try:
                too_big = int(headers.get(b"content-length", b"0") or 0) > _MAX_AUTH_BODY
            except ValueError:
                too_big = True
            if too_big:
                resp = JSONResponse({"detail": {"kind": "too_large"}}, status_code=413)
                await self._with_headers(resp, path)(scope, receive, send)
                return
            # (Audit 3) Đếm byte thực tế để chặn Transfer-Encoding: chunked không khai Content-Length
            chunks: list[bytes] = []
            total = 0
            more = True
            while more:
                msg = await receive()
                if msg["type"] == "http.disconnect":
                    return
                if msg["type"] == "http.request":
                    part = msg.get("body", b"")
                    total += len(part)
                    if total > _MAX_AUTH_BODY:
                        resp = JSONResponse({"detail": {"kind": "too_large"}}, status_code=413)
                        await self._with_headers(resp, path)(scope, receive, send)
                        return
                    chunks.append(part)
                    more = bool(msg.get("more_body", False))
            full_body = b"".join(chunks)
            sent_body = False
            orig_receive = receive        # giữ hàm gốc: lần đọc thứ hai (chờ ngắt kết nối…) phải đi tới máy khách thật

            async def replay_receive():
                nonlocal sent_body
                if not sent_body:
                    sent_body = True
                    return {"type": "http.request", "body": full_body, "more_body": False}
                return await orig_receive()

            receive = replay_receive
        no_store_page = path.startswith(_NO_STORE_PAGES)
        no_store = no_store_page or path.startswith("/api/auth/")
        hsts = os.getenv("TSUCHO_PUBLIC_URL", "").strip().lower().startswith("https://")

        async def send_wrapped(message):
            if message["type"] == "http.response.start":
                hs = [(k, v) for k, v in message.get("headers", []) if k.lower() not in {h for h, _ in _SECURITY_HEADERS} | {b"referrer-policy"}]
                hs += _SECURITY_HEADERS + [_REFERRER_NONE if no_store_page else _REFERRER_DEFAULT]
                if hsts:
                    hs.append((b"strict-transport-security", b"max-age=31536000"))
                if no_store:
                    hs = [(k, v) for k, v in hs if k.lower() != b"cache-control"] + [(b"cache-control", b"no-store")]
                elif path.startswith("/_next/static/") and message.get("status") == 200:
                    # Tên file có mã băm nội dung: không bao giờ đổi → giữ lâu, khỏi hỏi lại
                    hs = [(k, v) for k, v in hs if k.lower() != b"cache-control"] + [
                        (b"cache-control", b"public, max-age=31536000, immutable")]
                elif not path.startswith("/api/") and not any(k.lower() == b"cache-control" for k, _ in hs):
                    # Trang HTML + file gốc (icon, manifest): luôn hỏi lại máy chủ (ETag → 304 nếu không đổi).
                    # Thiếu dòng này trình duyệt tự đoán «còn tươi» hàng giờ → sau khi cập nhật người dùng vẫn chạy
                    # JS cũ (vd. form đăng ký chưa có ô Turnstile mà máy chủ đã đòi → báo lỗi khó hiểu).
                    hs += [(b"cache-control", b"no-cache")]
                message = {**message, "headers": hs}
            await send(message)

        await self.app(scope, receive, send_wrapped)

    @staticmethod
    def _with_headers(resp, path):
        async def call(scope, receive, send):
            no_store_page = path.startswith(_NO_STORE_PAGES)
            no_store = no_store_page or path.startswith("/api/auth/")

            async def send_wrapped(message):
                if message["type"] == "http.response.start":
                    hs = [(k, v) for k, v in message.get("headers", []) if k.lower() not in {h for h, _ in _SECURITY_HEADERS} | {b"referrer-policy"}]
                    hs += _SECURITY_HEADERS + [_REFERRER_NONE if no_store_page else _REFERRER_DEFAULT]
                    if os.getenv("TSUCHO_PUBLIC_URL", "").strip().lower().startswith("https://"):
                        hs.append((b"strict-transport-security", b"max-age=31536000"))
                    if no_store:
                        hs = [(k, v) for k, v in hs if k.lower() != b"cache-control"] + [(b"cache-control", b"no-store")]
                    message = {**message, "headers": hs}
                await send(message)

            await resp(scope, receive, send_wrapped)

        return call


app.add_middleware(SecurityMiddleware)


# ── Đăng nhập ────────────────────────────────────────────────────────

def _auth_error(e: auth.AuthError) -> HTTPException:
    # Trả MÃ lỗi để giao diện dịch sang đúng thứ tiếng người dùng đang xem.
    return HTTPException(400, {"kind": e.code, **e.info})


def _str_field(body: object, key: str) -> str:
    """(Audit 3) Chỉ nhận chuỗi thuần từ JSON body, không ép kiểu list/dict/None thành str(...)."""
    if not isinstance(body, dict):
        return ""
    val = body.get(key)
    return val if isinstance(val, str) else ""


def _require_mail_delivery() -> None:
    """(Audit 3) Nếu máy chủ công khai chưa cấu hình RESEND_API_KEY thì từ chối 503 thay vì nhận 200 giả."""
    if not mailer.can_deliver() and os.getenv("TSUCHO_MAIL_SYNC") != "1":
        raise HTTPException(503, {"kind": "mail_off"})


def _login_response(response: Response, user: auth.User, old_session: str | None = None) -> auth.User:
    """Mở phiên cho người đã được xác thực; nâng admin nếu email nằm trong TSUCHO_ADMIN_EMAILS."""
    # (Audit 3) Thu hồi phiên cũ nếu trình duyệt đang giữ cookie cũ (tránh tích luỹ phiên mồ côi)
    if old_session:
        auth.end_session(old_session)
    user = auth.apply_admin_emails(user)
    auth.set_cookie(response, auth.start_session(user))
    return user


@app.get("/api/auth/methods")
def auth_methods() -> dict:
    """Nút đăng nhập nào hiện: thiếu khoá cấu hình thì tự ẩn. Công khai."""
    return {
        "google": bool(os.getenv("GOOGLE_CLIENT_ID") and os.getenv("GOOGLE_CLIENT_SECRET")),
        "google_client_id": oauth.google_client_id(),    # công khai; null = dùng nút chuyển hướng thường
        "line": bool(os.getenv("LINE_CHANNEL_ID") and os.getenv("LINE_CHANNEL_SECRET")),
        "email": mailer.can_deliver(),
        "trial": auth.OPEN_LOGIN,
        "turnstile_site_key": captcha.site_key(),      # null = không hiện ô Turnstile
        "trial_limit": quota.trial_limit(),
        "trial_keep_days": auth.trial_keep_days(),
        "member_limit": quota.member_default_limit(),
    }


@app.post("/api/auth/trial/new")
def trial_new(request: Request, response: Response, body: dict = Body(default={})) -> dict:
    """«お試し» MỘT CHẠM: máy tạo tài khoản trial ngẫu nhiên và mở phiên. Trả user + `trial_id` + `trial_password`
    (mật khẩu chỉ lộ ra lần này — giao diện cất vào localStorage để lần sau vào lại bằng /trial). Dữ liệu tự xoá
    sau TSUCHO_TRIAL_KEEP_DAYS ngày không dùng."""
    if not auth.OPEN_LOGIN:
        raise HTTPException(404, {"kind": "trial_off"})
    _check_captcha(request, body if isinstance(body, dict) else {})
    if not quota.trial_new_allowed(auth.client_ip(request)):      # chặn một IP tạo tài khoản thử hàng loạt
        raise HTTPException(429, {"kind": "trial_new_limit"})
    user, guest_id, password = auth.new_guest()
    if old := request.cookies.get(auth.COOKIE):
        auth.end_session(old)
    auth.set_cookie(response, auth.start_session(user))
    return {**user.to_json(), "trial_id": guest_id, "trial_password": password}


@app.post("/api/auth/trial")
def trial_login(request: Request, response: Response, body: dict = Body(...)) -> dict:
    """Vào lại tài khoản «お試し» đã có (một chạm hoặc tài khoản cũ do di trú). ID chưa có ⇒ 401 y như sai mật khẩu —
    KHÔNG còn tự tạo tài khoản (muốn tạo mới: /api/auth/trial/new)."""
    if not auth.OPEN_LOGIN:
        raise HTTPException(404, {"kind": "trial_off"})
    login_id = _str_field(body, "id")
    password = _str_field(body, "password")
    if len(password) > auth.MAX_PASSWORD:
        raise HTTPException(400, {"kind": "password_too_long", "max": auth.MAX_PASSWORD})
    if not auth.encodable(password):
        raise HTTPException(400, {"kind": "weak_password", "min": 1})
    if len(login_id) > auth.OPEN_ID_MAX or not auth.encodable(login_id):
        # (Audit 3) Không chạy burn_time() cho ID quá dài/hỏng để tránh DoS CPU/RAM không qua khoá IP
        raise HTTPException(401, "Email hoặc mật khẩu không đúng")
    # Khoá đếm sai RIÊNG cho ID thử ("e:" + băm của "trial:<id>"): gõ nhầm ID thử không làm khoá đăng nhập của email
    # thật trùng tên.
    keys = auth.attempt_keys(auth.TRIAL_PREFIX + login_id, auth.client_ip(request))
    with auth.attempt_locks(keys):                   # (Audit 3) khoá cả email lẫn IP tránh đoán song song
        wait = auth.lock_remaining(keys)
        if wait:
            raise HTTPException(429, {"kind": "locked", "seconds": wait})

        found = auth.get_trial(login_id)
        if not found:
            auth.burn_time()                         # trả lời chậm y như khi ID có thật
        if not found or not auth.verify_password(password, found[1]):
            auth.record_failure(keys)
            raise HTTPException(401, "Email hoặc mật khẩu không đúng")
        auth.clear_failures(auth.email_keys(keys))       # CHỈ khoá email; khoá IP phải tự hết hạn
        if auth.needs_rehash(found[1]):
            auth.set_password(found[0].id, password)
    if old := request.cookies.get(auth.COOKIE):
        auth.end_session(old)
    auth.set_cookie(response, auth.start_session(found[0]))
    return found[0].to_json()


def _check_captcha(request: Request, body: dict) -> None:
    """Turnstile (nếu máy chủ có TURNSTILE_SECRET_KEY): kiểm ĐỒNG BỘ trước mọi việc khác, độc lập với email."""
    if not captcha.verify(body.get("captcha") if isinstance(body, dict) else None, auth.client_ip(request)):
        raise HTTPException(400, {"kind": "captcha"})


def _send_verify_mail(user: auth.User, ip: str, lang: str) -> None:
    if quota.mail_allowed(user.email, ip, "verify"):
        mailer.send_verify(user.email, auth.create_email_token(user.id, "verify"), lang)


def _register_job(email: str, ip: str, lang: str) -> None:
    """Chạy nền (xem `mailer.background`). Mọi nhánh trông như nhau từ bên ngoài."""
    found = auth.get_by_email(email)
    if found is None:
        # (Audit 3) Kiểm hạn mức thư TRƯỚC khi chèn vào bảng users để không phình tài khoản chưa xác minh
        if not quota.mail_allowed(email, ip, "verify"):
            return
        try:
            user = auth.create_user(email)                  # chưa xác minh, CHƯA có mật khẩu
        except auth.AuthError:                              # đua với một lần đăng ký khác cùng email → coi như đã có
            found = auth.get_by_email(email)
        else:
            mailer.send_verify(user.email, auth.create_email_token(user.id, "verify"), lang)
            return
        if found is None:
            return
        user = found[0]
        if user.kind == "member" and not user.email_verified:
            mailer.send_verify(user.email, auth.create_email_token(user.id, "verify"), lang)
        else:
            mailer.send_exists(email, lang)
        return
    user = found[0]
    if user.kind == "member" and not user.email_verified:
        _send_verify_mail(user, ip, lang)
    elif quota.mail_allowed(email, ip, "exists"):
        mailer.send_exists(email, lang)


@app.post("/api/auth/register")
def register(request: Request, body: dict = Body(...)) -> dict:
    """Đăng ký bằng email: KHÔNG nhận mật khẩu. Tạo `member` chưa xác minh + gửi thư xác minh; chủ email bấm link rồi
    TỰ ĐẶT mật khẩu ở bước /verify — nên kẻ đăng ký hộ email người khác không có cách nào gài mật khẩu của nó.

    Luôn `{ok, sent}` (email đã có cũng vậy — không lộ ai đã đăng ký); mọi việc sau khi kiểm email chạy nền.
    """
    _require_mail_delivery()
    _check_captcha(request, body)
    try:
        email = auth.check_email(_str_field(body, "email"))
    except auth.AuthError as e:
        raise _auth_error(e) from e
    lang = _str_field(body, "lang") or "ja"
    mailer.background(_register_job, email, auth.client_ip(request), lang)
    return {"ok": True, "sent": True}


@app.post("/api/auth/login")
def login(request: Request, response: Response, body: dict = Body(...)) -> dict:
    """Đăng nhập email + mật khẩu — chỉ cho `member`/`demo` (không bao giờ trúng tài khoản `trial`)."""
    email = _str_field(body, "email")
    password = _str_field(body, "password")
    if len(email.strip()) > auth.MAX_EMAIL or not auth.encodable(email):
        # (Audit 3) Không chạy burn_time() cho email quá dài/hỏng để tránh DoS CPU/RAM không qua khoá IP
        raise HTTPException(401, "Email hoặc mật khẩu không đúng")
    keys = auth.attempt_keys(email, auth.client_ip(request))

    with auth.attempt_locks(keys):           # (Audit 3) khoá cả email lẫn IP tránh đoán song song
        # Đang bị khoá thì KHÔNG kiểm tra mật khẩu. Kiểm tra rồi mới từ chối là vô
        # nghĩa: kẻ dò cứ gọi tiếp và vẫn biết được lần đoán nào đúng.
        wait = auth.lock_remaining(keys)
        if wait:
            # detail là dict để giao diện tự dịch sang tiếng người dùng đang xem —
            # cùng lối với mã lỗi lúc quét (api/jobs.py).
            raise HTTPException(429, {"kind": "locked", "seconds": wait})

        found = auth.get_by_email(email)
        # Sai email và sai mật khẩu phải trả CÙNG một câu — nếu khác nhau thì người
        # ngoài dò được email nào đã có tài khoản.
        if not found or not found[1] or len(password) > auth.MAX_PASSWORD:
            auth.burn_time()          # trả lời chậm y như khi email có thật (kể cả tài khoản chưa đặt mật khẩu)
            ok = False
        else:
            ok = auth.verify_password(password, found[1])
        if not ok:
            auth.record_failure(keys)
            raise HTTPException(401, "Email hoặc mật khẩu không đúng")

        auth.clear_failures(auth.email_keys(keys))      # CHỈ khoá email; khoá IP phải tự hết hạn
        if auth.needs_rehash(found[1]):
            auth.set_password(found[0].id, password)
    user = found[0]
    # Chỉ nói «chưa xác minh» SAU KHI mật khẩu đúng (người ngoài không dò được email nào đã đăng ký)
    if user.kind != "demo" and not user.email_verified:
        raise HTTPException(403, {"kind": "unverified"})
    user = _login_response(response, user, request.cookies.get(auth.COOKIE))
    return user.to_json()


@app.post("/api/auth/verify")
def verify_email(request: Request, response: Response, body: dict = Body(...)) -> dict:
    """Bấm link trong thư xác minh + TỰ ĐẶT mật khẩu: đánh dấu đã xác minh, huỷ token verify khác và mọi phiên cũ,
    rồi đăng nhập. Mật khẩu yếu/quá dài bị từ chối TRƯỚC khi đốt token (người dùng gõ lại được)."""
    password = _str_field(body, "password")
    try:
        auth.check_password_strength(password)
    except auth.AuthError as e:
        raise _auth_error(e) from e
    user = auth.consume_email_token(_str_field(body, "token"), "verify")
    if not user:
        raise HTTPException(400, {"kind": "bad_token"})
    auth.finish_verification(user.id, password)
    auth.clear_failures(auth.email_keys(auth.attempt_keys(user.email, "")))
    user.email_verified = True
    return _login_response(response, user, request.cookies.get(auth.COOKIE)).to_json()


def _resend_job(email: str, ip: str, lang: str) -> None:
    found = auth.get_by_email(email)
    if found and found[0].kind == "member" and not found[0].email_verified:
        _send_verify_mail(found[0], ip, lang)


@app.post("/api/auth/resend")
def resend_verify(request: Request, body: dict = Body(...)) -> dict:
    """Gửi lại thư xác minh (token mới) cho member chưa xác minh. Luôn 200, trả lời ngay, việc làm nền."""
    _require_mail_delivery()
    _check_captcha(request, body)
    mailer.background(_resend_job, auth.normalize_email(_str_field(body, "email")), auth.client_ip(request),
                      _str_field(body, "lang") or "ja")
    return {"ok": True, "sent": True}


def _forgot_job(email: str, ip: str, lang: str) -> None:
    found = auth.get_by_email(email)
    if found and found[0].kind == "member" and found[0].email_verified:
        user = found[0]
        if quota.mail_allowed(user.email, ip, "reset"):
            mailer.send_reset(user.email, auth.create_email_token(user.id, "reset"), lang)


@app.post("/api/auth/forgot")
def forgot_password(request: Request, body: dict = Body(...)) -> dict:
    """Quên mật khẩu: có `member` đã xác minh thì gửi link đặt lại (hạn 30 phút). Luôn 200, trả lời ngay."""
    _require_mail_delivery()
    _check_captcha(request, body)
    mailer.background(_forgot_job, auth.normalize_email(_str_field(body, "email")), auth.client_ip(request),
                      _str_field(body, "lang") or "ja")
    return {"ok": True, "sent": True}


@app.post("/api/auth/reset")
def reset_password(request: Request, response: Response, body: dict = Body(...)) -> dict:
    """Đặt mật khẩu mới bằng link trong thư: xoá MỌI phiên cũ rồi mở phiên mới."""
    password = _str_field(body, "password")
    try:
        auth.check_password_strength(password)       # kiểm trước khi đốt token để người dùng gõ lại được
    except auth.AuthError as e:
        raise _auth_error(e) from e
    user = auth.consume_email_token(_str_field(body, "token"), "reset")
    if not user:
        raise HTTPException(400, {"kind": "bad_token"})
    auth.set_password(user.id, password)
    auth.mark_verified(user.id)                       # bấm được link gửi tới email này = chủ email
    user.email_verified = True
    auth.end_all_sessions(user.id)
    auth.clear_legacy(user.id)                        # chủ hộp thư đã chứng minh → không còn là tài khoản legacy
    auth.clear_failures(auth.email_keys(auth.attempt_keys(user.email, "")))
    return _login_response(response, user, request.cookies.get(auth.COOKIE)).to_json()


# ── Đăng nhập Google / LINE (api/oauth.py) ────────────────────────────

def _oauth_provider(provider: str) -> str:
    if provider not in oauth.PROVIDERS:
        raise HTTPException(404, "Không có nhà cung cấp này")
    return provider


def _OAUTH_STATE_FLAGS() -> dict:
    """(Audit 3) Cờ cookie state OAuth — dùng chung khi đặt và xoá."""
    return {**auth._cookie_flags(), "samesite": "lax"}


def _login_redirect(code: str) -> RedirectResponse:
    r = RedirectResponse(f"/login/?auth_error={code}", status_code=302)
    r.delete_cookie(oauth.STATE_COOKIE, path=oauth.COOKIE_PATH, httponly=True, **_OAUTH_STATE_FLAGS())
    return r


_GIS_PATH = "/api/auth/google"


def _GIS_FLAGS() -> dict:
    """Cờ cookie nonce GIS — dùng chung cho đặt và xoá để hai bên luôn khớp."""
    return {**auth._cookie_flags(), "samesite": "lax"}


@app.get("/api/auth/google/nonce")
def google_nonce(request: Request, response: Response) -> dict:
    """Nonce cho nút Google (GIS): cấp ngẫu nhiên, lưu băm phía máy chủ (dùng một lần) và buộc vào trình duyệt
    bằng cookie HttpOnly; credential gửi lên phải mang đúng nonce này. Có hạn mức theo IP vì mỗi lần cấp ghi CSDL."""
    if not oauth.configured("google"):
        raise HTTPException(404, {"kind": "google_off"})
    if not quota.gis_nonce_allowed(auth.client_ip(request)):
        raise HTTPException(429, {"kind": "rate_limited"})
    nonce = oauth.issue_gis_nonce()
    response.set_cookie(oauth.GIS_COOKIE, nonce, max_age=oauth.GIS_TTL, httponly=True, path=_GIS_PATH, **_GIS_FLAGS())
    response.headers["Cache-Control"] = "no-store"
    return {"nonce": nonce}


@app.post("/api/auth/google/credential")
def google_credential(request: Request, response: Response, body: dict = Body(...)) -> dict:
    """ID token từ nút «Sign in with Google»: kiểm chữ ký + nonce (cả cookie lẫn DB dùng một lần) rồi vào CÙNG
    đường nối tài khoản với luồng chuyển hướng."""
    if not oauth.configured("google"):
        raise HTTPException(404, {"kind": "google_off"})
    keys = [f"gis:{auth.ip_bucket(auth.client_ip(request))}"]
    nonce = request.cookies.get(oauth.GIS_COOKIE)
    if not nonce:                                   # không tính vào khoá: xảy ra vô tình (hai tab), kẻ gian cần token Google thật
        raise HTTPException(400, {"kind": "state"})
    with auth.attempt_locks(keys):
        wait = auth.lock_remaining(keys)
        if wait:
            raise HTTPException(429, {"kind": "locked", "seconds": wait})
        try:
            identity = oauth.verify_google_credential(body.get("credential") if isinstance(body, dict) else None, nonce)
        except oauth.OAuthError as e:
            oauth.log.warning("nút Google lỗi %s: %s", e.code, e)
            if e.code != "state":                       # lệch nonce cũng vô tình (hai tab) → không tính; sai chữ ký/trường mới tính
                auth.record_failure(keys)
            raise HTTPException(400, {"kind": e.code}) from e
        user = auth.login_with_identity("google", *identity)   # lỗi ở đây thì nonce còn nguyên, bấm lại được
        # (Audit 3) Tiêu thụ nonce nguyên tử phía máy chủ TRƯỚC khi mở phiên — chặn replay kể cả khi kẻ gian tự
        # giữ/đặt lại cookie; hai yêu cầu cùng nonce chỉ một cái qua.
        if not oauth.consume_gis_nonce(nonce):
            raise HTTPException(400, {"kind": "state"})
    response.delete_cookie(oauth.GIS_COOKIE, path=_GIS_PATH, httponly=True, **_GIS_FLAGS())    # dùng một lần
    return _login_response(response, user, request.cookies.get(auth.COOKIE)).to_json()


@app.get("/api/auth/{provider}/start")
def oauth_start(provider: str, request: Request, next: str = "/") -> RedirectResponse:
    """Nút «Googleでログイン» / «LINEでログイン» (một thẻ <a>). Chưa cấu hình khoá → về /login/ báo `provider`."""
    _oauth_provider(provider)
    if not oauth.configured(provider):
        return _login_redirect("provider")
    if not quota.oauth_start_allowed(auth.client_ip(request)):
        return _login_redirect("provider")
    url, state = oauth.start(provider, next)
    r = RedirectResponse(url, status_code=302)
    # Cookie buộc người bấm nút và người quay về là CÙNG một trình duyệt; chỉ gửi kèm các route /api/auth/
    r.set_cookie(oauth.STATE_COOKIE, state, max_age=oauth.STATE_TTL, httponly=True, path=oauth.COOKIE_PATH,
                 **_OAUTH_STATE_FLAGS())
    return r


@app.get("/api/auth/{provider}/callback")
def oauth_callback(
    provider: str, request: Request, code: str | None = None, state: str | None = None, error: str | None = None,
) -> RedirectResponse:
    """Nhà cung cấp gọi lại. LUÔN kết thúc bằng 302 (không bao giờ JSON/500 ra trình duyệt)."""
    _oauth_provider(provider)
    try:
        user, next_path = oauth.finish(provider, code, state, request.cookies.get(oauth.STATE_COOKIE), error)
        r = RedirectResponse(next_path, status_code=302)
        _login_response(r, user, request.cookies.get(auth.COOKIE))
        r.delete_cookie(oauth.STATE_COOKIE, path=oauth.COOKIE_PATH, httponly=True, **_OAUTH_STATE_FLAGS())
        return r
    except oauth.OAuthError as e:
        oauth.log.warning("đăng nhập %s lỗi %s: %s", provider, e.code, e)
        return _login_redirect(e.code)
    except Exception:
        oauth.log.exception("đăng nhập %s lỗi không lường trước", provider)
        return _login_redirect("provider")


@app.get("/api/auth/demo")
def demo_accounts() -> dict:
    """Tài khoản dùng thử dùng chung, kèm mật khẩu — CỐ Ý công khai.

    Máy chủ không khai báo thì trả danh sách rỗng và giao diện không hiện gì.
    """
    return {
        "accounts": [
            {"email": t.email, "password": t.password, "label": t.label}
            for t in demo.danh_sach()
        ],
        "scan_limit": quota.demo_limit(),
        # Giao diện cũ còn đọc: khung «お試し» hiện khi máy chủ còn bật /api/auth/trial
        "open_login": auth.OPEN_LOGIN,
    }


@app.post("/api/auth/logout")
def logout(
    response: Response,
    session: str | None = Cookie(default=None, alias=auth.COOKIE),
) -> dict:
    if session:
        auth.end_session(session)
    auth.clear_cookie(response)
    return {"ok": True}


@app.get("/api/auth/me")
def me(user: CurrentUser, request: Request) -> dict:
    """Người đang đăng nhập + hạn mức quét hôm nay (`limit`/`left` = None khi admin, không giới hạn)."""
    limit = quota.limit_for(user)
    return {
        **user.to_json(),
        "providers": auth.providers_of(user.id),
        "quota": {
            "limit": limit,
            "used": quota.used(user.id),
            "left": quota.left(user, auth.client_ip(request)),
        },
    }


# ── Cài đặt theo tài khoản (task 3.1) ─────────────────────────────────

# Tài khoản dùng thử là tài khoản CHUNG: nếu lưu ngôn ngữ/giao diện lên máy chủ thì người trước chọn
# tiếng Việt + nền tối là người sau (máy khác) cũng bị theo, mất mặc định tiếng Nhật + theo thiết bị.
# Nên với tài khoản này hai khoá đó chỉ nằm trên từng máy (localStorage), máy chủ không ghi, không trả.
_PER_DEVICE = ("lang", "theme")


def _shared_view(user: auth.User, p: dict) -> dict:
    return {**p, **{k: None for k in _PER_DEVICE}} if demo.la_demo(user.email) else p


@app.get("/api/me/prefs")
def get_prefs(user: CurrentUser) -> dict:
    """Cài đặt đầy đủ của CHÍNH người đang đăng nhập (khoá chưa đổi lấy mặc định)."""
    return _shared_view(user, prefs.get(user.id))


@app.put("/api/me/prefs")
def put_prefs(user: CurrentUser, body: dict = Body(...)) -> dict:
    """Đổi một vài khoá (các khoá không gửi giữ nguyên). Khoá lạ / sai kiểu → 400."""
    if demo.la_demo(user.email) and isinstance(body, dict):
        body = {k: v for k, v in body.items() if k not in _PER_DEVICE}
    try:
        return _shared_view(user, prefs.update(user.id, body))
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


# ── Từ điển sửa lỗi theo người dùng (task 3.3) ─────────────────────────

@app.get("/api/dict")
def get_dict(user: CurrentUser) -> dict:
    """Từ điển của CHÍNH người đang đăng nhập (tên đối tác là dữ liệu tài chính: không bao giờ chung)."""
    return {"entries": corrections.list_entries(user.id)}


@app.post("/api/dict/learn")
def dict_learn(user: CurrentUser, body: dict = Body(...)) -> dict:
    """Học «sai → đúng» từ một lần người dùng sửa ô. Cùng khoá thì cập nhật và tăng `hits`."""
    try:
        return corrections.learn(user.id, body.get("field"), body.get("wrong"), body.get("right"))
    except corrections.DictError as e:
        raise HTTPException(400, str(e)) from e


@app.delete("/api/dict/{entry_id}")
def dict_delete(entry_id: int, user: CurrentUser) -> dict:
    if not corrections.delete(user.id, entry_id):
        raise HTTPException(404, "Không có mục này")
    return {"deleted": entry_id}


@app.delete("/api/dict")
def dict_clear(user: CurrentUser) -> dict:
    """Xoá HẾT từ điển của người này."""
    return {"deleted": corrections.clear(user.id)}


# ── Không gian làm việc & mặt sổ ─────────────────────────────────────

@app.post("/api/ws")
def create_ws(user: CurrentUser, body: dict | None = Body(None)) -> dict:
    """Tạo hồ sơ mới. Có thể đặt tên ngay (`book_name`); không có thì để trống, đặt sau cũng được."""
    name = (body or {}).get("book_name", "")
    return workspace.to_json(workspace.create(owner=user.id, book_name=name if isinstance(name, str) else ""))


@app.get("/api/ws")
def list_ws(user: CurrentUser) -> dict:
    """Workspace của CHÍNH người đang đăng nhập — mới nhất trước.

    Có cái này thì xoá bộ nhớ trình duyệt hay đổi máy vẫn tìm lại được việc
    đang làm dở, không bị mồ côi dữ liệu.
    """
    out = []
    for ws in workspace.list_for(user.id):
        stats = results.case_stats(ws, results.load_all(ws.id))
        out.append({
            "id": ws.id,
            "book_name": ws.book_name,
            "created_at": ws.created_at,
            # «Lần sửa cuối» tính cả việc sửa ô trong bảng (ghi vào file kết quả, không đụng meta.json)
            "updated_at": max(ws.updated_at, stats.pop("results_updated_at")),
            "archived": ws.archived,
            "sheets": len(ws.sheets),
            "scanned": sum(1 for s in ws.sheets if s.scanned),
            **stats,                          # rows, need, confirmed — theo review.py
        })
    return {"workspaces": out}


@app.get("/api/ws/{ws_id}")
def get_ws(ws_id: str, user: CurrentUser) -> dict:
    """Workspace + MỌI kết quả đã quét (khoá theo mặt sổ).

    Nhờ trả kèm kết quả mà F5 hay khởi động lại server vẫn thấy lại những gì đã
    quét — trước đây quét mặt mới là mất sạch kết quả các mặt cũ.
    """
    ws = _ws(ws_id, user)
    return {**workspace.to_json(ws), "results": results.load_all(ws_id)}


@app.patch("/api/ws/{ws_id}")
def rename_book(ws_id: str, user: CurrentUser, body: dict = Body(...)) -> dict:
    """Đổi tên hồ sơ (`book_name`) và/hoặc cất/mở lại (`archived`). Trường nào không gửi thì giữ nguyên."""
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        if "book_name" in body:
            ws.book_name = str(body["book_name"] or "")[: workspace.BOOK_NAME_MAX]
        if "archived" in body:
            if not isinstance(body["archived"], bool):
                raise HTTPException(400, "archived phải là true hoặc false")
            ws.archived = body["archived"]
        ws.save()
        return workspace.to_json(ws)


@app.delete("/api/ws/{ws_id}")
def delete_ws(ws_id: str, user: CurrentUser) -> dict:
    """Xoá HẲN hồ sơ (ảnh lẫn kết quả). Chỉ chủ sở hữu; hồ sơ của người khác → 404."""
    ws = _ws(ws_id, user)
    jobs.cancel_all(ws_id)
    workspace.delete(ws)
    return {"deleted": ws_id}


@app.post("/api/ws/{ws_id}/sheets")
async def add_sheets(
    ws_id: str, files: list[UploadFile], user: CurrentUser, auto: bool = True
) -> dict:
    """Tải file lên. PDF nhiều trang được TÁCH thành nhiều mặt sổ độc lập.

    Trả lời NGAY với các thẻ mặt sổ ở trạng thái "queued"; việc nặng (tách trang, lưu ảnh,
    tự xoay/cắt) chạy ở luồng nền và giao diện hỏi lại `GET /api/ws/:id/sheets` để vẽ tiến độ.
    `auto=false` tắt bước tự xoay/cắt. File lỗi không làm hỏng cả lô: các file tốt vẫn được
    nhận, file xấu nằm trong `errors`; chỉ khi KHÔNG file nào nhận được mới trả 400.
    """
    ws = _ws(ws_id, user)
    # Đọc hết file trước: khoá của hồ sơ là RLock theo LUỒNG, không được giữ qua một `await`
    uploads = [(f.filename or "file", await f.read()) for f in files]
    added: list[workspace.Sheet] = []
    errors: list[dict] = []
    with workspace.locked(ws_id):
        for name, data in uploads:
            try:
                made, job = workspace.prepare_upload(ws, name, data, auto=auto)
            except ValueError as e:
                errors.append({"file": name, "message": str(e)})
                continue
            added += made
            imgjobs.submit(workspace.process_upload, job)
        if errors and not added:
            raise HTTPException(400, errors[0]["message"])
        return {"added": [s.id for s in added], "errors": errors, **workspace.to_json(ws)}


@app.get("/api/ws/{ws_id}/sheets")
def list_sheets(ws_id: str, user: CurrentUser) -> dict:
    """Danh sách mặt sổ (không kèm kết quả quét) — nhẹ, để giao diện hỏi lại mỗi giây
    trong lúc nền còn đang xử lý."""
    return workspace.to_json(_ws(ws_id, user))


@app.post("/api/ws/{ws_id}/autoprep")
def autoprep_sheets(ws_id: str, user: CurrentUser, body: dict = Body(...)) -> dict:
    """Cho máy tự xoay + cắt gọn những mặt sổ ĐÃ CÓ (nhập trước khi có tính năng này).

    Chạy nền như lúc nhập file. Mặt đã quét bị BỎ QUA trừ khi `force`: ảnh đổi thì kết quả
    cũ không còn khớp, phải quét lại.
    """
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        ids = body.get("sheet_ids") or []
        if not ids:
            raise HTTPException(400, "Chưa chọn mặt sổ nào")
        force = bool(body.get("force"))
        queued, skipped = [], []
        for sid in ids:
            s = _sheet_ready(ws, sid)
            if s.scanned and not force:
                skipped.append(sid)
                continue
            s.status = "analyzing"
            queued.append(sid)
        if queued:
            ws.save()
            imgjobs.submit(workspace.autoprep_sheets, ws.id, queued)
        return {"queued": queued, "skipped": skipped, **workspace.to_json(ws)}


@app.delete("/api/ws/{ws_id}/sheets/{sheet_id}")
def delete_sheet(ws_id: str, sheet_id: str, user: CurrentUser) -> dict:
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        workspace.remove(ws, sheet_id)
        results.drop(ws_id, sheet_id)
        return {**workspace.to_json(ws), "results": results.load_all(ws_id)}


@app.patch("/api/ws/{ws_id}/sheets/{sheet_id}")
def rename_sheet(
    ws_id: str,
    sheet_id: str,
    user: CurrentUser,
    body: dict = Body(...),
) -> dict:
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        _sheet(ws, sheet_id).name = str(body.get("name", ""))[:80]
        ws.save()
        return workspace.to_json(ws)


@app.post("/api/ws/{ws_id}/reorder")
def reorder_sheets(ws_id: str, user: CurrentUser, body: dict = Body(...)) -> dict:
    """Sắp lại thứ tự mặt sổ (kéo thả ở cột trái).

    Cột kết quả tự đi theo vì nó luôn lặp theo `ws.sheets`.
    """
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        order = body.get("sheet_ids") or []
        known = {s.id: s for s in ws.sheets}
        if sorted(order) != sorted(known):
            raise HTTPException(400, "Danh sách thứ tự không khớp với các mặt sổ hiện có")
        ws.sheets = [known[i] for i in order]
        ws.save()
        return {**workspace.to_json(ws), "results": results.load_all(ws_id)}


@app.post("/api/ws/{ws_id}/dup-ok")
def dup_ok(ws_id: str, user: CurrentUser, body: dict = Body(...)) -> dict:
    """「Không phải trùng」: người dùng đã so hai mặt sổ và xác nhận chúng là hai trang khác nhau
    (task 1.7). Id lạ hoặc hai id giống nhau → 400."""
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        a, b = body.get("a"), body.get("b")
        if not isinstance(a, str) or not isinstance(b, str):
            raise HTTPException(400, "Thiếu mã hai mặt sổ")
        try:
            workspace.mark_not_duplicate(ws, a, b)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        return workspace.to_json(ws)


@app.get("/api/ws/{ws_id}/sheets/{sheet_id}/image")
def sheet_image(
    request: Request,
    ws_id: str,
    sheet_id: str,
    user: CurrentUser,
    thumb: bool = False,
    v: str = "",
):
    """Ảnh hiện tại của mặt sổ (đã áp dụng xoay/cắt). `v` để phá cache trình duyệt."""
    ws = _ws(ws_id, user)
    sheet = _sheet(ws, sheet_id)
    path = workspace.view_path(ws.id, sheet, thumb)
    if not path.is_file():
        raise HTTPException(404, "Chưa có ảnh")
    # Cố ý KHÔNG `immutable`/`max-age`: đây là ảnh sổ ngân hàng, có thể xem trên máy dùng chung ở văn phòng; max-age cho
    # trình duyệt đưa ảnh ra từ bộ nhớ đệm mà không hỏi máy chủ, tức không kiểm đăng nhập. `no-cache` + ETag (FileResponse tự
    # gắn) thì xem lại chỉ tốn một yêu cầu 304 không thân, mà phiên vẫn được kiểm mỗi lần.
    response = FileResponse(path, media_type="image/jpeg" if path.suffix == ".jpg" else "image/png",
                            headers={"Cache-Control": "private, no-cache"}, stat_result=path.stat())
    # Starlette gắn ETag nhưng KHÔNG tự trả 304 cho FileResponse (chỉ StaticFiles làm): tự so ở đây.
    etag = response.headers.get("etag", "")
    # Proxy có thể đổi "abc" thành W/"abc": so không tính tiền tố yếu ở cả hai phía
    sent = [t.strip().removeprefix("W/") for t in request.headers.get("if-none-match", "").split(",")]
    if etag and (etag.removeprefix("W/") in sent or "*" in sent):
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": "private, no-cache"})
    return response


# ── Chỉnh ảnh: xoay (nhiều mặt) / cắt (một mặt) ──────────────────────

@app.post("/api/ws/{ws_id}/rotate")
def rotate_sheets(ws_id: str, user: CurrentUser, body: dict = Body(...)) -> dict:
    """Xoay THẬT nhiều mặt sổ cùng lúc — dùng cho Ctrl/Shift chọn nhiều."""
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        degrees = int(body.get("degrees", 90))
        if degrees % 90 != 0:
            raise HTTPException(400, "Chỉ xoay theo bội số 90°")
        ids = body.get("sheet_ids") or []
        if not ids:
            raise HTTPException(400, "Chưa chọn mặt sổ nào")
        for sid in ids:
            workspace.rotate(ws, _sheet_ready(ws, sid), degrees % 360)
        ws.save()
        return workspace.to_json(ws)


@app.post("/api/ws/{ws_id}/crop")
def crop_sheet(ws_id: str, user: CurrentUser, body: dict = Body(...)) -> dict:
    """Cắt — CHỈ nhận đúng một mặt sổ (vùng cắt của ảnh này không hợp ảnh khác)."""
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        ids = body.get("sheet_ids") or []
        if len(ids) != 1:
            raise HTTPException(
                400, "Cắt chỉ áp dụng cho một mặt sổ — hãy chọn đúng một ảnh."
            )
        box = body.get("box") or {}
        try:
            rect = (
                float(box["left"]), float(box["top"]),
                float(box["right"]), float(box["bottom"]),
            )
        except (KeyError, TypeError, ValueError) as e:
            raise HTTPException(400, "Vùng cắt không hợp lệ") from e
        try:
            workspace.crop(ws, _sheet_ready(ws, ids[0]), rect)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        ws.save()
        return workspace.to_json(ws)


@app.post("/api/ws/{ws_id}/perspective")
def warp_sheet(ws_id: str, user: CurrentUser, body: dict = Body(...)) -> dict:
    """Nắn phối cảnh — CHỈ một mặt sổ (4 góc của ảnh này không hợp ảnh khác)."""
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        ids = body.get("sheet_ids") or []
        if len(ids) != 1:
            raise HTTPException(
                400, "Nắn phối cảnh áp dụng cho một mặt sổ — hãy chọn đúng một ảnh."
            )
        def diem(raw) -> list[tuple[float, float]]:
            return [(float(p[0]), float(p[1])) for p in raw or []]

        try:
            quad = diem(body.get("corners"))
            mids = diem(body.get("mids"))       # điểm giữa cạnh, có thể bỏ trống
        except (TypeError, ValueError, IndexError) as e:
            raise HTTPException(400, "Toạ độ các điểm không hợp lệ") from e

        try:
            workspace.perspective(ws, _sheet_ready(ws, ids[0]), quad, mids or None)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        ws.save()
        return workspace.to_json(ws)


@app.post("/api/ws/{ws_id}/adjust")
def adjust_sheets(ws_id: str, user: CurrentUser, body: dict = Body(...)) -> dict:
    """Nghiêng tinh + độ sáng + độ tương phản. Áp cho mọi mặt đang chọn."""
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        ids = body.get("sheet_ids") or []
        if not ids:
            raise HTTPException(400, "Chưa chọn mặt sổ nào")
        try:
            fine = float(body.get("fine_deg", 0) or 0)
            bright = float(body.get("brightness", 1) or 1)
            contrast = float(body.get("contrast", 1) or 1)
        except (TypeError, ValueError) as e:
            raise HTTPException(400, "Giá trị chỉnh ảnh không hợp lệ") from e

        if not (-20 <= fine <= 20):
            raise HTTPException(400, "Nghiêng tinh chỉ trong khoảng ±20°")
        if not (0.3 <= bright <= 2.5) or not (0.3 <= contrast <= 2.5):
            raise HTTPException(400, "Độ sáng/tương phản chỉ trong khoảng 0.3–2.5")

        for sid in ids:
            workspace.adjust(
                ws, _sheet_ready(ws, sid),
                fine_deg=fine, brightness=bright, contrast=contrast,
            )
        ws.save()
        return workspace.to_json(ws)


@app.post("/api/ws/{ws_id}/undo")
def undo_sheet(ws_id: str, user: CurrentUser, body: dict = Body(...)) -> dict:
    """Hoàn tác MỘT bước chỉnh ảnh — cứu cú bấm nhầm「Về ảnh gốc」."""
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        ids = body.get("sheet_ids") or []
        if len(ids) != 1:
            raise HTTPException(400, "Hoàn tác áp dụng cho một mặt sổ đang xem")
        try:
            workspace.undo(ws, _sheet_ready(ws, ids[0]))
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        ws.save()
        return workspace.to_json(ws)


@app.post("/api/ws/{ws_id}/reset")
def reset_sheets(ws_id: str, user: CurrentUser, body: dict = Body(...)) -> dict:
    """Trả ảnh về bản gốc — hoàn tác mọi lần xoay/cắt."""
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        for sid in body.get("sheet_ids") or []:
            workspace.reset_sheet(ws, _sheet_ready(ws, sid))
        ws.save()
        return workspace.to_json(ws)



@app.get("/api/ws/{ws_id}/sheets/{sheet_id}/rowmap")
def sheet_rowmap(ws_id: str, sheet_id: str, user: CurrentUser, rows: int = 0) -> dict:
    """Ước lượng dải ảnh của từng dòng — để click dòng là khoanh đúng chỗ.

    Chạy bằng thuật toán trên ảnh có sẵn nên $0 và dùng được cho cả những mặt sổ
    đã quét từ trước. Xem `api/rowmap.py` để biết giới hạn.
    """
    from PIL import Image

    ws = _ws(ws_id, user)
    sheet = _sheet(ws, sheet_id)
    if rows <= 0:
        # Trả ĐỦ khoá như đường thường: giao diện đọc `x0`/`x1` để vẽ vệt, thiếu
        # là vệt kéo hết bề ngang ảnh (kể cả mặt bàn) mà không báo lỗi gì.
        return {"bands": [], "exact": False, "skew_deg": 0.0, "x0": 0.0, "x1": 1.0}
    img = Image.open(sheet.dir(ws.id) / "current.png")
    img.load()
    found = rowmap.bands_for(img, rows)
    found.pop("peaks", None)        # chỉ dùng nội bộ cho bước ghép dòng (rowanchors)
    return found


class RowAnchorRequest(BaseModel):
    image_revision: str = Field(max_length=128)
    rows: list[dict] = Field(max_length=500)


@app.post("/api/ws/{ws_id}/sheets/{sheet_id}/rowmap")
def anchored_rowmap(ws_id: str, sheet_id: str, user: CurrentUser, body: RowAnchorRequest) -> dict:
    """Match current review rows to local OCR; no model call or scan-cache change."""
    from PIL import Image

    ws = _ws(ws_id, user)
    sheet = _sheet(ws, sheet_id)
    if body.image_revision != sheet.sha256:
        raise HTTPException(409, "Image changed; reload row positions")
    path = sheet.dir(ws.id) / "current.png"
    with Image.open(path) as image:
        geometry = rowmap.bands_for_rows(image, body.rows)
    located = rowanchors.locate(path, sheet.sha256, body.rows, geometry)
    if body.image_revision != sheet.sha256:
        raise HTTPException(409, "Image changed; reload row positions")
    return {**located, "image_revision": body.image_revision}


@app.put("/api/ws/{ws_id}/results/{sheet_id}")
def save_result(
    ws_id: str,
    sheet_id: str,
    user: CurrentUser,
    body: dict = Body(...),
) -> dict:
    """Lưu bản ĐÃ SỬA TAY của một mặt sổ (autosave từ trình duyệt).

    Trình duyệt gửi nguyên các khối đang hiện trên màn hình. Không cố gộp hay
    hoà giải với bản cũ: cái người dùng đang nhìn thấy mới là bản đúng.
    """
    ws = _ws(ws_id, user)
    _sheet(ws, sheet_id)                      # mặt sổ phải còn tồn tại

    blocks = body.get("blocks")
    if not isinstance(blocks, list):
        raise HTTPException(400, "Thiếu danh sách khối dòng")
    for b in blocks:
        if not isinstance(b, dict) or not isinstance(b.get("rows"), list):
            raise HTTPException(400, "Khối dòng không đúng định dạng")

    # Có khoá `link_ok` (kể cả null) thì ghi/xoá; không có thì giữ nguyên bản đã lưu
    extra = {"link_ok": body["link_ok"]} if "link_ok" in body else {}
    try:
        return results.save_edits(ws_id, sheet_id, blocks, **extra)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e


@app.post("/api/ws/{ws_id}/sample")
def add_sample(ws_id: str, user: CurrentUser) -> dict:
    """Thêm sổ MẪU (dữ liệu giả lập) + kết quả dựng sẵn. Không gọi model."""
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        added = sample.add_to(ws)
        return {
            "added": added,
            **workspace.to_json(ws),
            "results": results.load_all(ws_id),
        }


@app.post("/api/ws/{ws_id}/sample-books")
def add_sample_books(ws_id: str, user: CurrentUser) -> dict:
    """Thêm ảnh chụp sổ THẬT làm mẫu (chưa quét). Quét chúng không gọi model — xem `sample.add_books`."""
    _ws(ws_id, user)
    with workspace.locked(ws_id):
        added = sample.add_books(ws_id)
        ws = _ws(ws_id, user)
        return {
            "added": added,
            **workspace.to_json(ws),
            "results": results.load_all(ws_id),
        }


# ── Cắt nhanh thông minh (thuật toán, KHÔNG gọi model nên $0) ────────

@app.get("/api/ws/{ws_id}/sheets/{sheet_id}/autofix")
def autofix_plan(ws_id: str, sheet_id: str, user: CurrentUser) -> dict:
    """Đề xuất các bước chỉnh, chưa áp dụng gì."""
    from PIL import Image

    ws = _ws(ws_id, user)
    sheet = _sheet_ready(ws, sheet_id)
    img = Image.open(sheet.dir(ws.id) / "current.png")
    img.load()
    return autofix.plan(img)


@app.post("/api/ws/{ws_id}/autofix")
def autofix_apply(ws_id: str, user: CurrentUser, body: dict = Body(...)) -> dict:
    """Áp dụng kế hoạch cắt nhanh cho MẶT SỔ đang xem."""
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        ids = body.get("sheet_ids") or []
        if len(ids) != 1:
            raise HTTPException(400, "Cắt nhanh áp dụng cho mặt sổ đang xem")
        sheet = _sheet_ready(ws, ids[0])

        steps = body.get("steps") or []
        if not steps:
            raise HTTPException(400, "Không có bước nào để áp dụng")

        try:
            for i, st in enumerate(steps):
                kind = st.get("kind")
                # Chỉ bước ĐẦU chụp ảnh hoàn tác (snapshot=i==0) — để một lần bấm
                # "Hoàn tác" trả về đúng trạng thái TRƯỚC khi cắt nhanh, chứ không
                # phải về giữa chừng chuỗi bước.
                if kind == "rotate":
                    workspace.rotate(ws, sheet, int(st["degrees"]) % 360, snapshot=i == 0)
                elif kind == "tilt":
                    workspace.adjust(ws, sheet, fine_deg=float(st["degrees"]), snapshot=i == 0)
                elif kind == "crop":
                    b = st["box"]
                    workspace.crop(
                        ws, sheet,
                        (float(b["left"]), float(b["top"]), float(b["right"]), float(b["bottom"])),
                        snapshot=i == 0,
                    )
                else:
                    raise HTTPException(400, f"Bước không hiểu: {kind}")
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

        ws.save()
        return workspace.to_json(ws)


@app.post("/api/ws/{ws_id}/split")
def split_sheet(ws_id: str, user: CurrentUser, body: dict = Body(...)) -> dict:
    """Tách 1 ảnh chứa 2 sổ thành 2 mặt sổ riêng (trái / phải)."""
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        ids = body.get("sheet_ids") or []
        if len(ids) != 1:
            raise HTTPException(400, "Tách áp dụng cho mặt sổ đang xem")
        try:
            workspace.split_at(ws, _sheet_ready(ws, ids[0]), float(body.get("x", 0.5)))
        except (ValueError, TypeError) as e:
            raise HTTPException(400, str(e)) from e
        ws.save()
        return workspace.to_json(ws)


# ── Quét ─────────────────────────────────────────────────────────────

def _scan_plan(ws: workspace.Workspace, body: dict) -> tuple[list[str], list[workspace.Sheet], list[str]]:
    """Mặt sổ cần quét: bỏ id lạ, sắp theo thứ tự đang thấy. Dùng chung cho quét thật và ước tính."""
    ids = body.get("sheet_ids")
    if not isinstance(ids, list) or not ids or not all(isinstance(x, str) for x in ids):
        raise HTTPException(400, "Chưa chọn mặt sổ nào để quét")
    order = {s.id: i for i, s in enumerate(ws.sheets)}
    ids = sorted({s for s in ids if s in order}, key=lambda s: order[s])
    sheets = [_sheet(ws, sid) for sid in ids]
    return ids, sheets, [str(s.scan_path(ws.id)) for s in sheets]


def _scan_units(paths: list[str], no_cache: bool) -> list[dict]:
    """Mỗi mặt: {"pages", "free" (không gọi model), "bad" (hỏng, cũng không gọi model)}.
    Trang tốn tiền = pages - free - bad.

    Một nơi duy nhất quyết "trang nào tốn tiền" — cả hạn mức dùng thử lẫn ước tính
    đều dùng, để hai bên không lệch nhau. `no_cache` bỏ qua cache nhưng ảnh mẫu
    vẫn đọc sẵn (xem `_extract_single`), nên chỉ ảnh mẫu còn miễn phí.
    """
    return [
        {"pages": c["units"], "free": c["sample"] if no_cache else c["free"], "bad": c["bad"]}
        for c in cache_status(paths)
    ]


@app.post("/api/ws/{ws_id}/scan/estimate")
def estimate_scan(ws_id: str, user: CurrentUser, request: Request, body: dict = Body(...)) -> dict:
    """Báo trước một lần quét tốn gì. Chỉ đọc: không đổi dữ liệu, không gọi model."""
    ws = _ws(ws_id, user)
    ids, _sheets, paths = _scan_plan(ws, body)
    per = _scan_units(paths, bool(body.get("no_cache")))
    pages = sum(c["pages"] for c in per)
    free = sum(c["free"] for c in per)
    bad = sum(c["bad"] for c in per)
    new = pages - free - bad
    model = _resolve_model()
    usd = estimate_pages_usd(model, new)
    st = quota.status(user, auth.client_ip(request))
    return {
        "pages": pages,
        "free": free,
        "bad": bad,
        "new": new,
        "est_usd": None if usd is None else round(usd, 4),
        "model": model,
        # Hạn mức chung mọi loại tài khoản (tên cũ giữ cho giao diện): khoá đang chặt nhất; admin → None
        "demo_left": None if st is None else st["left"],
        "demo_limit": None if st is None else st["limit"],
        "per_sheet": [{"id": i, "pages": c["pages"], "free": c["free"], "bad": c["bad"]} for i, c in zip(ids, per)],
    }


def _warm_words(ws_id: str, sheets: list) -> None:
    """Sau khi quét xong: xếp việc đọc trước chữ cho từng mặt sổ vừa quét (xem `rowanchors.warm`)."""
    for s in sheets:
        imgjobs.submit(rowanchors.warm, s.dir(ws_id) / "current.png", s.sha256, low=True)


def _unmark_scanned(ws_id: str, before: dict[str, str]) -> None:
    """Mặt không đọc được: trả lại dấu ảnh của lần đọc TRƯỚC (`before`: id → sha), vì bảng vẫn là kết quả lần đó."""
    with workspace.locked(ws_id):
        ws = workspace.load(ws_id)
        if ws is None or not before:
            return                      # hồ sơ đã bị xoá trong lúc quét
        for s in ws.sheets:
            if s.id in before:
                s.scanned_sha = before[s.id]
                s.match_scanned()
        ws.save()


@app.post("/api/ws/{ws_id}/scan")
def start_scan(ws_id: str, user: CurrentUser, request: Request, body: dict = Body(...)) -> dict:
    """Quét đúng những mặt sổ người dùng chọn, theo thứ tự họ đang thấy."""
    ws = _ws(ws_id, user)
    with workspace.locked(ws_id):
        ids, sheets, paths = _scan_plan(ws, body)

        # Hạn mức quét thật theo ngày (api/quota.py): chặn một người quét hết hạn mức gọi mô hình của cả ngày.
        # Chỉ tính trang THẬT SỰ gọi mô hình: ảnh sổ mẫu và trang đã có cache thì không (quét lại trang
        # đã trả tiền không được trừ lượt).
        ip = auth.client_ip(request)
        st = quota.status(user, ip)
        no_cache = bool(body.get("no_cache"))
        real = 0
        for sh, c in zip(sheets, _scan_units(paths, no_cache)):
            real += c["pages"] - c["free"] - c["bad"]
            if sh.status != "ready":
                real += c["bad"]        # đang xử lý nền: chưa có file để biết hỏng hay không → tính 1 như trước
        if st is not None and real > st["left"]:
            raise HTTPException(429, {"kind": "demo_quota", **st})
        if any(s.status != "ready" for s in sheets):
            raise HTTPException(409, {"kind": "not_ready"})

        # Giữ chỗ NGUYÊN TỬ ngay trước khi tạo job: kiểm ở trên chỉ để báo sớm, còn hai hồ sơ
        # (hai khoá khác nhau) cùng quét có thể cùng thấy "còn đủ" → phải giữ trên MỌI khoá trong một giao dịch.
        giu = st is not None and real > 0
        keys, day = quota.key_names(user, ip), quota.today()
        if giu and not quota.reserve(user, ip, real, day):
            raise HTTPException(429, {"kind": "demo_quota", **(quota.status(user, ip) or st)})
        try:
            job = jobs.create(ws.id, ids, paths, names=[s.name for s in sheets])
            if giu:
                job.reserved, job.reserved_for, job.reserved_day = real, keys, day    # lỗi sớm thì job tự hoàn
            if rowanchors.local_ocr_enabled():
                # Khoá nhớ đệm giống hệt route rowmap: (current.png, sha256). Xếp vào hàng nền một luồng.
                job.after.append(lambda ws_id=ws.id, sheets=list(sheets): _warm_words(ws_id, sheets))
            # Cờ "đã quét" đặt ngay bên dưới, TRƯỚC khi quét xong (người dùng chỉnh ảnh giữa chừng thì nó tự tắt).
            # Mặt nào rốt cuộc không đọc được thì gỡ cờ, trừ mặt vốn đã quét từ trước: kết quả cũ vẫn khớp ảnh.
            fresh = {s.id: s.scanned_sha for s in sheets if not s.scanned}
            job.on_unread = lambda ids, ws_id=ws.id: _unmark_scanned(ws_id, {i: fresh[i] for i in ids if i in fresh})
            jobs.start(job, use_cache=not no_cache)
        except BaseException:
            if giu:
                quota.refund(keys, real, day)
            raise
        for s in sheets:
            s.mark_scanned()
        ws.save()
        return jobs.to_json(job)


def _job(job_id: str, user: auth.User):
    """Job của workspace thuộc người đang đăng nhập, ngược lại coi như không có.

    Tiến độ quét cũng là dữ liệu sổ (tên ngân hàng, số dòng) nên phải khoá y
    như workspace.
    """
    job = jobs.get(job_id)
    if not job or not (ws := workspace.load(job.ws_id)) or ws.owner != user.id:
        raise HTTPException(404, "Không tìm thấy lần quét")
    return job


@app.get("/api/ws/{ws_id}/jobs/active")
def active_job(ws_id: str, user: CurrentUser) -> dict:
    """Lần quét đang chạy của hồ sơ (nếu có) — F5 xong giao diện hỏi để nối lại tiến độ."""
    ws = _ws(ws_id, user)
    job = jobs.active_for(ws.id)
    return {"job": jobs.to_json(job) if job else None}


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str, user: CurrentUser) -> dict:
    return jobs.to_json(_job(job_id, user))


@app.post("/api/jobs/{job_id}/cancel")
def cancel_job(job_id: str, user: CurrentUser) -> dict:
    """Dừng lần quét: mặt đang đọc thì đọc nốt, mặt chưa đọc thì thôi và được hoàn lượt."""
    job = _job(job_id, user)
    jobs.cancel(job)
    return jobs.to_json(job)


@app.get("/api/jobs/{job_id}/events")
async def events(job_id: str, user: CurrentUser):
    """SSE: đẩy tiến độ từng mặt sổ về trình duyệt theo thời gian thực."""
    job = _job(job_id, user)

    async def gen():
        # jobs.stream là generator ĐỒNG BỘ (có timeout chặn) → chạy ở threadpool
        # để không khoá vòng lặp async của server.
        it = jobs.stream(job)
        while True:
            event = await asyncio.to_thread(lambda: next(it, None))
            if event is None:
                break
            yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# ── Xuất file ────────────────────────────────────────────────────────

def _safe_name(name: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|]', "", name).strip()
    return cleaned[:60] or "tsucho"


def _disposition(filename: str) -> str:
    """Header tải file chịu được tên tiếng Việt/Nhật.

    Header HTTP chỉ mã hoá được latin-1, nên `filename="Sổ 通帳.csv"` làm server
    đổ 500. Chuẩn RFC 5987 giải quyết: gửi kèm `filename*=UTF-8''<percent-encode>`
    và để `filename=` là bản ASCII cho trình duyệt cũ.
    """
    ascii_name = filename.encode("ascii", "ignore").decode().strip() or "tsucho"
    quoted = quote(filename, safe="")
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quoted}"


def _split_by_sheet(accounts: list[dict], names: dict[str, str]) -> list[dict]:
    """Cắt lại thành từng MẶT SỔ để mỗi mặt ra một tab Excel riêng.

    Giữ nguyên thứ tự dòng. Một mặt sổ chứa 2 sổ khác nhau thì thành 2 khối,
    nhưng vẫn nằm cùng một tab (đúng như người dùng nhìn thấy mặt sổ đó).
    """
    order: list[str] = []
    groups: dict[str, dict] = {}
    for acc in accounts:
        for tx in acc["transactions"]:
            sid = tx.get("sheet_id") or "?"
            if sid not in groups:
                order.append(sid)
                groups[sid] = {
                    "bank_name": acc.get("bank_name"),
                    "store_no": acc.get("store_no"),
                    "account_no": acc.get("account_no"),
                    "holder": acc.get("holder"),
                    "sheet_title": names.get(sid) or sid,
                    "transactions": [],
                }
            groups[sid]["transactions"].append(tx)
    return [groups[s] for s in order]


EXPORT_STRUCTURES = ("per_sheet", "per_account", "merged")


def _account_title(bank_name: str | None, account_no: str) -> str:
    """Tên tab cho một tài khoản: «ngân hàng 口座番号». Tab Excel dài tối đa 28 ký tự (xem `export._sheet_title`)
    nên nếu quá dài thì cắt TÊN NGÂN HÀNG chứ không cắt số tài khoản — số mới là thứ phân biệt các tab."""
    room = 28 - len(account_no) - 1
    if not bank_name:
        return account_no
    return f"{bank_name[:max(room, 0)]} {account_no}" if room > 0 else account_no


def _group_by_account(accounts: list[dict], names: dict[str, str]) -> list[dict]:
    """Gom các mặt sổ cùng MỘT TÀI KHOẢN thành một sheet (task 2.4), theo thứ tự xuất hiện đầu tiên ở cột trái.

    - Có số tài khoản: cùng `(bank_name, account_no)` thì chung một sheet, kể cả khi các mặt không đứng liền nhau
      (mặt ①, ③ của sổ A xen mặt ② của sổ B ⇒ A một sheet gồm ①③, B một sheet).
    - Không có số tài khoản (ảnh lẻ không bìa): không biết mặt nào cùng sổ nên MỖI MẶT một sheet, giống `per_sheet`.
    - Chỗ nối giữa hai mặt trong cùng sheet luôn được đánh `block_start` (kể cả khi client không gửi dấu này) — chuỗi
      số dư tính theo từng khối, không được nối ngầm xuyên mặt rồi báo lỗi giả ở dòng đầu mặt sau.
    """
    order: list[tuple] = []
    groups: dict[tuple, dict] = {}
    last_sheet: dict[tuple, str] = {}
    for ai, acc in enumerate(accounts):
        bank = (acc.get("bank_name") or "").strip() or None
        number = (acc.get("account_no") or "").strip() or None
        for tx in acc["transactions"]:
            sid = tx.get("sheet_id") or "?"
            key = ("account", bank, number) if number else ("sheet", sid, None)
            if key not in groups:
                order.append(key)
                groups[key] = {
                    "bank_name": acc.get("bank_name"),
                    "store_no": acc.get("store_no"),
                    "account_no": acc.get("account_no"),
                    "holder": acc.get("holder"),
                    "sheet_title": _account_title(bank, number) if number else (names.get(sid) or sid),
                    "transactions": [],
                }
            g = groups[key]
            for field in ("store_no", "holder"):          # mặt đầu thiếu tên chủ mà mặt sau có thì lấy của mặt sau
                if not g.get(field) and acc.get(field):
                    g[field] = acc[field]
            if key in last_sheet and last_sheet[key] != (ai, sid):
                tx = {**tx, "block_start": True}
            last_sheet[key] = (ai, sid)
            g["transactions"].append(tx)
    return [groups[k] for k in order]


@app.post("/api/ws/{ws_id}/export")
def export(ws_id: str, user: CurrentUser, body: dict = Body(...)):
    """Xuất theo tuỳ chọn người dùng.

    Ở mức WORKSPACE chứ không phải một lần quét: kết quả được tích luỹ theo từng
    mặt sổ, nên xuất phải lấy toàn bộ những gì đã quét, kể cả quét ở nhiều lượt.
    `accounts` do frontend gửi lên để xuất ĐÚNG cái người dùng đang thấy — kể cả
    các ô họ vừa sửa tay trong bảng review.
    """
    ws = _ws(ws_id, user)

    fmt = body.get("format", "xlsx")
    if fmt not in ("xlsx", "csv"):
        raise HTTPException(400, "format chỉ nhận xlsx hoặc csv")

    accounts = body.get("accounts")
    if not accounts:
        accounts = results.to_accounts(ws, results.load_all(ws_id))

    keep = body.get("sheet_ids")          # None = lấy hết
    if keep:
        keep_set = set(keep)
        accounts = [
            {**a, "transactions": rows}
            for a in accounts
            if (rows := [t for t in a["transactions"] if t.get("sheet_id") in keep_set])
        ]
    if not accounts:
        raise HTTPException(400, "Phạm vi đã chọn không có dòng nào để xuất")

    book = _safe_name(body.get("name") or ws.book_name or "tsucho")
    add_total = bool(body.get("add_total"))

    structure = body.get("structure")
    if structure is not None and structure not in EXPORT_STRUCTURES:
        raise HTTPException(400, "structure chỉ nhận per_sheet, per_account hoặc merged")
    if structure == "per_sheet":
        names = {s.id: s.name for s in ws.sheets}
        accounts = _split_by_sheet(accounts, names)
    elif structure == "per_account":
        accounts = _group_by_account(accounts, {s.id: s.name for s in ws.sheets})
    elif structure == "merged":
        # KHÔNG đặt điều kiện len(accounts) > 1: các khối cùng ngân hàng và cùng
        # số tài khoản đã được gộp từ trước, nên nhiều mặt sổ vẫn có thể ra đúng
        # một account — mà vẫn cần dòng phân cách để biết dòng nào của file nào.
        # "Gộp chung một bảng" phải ra ĐÚNG MỘT bảng. Trước đây chỉ dựa vào việc
        # các khối tự gộp theo bank+account_no — mà sổ không có trang bìa thì
        # account_no là null nên không khối nào gộp được, kết quả ra y hệt bản
        # tách. Ở đây ép thành một sổ duy nhất, đúng như tên tuỳ chọn.
        names = {sh.id: sh.name for sh in ws.sheets}
        merged_rows: list[dict] = []
        seen_sheet: str | None = None
        for acc in accounts:
            for tx in acc["transactions"]:
                sid = tx.get("sheet_id")
                # Đổi sang mặt sổ khác → chèn một dòng phân cách mảnh ghi tên
                # file. Gộp mà không có mốc nào thì không biết dòng nào của file
                # nào; một dòng ghi chú là đủ, không cần kẻ ô rườm rà.
                if sid != seen_sheet:
                    seen_sheet = sid
                    merged_rows.append({
                        "date": None, "date_raw": None, "kind": None,
                        "description": f"── {names.get(sid or '', sid or '?')}",
                        "extra_text": None, "store_code": None,
                        "amount_out": None, "amount_in": None, "balance": None,
                        "status": "note", "reason": "", "is_note": True,
                        "sheet_id": sid,
                    })
                merged_rows.append(tx)

        first = accounts[0]
        accounts = [{
            "bank_name": first.get("bank_name"),
            "store_no": first.get("store_no"),
            "account_no": first.get("account_no"),
            "holder": first.get("holder"),
            "sheet_title": book,
            "transactions": merged_rows,
        }]

    if fmt == "csv":
        data = export_csv.accounts_to_csv(accounts, book, add_total=add_total)
        return Response(
            content=data,
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": _disposition(f"{book}.csv")},
        )

    out = Path(workspace.WS_DIR) / ws_id / f"{book}.xlsx"
    export_accounts(accounts, str(out), source_name=book, add_total=add_total)
    return FileResponse(
        out,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": _disposition(f"{book}.xlsx")},
    )


# ── Phục vụ luôn trang web (khi đã build sẵn) ────────────────────────
#
# Đăng ký CUỐI CÙNG để mọi route /api/... ở trên được ưu tiên khớp trước.
#
# Có thư mục `web/out` (do `npm run build` sinh ra) thì chính FastAPI phục vụ
# trang web. Nhờ vậy khi triển khai chỉ có MỘT dịch vụ và MỘT tên miền:
#   • không cần cấu hình CORS (web và API cùng gốc),
#   • cookie phiên là first-party nên SameSite=Lax chạy được, khỏi cần
#     SameSite=None + HTTPS chéo tên miền,
#   • người dùng chỉ nhận đúng một đường link.
# Lúc phát triển thì thư mục này không có, Next chạy riêng ở cổng 3000.

WEB_DIR = Path(__file__).resolve().parents[1] / "web" / "out"

if WEB_DIR.is_dir():
    app.mount(
        "/_next",
        StaticFiles(directory=WEB_DIR / "_next"),
        name="next-assets",
    )

    # HEAD: Next hỏi trước bằng HEAD rồi mới tải trước trang kế; từ chối (405) thì chuyển trang nào cũng phải chờ mạng.
    @app.api_route("/{path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    def web_page(path: str):
        """Trả file tĩnh, không có thì trả trang 404 của giao diện.

        KHÔNG cần đăng nhập — phải với tới được trang /login thì mới đăng nhập
        được. Dữ liệu sổ vẫn nằm sau /api/... và vẫn đòi đăng nhập như cũ.
        """
        # /api/... gõ sai thì trả 404 cho ra 404, đừng trả trang web làm lập
        # trình viên tưởng đường dẫn đúng.
        if path.startswith("api/"):
            raise HTTPException(404, "Không có API này")

        # Từ chối SỚM, trước mọi thao tác đường dẫn: `\\host\share` (UNC) làm resolve() trên Windows chạm SMB ra ngoài,
        # `C:/...` là ổ đĩa tuyệt đối, `/...` ghi đè gốc. Không hợp lệ → trả trang chủ.
        if "\\" in path or ":" in path or "\x00" in path or path.startswith("/"):
            return FileResponse(WEB_DIR / "index.html")

        # Chặn đi ngược thư mục: '../../etc/passwd' phải không ra khỏi web/out
        target = (WEB_DIR / path).resolve()
        if WEB_DIR in target.parents or target == WEB_DIR:
            if target.is_file():
                return FileResponse(target)
            if (target / "index.html").is_file():
                return FileResponse(target / "index.html")
            # Dữ liệu tải trước của Next: trình duyệt hỏi `__next.cases.__PAGE__.txt`, còn bản dựng trên Windows lại ghi
            # thành thư mục `__next.cases/__PAGE__.txt`. Tách theo dấu chấm nên không thể sinh ra "..".
            if target.name.startswith("__next.") and target.name.endswith(".txt"):
                split = target.parent / ("__next." + "/".join(target.name[7:-4].split(".")) + ".txt")
                if split.is_file():
                    return FileResponse(split)
        # Trước đây trả trang chủ với mã 200: gõ sai địa chỉ thì tưởng mất dữ liệu, máy tìm kiếm thì lưu cả địa chỉ ma
        lost = WEB_DIR / "404.html"
        return FileResponse(lost, status_code=404) if lost.is_file() else FileResponse(WEB_DIR / "index.html")
