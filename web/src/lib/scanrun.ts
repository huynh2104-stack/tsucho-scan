/**
 * Theo dõi MỘT lần quét: trạng thái từng mặt sổ, thanh tiến độ, và nối lại khi mạng chớp.
 *
 * Logic thuần, không có React, có test (`scanrun.test.ts`). Máy chủ đọc nhiều mặt CÙNG LÚC nên trạng thái phải theo
 * đúng `index` của từng sự kiện — đừng suy "mặt trước xong vì mặt sau đã bắt đầu" như bản quét tuần tự cũ.
 */

import type { ScanEvent } from "./api.ts";

/** "read" = máy đọc xong mặt này nhưng bảng của nó CHƯA về tới trình duyệt — đừng nói «không có giao dịch».
 *  Chỉ `settleStates` (gọi sau khi đã nạp kết quả) mới đổi nó thành "done". */
export type ScanState = "idle" | "wait" | "scanning" | "read" | "done" | "skipped" | "failed";
export type ScanStates = Record<string, ScanState>;

/** `wait` = máy chủ đang chờ chừng ấy giây rồi thử lại (dịch vụ đọc sổ bận). */
export type ScanProgress = { done: number; total: number; wait?: number };

const DONE_STATE: Record<string, ScanState> = { ok: "read", skipped: "skipped", failed: "failed" };

/** Trạng thái mới của các mặt sổ sau một sự kiện. `ids` theo đúng thứ tự đem quét (index của máy chủ đếm từ 1). */
export function nextStates(prev: ScanStates, ids: readonly string[], e: ScanEvent): ScanStates {
  const id = e.index ? ids[e.index - 1] : undefined;
  if (e.stage === "page" && id) return { ...prev, [id]: "scanning" };
  if (e.stage === "page_done" && id) {
    const st = DONE_STATE[e.status ?? ""];
    if (st) return { ...prev, [id]: st };
    const next = { ...prev };           // "cancelled": về «chưa quét»
    delete next[id];
    return next;
  }
  if (e.stage === "finished" || e.stage === "error") {
    const next = { ...prev };
    for (const k of ids) {
      if (next[k] !== "wait" && next[k] !== "scanning") continue;
      // Quét hỏng thì phải GỠ chữ «Đang quét»: để nó nằm lại là người dùng tưởng máy vẫn đang chạy
      if (e.stage === "error") next[k] = "failed";
      else if (e.cancelled) delete next[k];
      else next[k] = "read";
    }
    return next;
  }
  return prev;
}

/** Kết quả đã về tay (`got` = các mặt có bảng): mặt đọc xong → "done"; mặt không có kết quả → về «chưa quét». */
export function settleStates(prev: ScanStates, ids: readonly string[], got: readonly string[]): ScanStates {
  const next = { ...prev };
  for (const k of ids) {
    if (next[k] !== "read" && next[k] !== "wait" && next[k] !== "scanning") continue;
    if (got.includes(k)) next[k] = "done";
    else delete next[k];
  }
  return next;
}

export function nextProgress(prev: ScanProgress | null, e: ScanEvent): ScanProgress | null {
  if (e.stage === "start") return { done: 0, total: e.total ?? 0 };
  if (e.stage === "page_done") return { done: e.done ?? 0, total: e.total ?? 0 };
  if (e.stage === "retry" && prev) return { ...prev, wait: e.wait };
  if (e.stage === "page" && prev?.wait) return { done: prev.done, total: prev.total };
  return prev;
}

/** Quét lại cũng vô ích: ảnh vẫn là ảnh đó (không phải sổ, quá mờ, quá lớn), hoặc dịch vụ đang tạm ngưng. */
const NO_RETRY = new Set(["not_bankbook", "unreadable", "no_rows", "none_read", "too_large", "credit", "quota_day", "auth"]);
export const canRetry = (code: string | undefined): boolean => !NO_RETRY.has(code ?? "");

export type FollowEnd = "ended" | "gone" | "lost";

/** Khoảng chờ giữa các lần nối lại; hết danh sách mà vẫn không hỏi được máy chủ thì thôi (~2 phút). */
export const RECONNECT_MS = [1000, 2000, 4000, 8000, 15000, 15000, 15000, 30000, 30000];

/**
 * Gọi `fn`, mất mạng thì chờ rồi gọi lại (cùng nhịp với việc nối lại). Lỗi mà máy chủ TRẢ LỜI thì ném ra ngay.
 * Dùng cho bước lấy kết quả: tín hiệu «xong» vừa tới mà mạng chớp đúng lúc đó thì đừng bỏ mất kết quả đã đọc.
 */
export async function untilOnline<T>(
  fn: () => Promise<T>,
  onLink?: (up: boolean) => void,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      const v = await fn();
      if (i > 0) onLink?.(true);
      return v;
    } catch (e) {
      // fetch ném TypeError khi không tới được máy chủ; ApiError/Unauthorized là câu trả lời thật
      if (!(e instanceof TypeError) || i >= RECONNECT_MS.length) throw e;
      onLink?.(false);
      await wait(RECONNECT_MS[i]);
    }
  }
}

/**
 * Nghe một lần quét tới khi nó THẬT SỰ xong. Kết nối đứt (wifi chớp, đường hầm rớt) thì hỏi máy chủ rồi nối lại:
 * lần quét vẫn chạy ở máy chủ, coi như «xong» ngay lúc đó là người dùng thấy bảng trống và quét lại lần nữa.
 * Máy chủ phát lại mọi sự kiện từ đầu nên nối lại không mất gì.
 *
 * Trả về hàm ngừng nghe (rời trang).
 */
export function followScan(d: {
  /** Mở luồng sự kiện; trả về hàm đóng. `onDrop` gọi khi kết nối đứt. */
  open: (onEvent: (e: ScanEvent) => void, onDrop: () => void) => () => void;
  /** Hỏi máy chủ lần quét còn chạy không. "gone" = máy chủ không còn nhớ nó (vừa khởi động lại). Ném lỗi = mất mạng. */
  check: () => Promise<"running" | "ended" | "gone">;
  onEvent: (e: ScanEvent) => void;
  onEnd: (how: FollowEnd) => void;
  /** Đang mất kết nối (false) / đã nối lại (true). */
  onLink?: (up: boolean) => void;
  wait?: (ms: number) => Promise<void>;
}): () => void {
  const wait = d.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let stopped = false;
  let tries = 0;
  let down = false;
  let close = () => {};

  const finish = (how: FollowEnd) => {
    if (stopped) return;
    stopped = true;
    close();
    d.onEnd(how);
  };

  const listen = () => {
    let dropped = false;                // một kết nối chỉ được báo đứt MỘT lần
    close = d.open(
      (e) => {
        if (stopped || dropped) return;
        tries = 0;
        if (down) {
          down = false;
          d.onLink?.(true);
        }
        d.onEvent(e);
        if (e.stage === "finished" || e.stage === "error") finish("ended");
      },
      () => {
        if (stopped || dropped) return;
        dropped = true;
        close();
        void reconnect();
      },
    );
  };

  const reconnect = async () => {
    while (!stopped) {
      if (tries >= RECONNECT_MS.length) return finish("lost");
      await wait(RECONNECT_MS[tries++]);
      if (stopped) return;
      try {
        const how = await d.check();
        if (stopped) return;
        if (how === "running") return listen();
        return finish(how);
      } catch {
        if (!down) {
          down = true;                  // hỏi cũng không được: lúc này mới nói «mất kết nối», chớp một cái thì thôi
          d.onLink?.(false);
        }
      }
    }
  };

  listen();
  return () => {
    stopped = true;
    close();
  };
}
