/** Chạy: `npm test`. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { plainError } from "./neterr.ts";

test("plainError: câu mất kết nối của cả ba trình duyệt → câu đã dịch", () => {
  for (const m of ["Failed to fetch", "NetworkError when attempting to fetch resource.", "Load failed"]) {
    assert.equal(plainError(new TypeError(m), "MAT KET NOI"), "MAT KET NOI");
  }
});

test("plainError: lỗi khác giữ nguyên văn, kể cả TypeError do lỗi lập trình", () => {
  assert.equal(plainError(new Error("HTTP 500"), "x"), "HTTP 500");
  assert.equal(plainError(new TypeError("a is undefined"), "x"), "a is undefined");
  assert.equal(plainError("chuỗi", "x"), "chuỗi");
});
