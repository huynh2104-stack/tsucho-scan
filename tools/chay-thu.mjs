/**
 * Chạy thử app trên máy mình bằng MỘT lệnh: trang web (cổng 3000) + máy chủ API (cổng 8000).
 *
 *     node tools/chay-thu.mjs      (đứng ở thư mục gốc repo)
 *
 * Vì sao có: trước đây hai phần chạy riêng. Ứng dụng Claude tắt cả hai khi phiên nghỉ, rồi mở link localhost:3000 thì
 * chỉ trang web được bật lại, nên bấm gì cũng «Failed to fetch» (23/12/2026). Nay trang web luôn kéo API theo, và API
 * có tắt giữa chừng thì tự bật lại. API đang chạy sẵn (bật từ nơi khác) thì dùng luôn, không bật thêm.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VENV = path.join(ROOT, ".venv", "Scripts", "python.exe");
const HEALTH = "http://127.0.0.1:8000/api/health";

let api = null;
let web = null;
let closing = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const apiUp = () => fetch(HEALTH, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);

function startApi() {
  console.log("[chay-thu] bật máy chủ API ở cổng 8000");
  const args = ["-m", "uvicorn", "api.main:app", "--reload", "--port", "8000"];
  if (existsSync(path.join(ROOT, ".env"))) args.push("--env-file", ".env");
  api = spawn(existsSync(VENV) ? VENV : "python", args, { cwd: ROOT, stdio: "inherit" });
  const mine = api;
  mine.on("error", (e) => console.error("[chay-thu] không bật được API:", e.message));
  mine.on("exit", () => {
    if (api === mine) api = null;
  });
}

function stop(code = 0) {
  if (closing) return;
  closing = true;
  for (const p of [web, api]) {
    if (!p?.pid) continue;
    // Windows: kill() chỉ tắt tiến trình ngoài cùng, để lại uvicorn --reload / next con giữ cổng
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(p.pid), "/T", "/F"], { stdio: "ignore" });
    else p.kill();
  }
  setTimeout(() => process.exit(code), 800);
}
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => stop());

if (!(await apiUp())) startApi();
// Đợi API sẵn sàng rồi mới mở trang, để lần bấm đầu tiên đã chạy được
for (let i = 0; i < 40 && !(await apiUp()); i++) await sleep(500);

web = spawn(process.execPath, [path.join(ROOT, "web", "node_modules", "next", "dist", "bin", "next"), "dev"], {
  cwd: path.join(ROOT, "web"),
  stdio: "inherit",
});
web.on("exit", (code) => stop(code ?? 0));

// Canh API: hai lần hỏi liên tiếp không trả lời và không có bản nào của mình đang khởi động → bật lại
let missed = 0;
while (!closing) {
  await sleep(3000);
  missed = (await apiUp()) ? 0 : missed + 1;
  if (missed >= 2 && !api && !closing) {
    startApi();
    missed = 0;
  }
}
