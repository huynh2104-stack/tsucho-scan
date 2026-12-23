/** Chạy: `npm test`. */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ScanEvent } from "./api.ts";
import { RECONNECT_MS, canRetry, followScan, nextProgress, nextStates, settleStates, untilOnline, type FollowEnd, type ScanStates } from "./scanrun.ts";

const ev = (stage: ScanEvent["stage"], rest: Partial<ScanEvent> = {}): ScanEvent => ({ stage, message: "", ...rest });
const IDS = ["a", "b", "c", "d"];
const wait4 = (): ScanStates => ({ a: "wait", b: "wait", c: "wait", d: "wait" });
const run = (s: ScanStates, ...es: ScanEvent[]) => es.reduce((p, e) => nextStates(p, IDS, e), s);

test("nextStates: đọc song song, xong không theo thứ tự → đúng mặt nào đổi mặt đó", () => {
  const s = run(wait4(), ev("page", { index: 1 }), ev("page", { index: 2 }), ev("page", { index: 3 }), ev("page_done", { index: 2, status: "ok" }));
  // b đọc xong nhưng bảng chưa về: "read", chưa phải "done"
  assert.deepEqual(s, { a: "scanning", b: "read", c: "scanning", d: "wait" });
});

test("nextStates: mặt hỏng / bỏ qua giữ nguyên trạng thái đó sau khi cả lượt xong", () => {
  const s = run(
    wait4(),
    ev("page_done", { index: 1, status: "failed" }),
    ev("page_done", { index: 2, status: "skipped" }),
    ev("page_done", { index: 3, status: "ok" }),
    ev("page_done", { index: 4, status: "ok" }),
    ev("finished"),
  );
  // Cả lượt xong nhưng bảng chưa nạp: vẫn là "read" (lỗi từng gặp: thẻ loé chữ «Không có giao dịch»)
  assert.deepEqual(s, { a: "failed", b: "skipped", c: "read", d: "read" });
  assert.deepEqual(settleStates(s, IDS, ["b", "c", "d"]), { a: "failed", b: "skipped", c: "done", d: "done" });
});

test("settleStates: mất dấu lần quét → không mặt nào kẹt ở «đang quét» hay bị ghi «không có giao dịch»", () => {
  assert.deepEqual(settleStates({ a: "read", b: "scanning", c: "wait", d: "failed", z: "done" }, IDS, []), { d: "failed", z: "done" });
});

test("nextStates: bấm Dừng → mặt chưa đọc về «chưa quét», không phải «không quét được»", () => {
  const s = run(wait4(), ev("page_done", { index: 1, status: "ok" }), ev("page_done", { index: 2, status: "cancelled" }), ev("finished", { cancelled: true }));
  assert.deepEqual(s, { a: "read" });
});

test("nextStates: lỗi cả lượt → không còn mặt nào kẹt ở «đang quét»; mặt ngoài lượt quét không đụng tới", () => {
  const s = nextStates({ a: "scanning", b: "wait", z: "done" }, ["a", "b"], ev("error"));
  assert.deepEqual(s, { a: "failed", b: "failed", z: "done" });
});

test("nextProgress: đếm số mặt ĐÃ XONG; đang chờ thử lại thì nhớ số giây, đọc tiếp thì quên", () => {
  let p = nextProgress(null, ev("start", { total: 24 }));
  assert.deepEqual(p, { done: 0, total: 24 });
  p = nextProgress(p, ev("page_done", { done: 5, total: 24 }));
  p = nextProgress(p, ev("retry", { wait: 20 }));
  assert.deepEqual(p, { done: 5, total: 24, wait: 20 });
  assert.deepEqual(nextProgress(p, ev("page", { index: 7, total: 24 })), { done: 5, total: 24 });
});

test("canRetry: ảnh không phải sổ hay dịch vụ hết hạn mức thì không mời quét lại", () => {
  assert.deepEqual(["bad_answer", "network", "busy", "", undefined].map(canRetry), [true, true, true, true, true]);
  assert.deepEqual(["not_bankbook", "unreadable", "too_large", "credit", "quota_day"].map(canRetry), [false, false, false, false, false]);
});

test("untilOnline: mất mạng thì thử lại tới khi được; máy chủ trả lỗi thật thì ném ngay", async () => {
  const waits: number[] = [];
  const links: boolean[] = [];
  let n = 0;
  const wait = async (ms: number) => void waits.push(ms);
  const v = await untilOnline(async () => {
    if (++n < 3) throw new TypeError("Failed to fetch");
    return "ok";
  }, (up) => links.push(up), wait);
  assert.deepEqual([v, waits, links], ["ok", RECONNECT_MS.slice(0, 2), [false, false, true]]);

  n = 0;
  await assert.rejects(untilOnline(async () => { n++; throw new Error("HTTP 500"); }, undefined, wait), /500/);
  assert.equal(n, 1);

  n = 0;
  await assert.rejects(untilOnline(async () => { n++; throw new TypeError("offline"); }, undefined, wait), TypeError);
  assert.equal(n, RECONNECT_MS.length + 1);
});

/** Máy chủ giả: mỗi lần mở kết nối là một phần tử trong `conns`; test tự đẩy sự kiện / cắt kết nối. */
function rig(checks: ("running" | "ended" | "gone" | Error)[]) {
  const conns: { emit: (e: ScanEvent) => void; drop: () => void; closed: boolean }[] = [];
  const seen: ScanEvent["stage"][] = [];
  const ends: FollowEnd[] = [];
  const links: boolean[] = [];
  const waits: number[] = [];
  const stop = followScan({
    open: (emit, drop) => {
      const c = { emit, drop, closed: false };
      conns.push(c);
      return () => {
        c.closed = true;
      };
    },
    check: async () => {
      const r = checks.shift();
      if (r instanceof Error || !r) throw r ?? new Error("hết kịch bản");
      return r;
    },
    onEvent: (e) => seen.push(e.stage),
    onEnd: (how) => ends.push(how),
    onLink: (up) => links.push(up),
    wait: async (ms) => {
      waits.push(ms);
    },
  });
  const settle = () => new Promise((r) => setTimeout(r, 5));
  return { conns, seen, ends, links, waits, stop, settle };
}

test("followScan: xong bình thường → báo xong đúng một lần rồi đóng", async () => {
  const r = rig([]);
  r.conns[0].emit(ev("page", { index: 1 }));
  r.conns[0].emit(ev("finished"));
  r.conns[0].drop();
  await r.settle();
  assert.deepEqual([r.seen, r.ends, r.conns[0].closed, r.conns.length], [["page", "finished"], ["ended"], true, 1]);
});

test("followScan: mạng chớp khi máy chủ còn quét → nối lại, KHÔNG báo xong", async () => {
  const r = rig(["running"]);
  r.conns[0].emit(ev("page", { index: 1 }));
  r.conns[0].drop();
  await r.settle();
  assert.deepEqual([r.ends, r.conns.length, r.conns[0].closed, r.links], [[], 2, true, []]);
  r.conns[1].emit(ev("finished"));
  assert.deepEqual(r.ends, ["ended"]);
});

test("followScan: mất mạng một lúc → báo mất kết nối, có mạng lại thì báo đã nối", async () => {
  const r = rig([new Error("offline"), new Error("offline"), "running"]);
  r.conns[0].drop();
  await r.settle();
  assert.deepEqual([r.links, r.waits], [[false], RECONNECT_MS.slice(0, 3)]);
  r.conns[1].emit(ev("page", { index: 1 }));
  assert.deepEqual([r.links, r.ends], [[false, true], []]);
});

test("followScan: quét xong đúng lúc rớt mạng → lấy kết quả luôn; máy chủ khởi động lại → báo «gone»", async () => {
  for (const how of ["ended", "gone"] as const) {
    const r = rig([how]);
    r.conns[0].drop();
    await r.settle();
    assert.deepEqual([r.ends, r.conns.length], [[how], 1]);
  }
});

test("followScan: mãi không hỏi được máy chủ → thôi, báo «lost» chứ không treo vô tận", async () => {
  const r = rig(RECONNECT_MS.map(() => new Error("offline")));
  r.conns[0].drop();
  await r.settle();
  assert.deepEqual([r.ends, r.waits], [["lost"], RECONNECT_MS]);
});

test("followScan: máy chủ bảo còn chạy mà luồng cứ đứt → vẫn giãn dần khoảng chờ, không nối dồn dập", async () => {
  const r = rig(["running", "running", "running"]);
  for (let i = 0; i < 3; i++) {
    r.conns[i].drop();
    await r.settle();
  }
  assert.deepEqual(r.waits, RECONNECT_MS.slice(0, 3));
});

test("followScan: rời trang lúc đang chờ nối lại → im lặng, không mở thêm kết nối", async () => {
  const r = rig(["running"]);
  r.conns[0].drop();
  r.stop();
  await r.settle();
  assert.deepEqual([r.ends, r.conns.length], [[], 1]);
});
