"use client";

/**
 * Bàn làm việc: BA KHUNG hiện cùng lúc, không có màn hình theo bước.
 *
 *   [ kéo thả + mặt sổ ] │ [ chỉnh ảnh ] │ [ kết quả — sửa được ]
 *
 * Quy ước quan trọng, cố ý tách hai ý nghĩa:
 *   • TICK mặt sổ  → chọn để QUÉT (nhiều mặt cùng lúc)
 *   • MẶT ĐANG XEM → đối tượng của mọi thao tác chỉnh ảnh (xoay/cắt/sáng)
 * Trộn hai thứ này từng làm người dùng không hiểu vì sao xoay lại đổi cả ảnh khác.
 */

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  activeJob,
  addSampleBooks,
  addSheetsWithProgress,
  autoprepSheets,
  adjustSheets,
  buildAccounts,
  createWorkspace,
  cropSheet,
  deleteSheet,
  exportFile,
  getJob,
  getSheets,
  getWorkspace,
  listWorkspaces,
  cancelJob,
  listenEvents,
  markNotDuplicate,
  renameBook,
  renameSheet,
  reorderSheets,
  resetSheets,
  rotateSheets,
  rowMap,
  rowMapEstimate,
  saveBlob,
  saveSheetResult,
  scanEstimate,
  startScan,
  undoSheet,
  warpSheet,
  type AnchorRow,
  type PerSheet,
  type ResultStore,
  type RowBands,
  type ScanEstimate,
  type ScanFailure,
  type Tx,
  type Workspace,
} from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { applyMetaEdit, type BlockRef, type MetaDraft } from "@/lib/bookinfo";
import { caseKey, useCase } from "@/lib/case";
import { useStable } from "@/lib/useStable";
import { clearHover, getHover, setHover, subscribe } from "@/lib/hoverlink";
import QuickReview from "@/components/QuickReview";
import Toast, { type ToastData } from "@/components/Toast";
import {
  applyToRows,
  autoApplyAll,
  isDictField,
  learnableEdit,
  similarRows,
  wrongKey,
  type DictField,
} from "@/lib/corrections";
import { useCorrections } from "@/lib/corrections-provider";
import { rowAtSheetIndex, type RowRef } from "@/lib/quickreview";
import { exportSummary, scopeIds, type ExportSummary } from "@/lib/exportsummary";
import {
  analyzeRows,
  applyEdit,
  applyFix,
  blankRow,
  dupBadges,
  duplicatePairs,
  explainOpen,
  insertRowAfter,
  isAlarm,
  ngCount,
  restoreField,
  setAllReviewed,
  setReviewed,
  sheetLinks,
  sheetStats,
  suggestFixes,
  type DupPair,
  type Fix,
  type FocusField,
  type SheetLink,
} from "@/lib/review";
import { useT } from "@/lib/i18n";
import { usePrefs } from "@/lib/prefs";
import { formatUsd, needsScanConfirm, overDemoQuota, scanHint } from "@/lib/scanplan";
import { plainError } from "@/lib/neterr";
import { canRetry, followScan, nextProgress, nextStates, settleStates, untilOnline, type FollowEnd, type ScanProgress, type ScanStates } from "@/lib/scanrun";
import { useNarrow } from "@/lib/media";
import { useTour } from "@/lib/tour";
import DropZone, { BenchDrop, openPicker } from "@/components/DropZone";
import PhoneDock, { type NextStep, type Pane } from "@/components/PhoneDock";
import Tour from "@/components/Tour";
import SheetRail, { Tick } from "@/components/SheetRail";
import SheetViewer from "@/components/SheetViewer";
import ReviewPane, {
  type EditFn,
  type ColPrefs,
  type OptCols,
  type RestoreFn,
  type RowActionFn,
  type TxRef,
  type ViewMode,
} from "@/components/ReviewPane";
import ExportDialog, { type ExportOpts } from "@/components/ExportDialog";
import ImportProgress, { type PendingUpload } from "@/components/ImportProgress";
import SheetBusy from "@/components/SheetBusy";
import ConfirmDialog from "@/components/ConfirmDialog";
import LedgerToolbar from "@/components/LedgerToolbar";
import FixBar from "@/components/FixBar";
import DupCompare from "@/components/DupCompare";
import Splitter from "@/components/Splitter";
import RowSheet from "@/components/RowSheet";
import StatusBar, { CaveatLine } from "@/components/StatusBar";
import { MagicWand, Scan, Trash, UploadSimple, X, CircleNotch } from "@/components/ui/icons";

/** Lỗi đang hiện trên thanh đỏ — giữ MÃ chứ không giữ câu đã dịch. */
type ErrInfo = {
  code?: string;
  sheet?: string;
  info?: { size_mb?: number; limit_mb?: number; limit?: number; scope?: string };
  text: string;
  /** Quét xong nhưng THIẾU vài mặt: các mặt hỏng + số mặt đã đọc được. */
  failed?: ScanFailure[];
  okCount?: number;
  /** Các mặt nên mời quét lại ngay trên thanh lỗi. */
  retry?: string[];
} | null;

/** Lỗi của dịch vụ đọc sổ chứ không phải của ảnh (cùng danh sách với SERVICE_KINDS ở extract.py). */
const SERVICE_ERR = new Set(["auth", "credit", "quota_day", "rate_limit", "busy", "network"]);

/** Thanh đỏ của một mã lỗi quét; mời quét lại nếu quét lại có ích. */
const scanErr = (e: { code?: string; sheet?: string; info?: ScanFailure["info"]; text: string }, ids: string[]): NonNullable<ErrInfo> => ({
  ...e,
  retry: canRetry(e.code) ? ids : undefined,
});

/** Thanh đỏ tự tắt sau ngần này — đủ đọc một câu, không đọng lại cả buổi.
 *  Thông tin không mất: thẻ mặt sổ vẫn giữ huy hiệu「Không quét được」. */
const ERR_MS = 20000;

/** Số thứ tự phẳng của một dòng trong mặt sổ — khớp với thứ tự dải ảnh. */
function flatRowIndex(store: ResultStore, sheetId: string | null, ref: TxRef): number {
  if (!sheetId) return -1;
  const data = store[sheetId];
  if (!data) return -1;
  let i = 0;
  for (let b = 0; b < data.blocks.length; b++) {
    if (b === ref.block) return i + ref.row;
    i += data.blocks[b].rows.length;
  }
  return -1;
}

/** "sheet:block:row" (thuộc tính `data-row` của <tr>) → địa chỉ dòng. */
function parseRowKey(key: string | undefined): TxRef | null {
  if (!key) return null;
  const [sheet, block, row] = key.split(":");
  const b = Number(block);
  const r = Number(row);
  return sheet && Number.isInteger(b) && Number.isInteger(r) ? { sheet, block: b, row: r } : null;
}

export default function Workbench() {
  const { t, lang } = useT();

  /** Mã lỗi từ server → câu ĐÚNG THỨ TIẾNG người dùng đang xem.
   *
   * Server không biết giao diện đang để tiếng gì nên chỉ gửi mã; câu tiếng Việt
   * nó gửi kèm chỉ là dự phòng cho mã lạ. Trước đây web hiện thẳng câu của
   * server nên chuyển sang tiếng Nhật/Anh vẫn thấy tiếng Việt.
   */
  const errText = useCallback((e: NonNullable<ErrInfo>): string => {
    const name = e.sheet ?? "";
    if (e.failed?.length) {
      const one = (f: ScanFailure) => errText({ code: f.code, sheet: f.sheet, info: f.info, text: f.message });
      const ok = t.scanPartOk(e.okCount ?? 0);
      if (e.failed.length === 1) return `${ok} ${one(e.failed[0])}`;
      const names = e.failed.slice(0, 4).map((f) => `「${f.sheet}」`).join(" ") + (e.failed.length > 4 ? " …" : "");
      // Dịch vụ trục trặc thì mọi mặt hỏng cùng một lý do: nói ra. Lỗi riêng từng mặt thì nêu tên là đủ
      // (câu của lỗi đó viết cho MỘT ảnh, ghép vào danh sách nhiều mặt nghe sai).
      const service = e.failed.find((f) => SERVICE_ERR.has(f.code));
      return `${ok} ${t.scanPartBad(e.failed.length, names)}${service ? ` ${one(service)}` : ""}`;
    }
    if (e.code === "credit" || e.code === "quota_day" || e.code === "auth") return t.errServiceDown;
    if (e.code === "busy" || e.code === "rate_limit") return t.errServiceBusy;
    if (e.code === "network") return t.errServiceNetwork;
    if (e.code === "bad_answer" || e.code === "too_long" || e.code === "api" || e.code === "unexpected") return t.errPageFailed(name);
    if (e.code === "none_read") return t.errNoneRead;
    if (e.code === "scan_gone") return t.errScanGone;
    if (e.code === "scan_lost") return t.errScanLost;
    if (e.code === "not_bankbook") return t.errNotBankbook(name);
    if (e.code === "unreadable") return t.errUnreadable(name);
    if (e.code === "no_rows") return t.errNoRows(name);
    if (e.code === "too_large") {
      return t.errTooLarge(name, e.info?.size_mb ?? 0, e.info?.limit_mb ?? 0);
    }
    // Tài khoản dùng thử hết lượt quét trong ngày — nói rõ vì sao và lối ra,
    // đừng để người xem tưởng ứng dụng hỏng.
    // Hết phần chung của tài khoản «お試し» (theo IP hoặc tổng cả ngày): mời đăng ký thay vì báo «còn N lượt».
    if (e.code === "demo_quota" && (e.info?.scope === "ip" || e.info?.scope === "all")) return t.scanQuotaShared;
    if (e.code === "demo_quota") return t.scanDemoQuota(e.info?.limit ?? 0);
    return plainError(e.text, t.errOffline);
  }, [t]);
  const { user, ready } = useAuth();
  const { prefs } = usePrefs();
  const { startIfFirstTime } = useTour();
  const { setCurrent: setCurrentCase } = useCase();
  const router = useRouter();

  const [ws, setWs] = useState<Workspace | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [active, setActive] = useState<string | null>(null);
  const [lastTicked, setLastTicked] = useState<string | null>(null);

  // KHO kết quả theo TỪNG mặt sổ. Trước đây giữ một ScanPayload duy nhất nên
  // quét mặt mới là ghi đè, làm mất kết quả các mặt đã quét — chính là bug cũ.
  /* past / present / future nằm TRONG MỘT state.
     Tách ra ba state riêng thì mỗi hàm phải đọc state kia qua closure — và
     closure đó là bản CŨ, nên bấm Ctrl+Y liên tiếp bị thiếu mất một bước.
     Gộp lại thì mỗi lần cập nhật nhìn thấy toàn bộ lịch sử đúng tại thời điểm đó. */
  const [hist, setHist] = useState<{
    past: ResultStore[];
    present: ResultStore;
    future: ResultStore[];
  }>({ past: [], present: {}, future: [] });
  const store = hist.present;
  const [states, setStates] = useState<ScanStates>({});


  /** Dòng đang chọn ở bảng kết quả — khung ảnh khoanh đúng dải của dòng này. */
  const [selRow, setSelRow] = useState<TxRef | null>(null);
  const [mappedRows, setMappedRows] = useState<{ key: string; data: RowBands | null } | null>(null);
  const [pendingFocus, setPendingFocus] = useState<{
    ref: TxRef;
    field: FocusField;
  } | null>(null);
  // Bấm dòng trên ảnh: bảng cuộn tới dòng đó và nháy nhẹ (không focus ô nào — focus làm bàn phím điện thoại bật lên)
  const [pendingReveal, setPendingReveal] = useState<TxRef | null>(null);
  // Vừa áp một gợi ý sửa ở dòng này: sau khi bảng vẽ lại thì sang dòng cần soát kế (nếu dòng đã hết cờ)
  const [jumpNext, setJumpNext] = useState<TxRef | null>(null);
  // Cặp mặt sổ nghi cùng một trang đang mở hộp so sánh hai ảnh (task 1.7)
  const [dupOpen, setDupOpen] = useState<DupPair | null>(null);
  /** Mặt sổ cần nhảy tới dòng cần soát đầu tiên (từ «Tóm tắt trước khi xuất»); null = không có việc chờ. */
  const [goNeed, setGoNeed] = useState<string | null>(null);
  /** Đang ở chế độ «Soát nhanh» (task 3.2): cột kết quả thành thẻ một dòng. */
  const [quickOpen, setQuickOpen] = useState(false);
  /** Thông báo nhỏ có nút (từ điển sửa lỗi, task 3.3). */
  const [toast, setToast] = useState<ToastData | null>(null);
  /** >0 = vừa có kết quả mới nạp về, chế độ «tự áp» của từ điển cần chạy MỘT lượt (không chạy sau mỗi lần người sửa ô). */
  const [autoTick, setAutoTick] = useState(0);
  const corr = useCorrections();
  const [confirm, setConfirm] = useState<{
    title: string;
    message: string;
    warning?: string;
    label: string;
    danger?: boolean;
    run: () => void;
  } | null>(null);
  const [scanning, setScanning] = useState(false);
  /** Ước tính cho các mặt đang tích chọn (chỉ để vẽ gợi ý dưới nút quét). */
  const [estimate, setEstimate] = useState<{ key: string; data: ScanEstimate } | null>(null);
  const scanningRef = useRef(false);                  // `scanning` mới nhất, cho hàm async đọc sau await
  scanningRef.current = scanning;
  const [progress, setProgress] = useState<ScanProgress | null>(null);
  /** Lần quét đang chạy (để bấm Dừng); `stopping` = đã bấm, đang đọc nốt mặt dở. */
  const [jobId, setJobId] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [linkDown, setLinkDown] = useState(false);
  const [busy, setBusy] = useState(false);
  /* Nhập file: thẻ TẠM hiện ngay lúc thả (kèm % tải lên), và các mặt sổ của đợt nhập đang
     được máy xử lý nền (để vẽ "k/n trang"). */
  const [uploads, setUploads] = useState<PendingUpload[]>([]);
  const [batch, setBatch] = useState<string[]>([]);
  // Tự xoay & cắt gọn khi nhập: BẬT sẵn, tắt được; nhớ trong trình duyệt (đọc sau hydrate)
  const [autoPrep, setAutoPrep] = useState(true);
  useEffect(() => {
    try {
      if (localStorage.getItem("tsucho.autoprep") === "0") setAutoPrep(false);
    } catch {
      /* trình duyệt chặn localStorage: dùng mặc định */
    }
  }, []);
  /* Lỗi giữ ở dạng CÓ CẤU TRÚC (mã + tên mặt sổ), không giữ câu đã dịch sẵn.
     Giữ câu dịch sẵn thì đổi ngôn ngữ giữa chừng, dòng đỏ vẫn nằm nguyên tiếng
     cũ — chính là lỗi người dùng báo. Câu chữ được dựng lúc VẼ, nên đổi ngôn
     ngữ là nó đổi theo ngay. */
  const [err, setErr] = useState<ErrInfo>(null);
  const [dragging, setDragging] = useState(false);
  const [showExport, setShowExport] = useState(false);
  const [exporting, setExporting] = useState(false);

  /* Điện thoại không đủ chỗ cho 3 khung cạnh nhau; xếp chồng thì mỗi khung
     còn 1/3 màn hình, không dùng được. Nên dưới `lg` chỉ hiện MỘT khung, đổi
     bằng 3 thẻ ở dưới cùng. Từ `lg` trở lên vẫn là 3 khung như cũ. */
  const [pane, setPane] = useState<Pane>("list");
  const narrow = useNarrow();
  /** Đang cắt / nắn / tinh chỉnh ảnh: màn hẹp ẩn thanh «việc kế tiếp» để không có hai nút chính tranh nhau. */
  const [imgEditing, setImgEditing] = useState(false);
  // Khung nào đang mở — phần nằm ngoài trang này (thanh お試し) dựa vào đây để nhường chỗ cho bảng trên màn hẹp
  useEffect(() => {
    document.body.dataset.pane = pane;
    return () => {
      delete document.body.dataset.pane;
    };
  }, [pane]);
  /** Điện thoại: dòng đang mở ở tờ sửa. */
  const [rowSheet, setRowSheet] = useState<TxRef | null>(null);

  const [mode, setMode] = useState<ViewMode>("page");
  const [cols, setCols] = useState<ColPrefs>({ store: null, extra: false, kind: true });

  const stopSse = useRef<(() => void) | null>(null);
  const followed = useRef<string | null>(null);       // job đang được nghe SSE
  const scanGate = useRef(false);                     // đang hỏi ước tính / chờ xác nhận quét
  const booted = useRef<string | null>(null);   // đã mở workspace cho user nào
  const fileInput = useRef<HTMLInputElement>(null);   // MỘT ô chọn file cho cả nút 取込 lẫn khung ảnh trống

  /* ── Autosave công soát ──────────────────────────────────────────────
     `savedRef` giữ ĐÚNG object của từng mặt sổ mà server đang có. Mọi hàm sửa
     đều tạo object mới cho riêng mặt bị đụng tới, nên chỉ cần so sánh tham
     chiếu (===) là biết mặt nào đã đổi — không phải so từng ô. */
  const savedRef = useRef<ResultStore>({});
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">(
    "idle",
  );

  /* Thanh đỏ tự tắt sau 20 giây. Người dùng phàn nàn nó nằm lì cả buổi.
     Không sợ mất thông tin: thẻ mặt sổ bên trái vẫn giữ huy hiệu「Không quét
     được」cho tới khi quét lại, nên quay lại sau vẫn biết mặt nào hỏng. */
  useEffect(() => {
    // Còn mặt chưa đọc được thì KHÔNG tự tắt: thiếu trang mà bỏ lỡ câu này là file Excel thiếu giao dịch
    if (!err || err.failed?.length) return;
    const id = setTimeout(() => setErr(null), ERR_MS);
    return () => clearTimeout(id);
  }, [err]);

  // Chưa đăng nhập thì không có gì để xem — đá về trang đăng nhập.
  // Chờ `ready` mới xét, không thì mỗi lần F5 lại chớp qua /login một nhịp.
  useEffect(() => {
    if (ready && !user) router.replace("/login");
  }, [ready, user, router]);

  // Lần đầu vào được bàn làm việc thì tự mở hướng dẫn. Đặt ở ĐÂY chứ không ở
  // TourProvider: trang /login cũng nằm trong provider, mở hướng dẫn ở đó thì
  // không có nút nào để chỉ vào.
  useEffect(() => {
    if (ready && user) startIfFirstTime();
  }, [ready, user, startIfFirstTime]);

  // Mở hồ sơ: theo ?ws=… (trang danh sách hồ sơ), không có thì hồ sơ làm dở lần trước — F5 không mất
  // ảnh đã tải lên. Chỉ đọc ?ws= một lần lúc khởi động (đọc thẳng từ địa chỉ, không qua
  // `useSearchParams`, để trang vẫn xuất tĩnh được mà không cần bọc Suspense): đổi hồ sơ luôn đi qua
  // trang /cases nên bàn làm việc được dựng lại từ đầu, không bao giờ phải đổi hồ sơ tại chỗ.
  useEffect(() => {
    if (!user) return;
    // Effect này chạy hai lần ở chế độ phát triển (React StrictMode). Không
    // chặn thì tài khoản mới toanh bị tạo hai không gian làm việc rỗng.
    if (booted.current === user.id) return;
    booted.current = user.id;

    // Khoá theo user.id: hai tài khoản dùng chung một máy không giành nhau
    const key = caseKey(user.id);
    const mo = (w: Workspace) => {
      try {
        localStorage.setItem(key, w.id);
      } catch { /* trình duyệt chặn localStorage: chỉ mất việc nhớ hồ sơ, không sao */ }
      setWs(w);
      syncStore(w.results ?? {});         // kết quả đã quét sống qua F5
    };
    (async () => {
      const wanted = new URLSearchParams(window.location.search).get("ws");
      if (wanted && /^[\w-]{1,64}$/.test(wanted)) {
        try {
          mo(await getWorkspace(wanted));     // mở hẳn cả hồ sơ đã lưu trữ nếu người dùng chọn đúng nó
          return;
        } catch {
          /* hồ sơ không còn (hoặc không phải của mình): mở hồ sơ làm dở như thường */
        }
      }
      let saved: string | null = null;
      try {
        saved = localStorage.getItem(key);
      } catch { /* như trên */ }
      if (saved && saved !== wanted) {
        try {
          const w = await getWorkspace(saved);
          // Hồ sơ đã lưu trữ thì không tự mở lại lúc vào trang chủ — người dùng đã cất nó đi
          if (!w.archived) {
            mo(w);
            return;
          }
        } catch {
          localStorage.removeItem(key);
        }
      }
      try {
        // Hỏi server trước khi tạo mới: xoá bộ nhớ trình duyệt hay đổi máy vẫn
        // mở lại đúng việc đang làm dở, không đẻ ra một loạt workspace rỗng.
        const { workspaces } = await listWorkspaces();
        const dangLam = workspaces
          .filter((w) => !w.archived)
          .sort((a, b) => b.updated_at - a.updated_at);
        mo(dangLam.length ? await getWorkspace(dangLam[0].id) : await createWorkspace());
      } catch (e) {
        setErr({ text: e instanceof Error ? e.message : String(e) });
      }
    })();
    return () => stopSse.current?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  // Báo cho thanh trên biết đang mở hồ sơ nào (và xoá khi rời bàn làm việc)
  const caseId = ws?.id;
  const caseName = ws?.book_name ?? "";
  const caseArchived = !!ws?.archived;
  const caseMade = ws?.created_at;
  useEffect(() => {
    if (caseId) setCurrentCase({ id: caseId, name: caseName, archived: caseArchived, createdAt: caseMade });
  }, [caseId, caseName, caseArchived, caseMade, setCurrentCase]);
  useEffect(() => () => setCurrentCase(null), [setCurrentCase]);

  const sheets = ws?.sheets ?? [];
  const activeSheet = sheets.find((s) => s.id === active) ?? null;
  /** Hồ sơ đã mở mà chưa có mặt sổ nào: khung ảnh thành chỗ thả file lớn. */
  const firstRun = !!ws && sheets.length === 0;

  /* Mặt sổ mới nhập còn được máy xử lý NỀN (tách trang PDF, tự xoay/cắt gọn): hỏi lại mỗi giây
     tới khi xong. Chỉ thay danh sách mặt sổ, không đụng kết quả người dùng đang sửa. */
  const busySheets = sheets.filter(
    (s) => s.status === "queued" || s.status === "rendering" || s.status === "analyzing",
  );
  const hasBusy = busySheets.length > 0;
  // Đợt nhập hiện tại: những mặt vừa thêm mà còn tồn tại; F5 giữa chừng thì chỉ còn đếm mặt đang làm
  const batchTotal = Math.max(batch.filter((id) => sheets.some((s) => s.id === id)).length, busySheets.length);
  useEffect(() => {
    if (batch.length > 0 && !hasBusy) setBatch([]);
  }, [batch, hasBusy]);
  useEffect(() => {
    const id = ws?.id;
    if (!id || !hasBusy) return;
    const timer = setInterval(() => {
      getSheets(id)
        .then((fresh) =>
          setWs((prev) => (prev && prev.id === id ? { ...prev, sheets: fresh.sheets } : prev)),
        )
        .catch(() => {});
    }, 1000);
    return () => clearInterval(timer);
  }, [ws?.id, hasBusy]);

  // Include content as well as row count: deleting/inserting/reordering rows
  // must never reuse another transaction's coordinates, even at equal length.
  const anchorRows = JSON.stringify((active ? store[active]?.blocks ?? [] : []).flatMap((b, block) =>
    b.rows.map(tx => ({ balance: tx.balance, amount_in: tx.amount_in, amount_out: tx.amount_out, is_note: !!tx.is_note, row_no: tx.row_no ?? null, block })),
  ));
  const rowMapKey = JSON.stringify([ws?.id, active, activeSheet?.sha256, anchorRows]);
  const bands = mappedRows?.key === rowMapKey ? mappedRows.data : null;

  /** Vị trí dải ảnh của dòng đang chọn (chỉ khi dòng đó thuộc mặt đang xem). */
  const highlight = useMemo(() => {
    if (!selRow || !bands || selRow.sheet !== active) return null;
    const i = flatRowIndex(store, active, selRow);
    return i >= 0 && i < bands.bands.length ? bands.bands[i] : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selRow, bands, active, store]);

  /** Thứ tự phẳng của dòng đang chọn trong mặt đang xem (khung rê và kính lúp của SheetViewer cần); không thuộc mặt này → null. */
  const pickedIndex = (() => {
    if (!selRow || selRow.sheet !== active) return null;
    const i = flatRowIndex(store, active, selRow);
    return i >= 0 ? i : null;
  })();

  /** Thống kê từng mặt sổ, tính lại từ kho — kể cả các ô người dùng vừa sửa.
   *  Huy hiệu cột trái, bộ đếm「Còn N dòng」và phím n đều đi qua `analyzeRows` (lib/review.ts),
   *  nên ba nơi này không thể lệch nhau. */
  const perSheet: Record<string, PerSheet> = useMemo(() => {
    const out: Record<string, PerSheet> = {};
    for (const [sid, data] of Object.entries(store)) {
      const st = sheetStats(data.blocks);
      if (st.rows > 0) {
        out[sid] = {
          sheet_id: sid,
          rows: st.rows,
          need_check: st.need,
          fixed: st.fixed,
          confirmed: st.confirmed,
          edited: st.edited,
        };
      }
    }
    return out;
  }, [store]);

  /* Chỗ nối số dư giữa các mặt sổ LIỀN NHAU trong danh sách (task 1.6): khoá theo mặt sổ được kiểm.
     `alarms` = chỗ đứt đáng báo động (chắc cùng một sổ, chưa bấm「Không phải lỗi」) — tính riêng,
     không cộng vào số dòng cần soát. */
  const links = useMemo(() => sheetLinks(sheets, store), [sheets, store]);
  const linkByTo = useMemo(() => Object.fromEntries(links.map((l) => [l.to, l])), [links]);
  const alarms = useMemo(() => links.filter(isAlarm), [links]);

  /* Hai mặt sổ nghi là CÙNG MỘT TRANG chụp hai lần (task 1.7): quét cả hai thì giao dịch bị cộng gấp đôi.
     `dupPairs` đã loại các cặp người dùng bảo「Không phải trùng」(lưu ở server, `ws.dup_ok`). */
  const dupPairs = useMemo(() => duplicatePairs(sheets, store, ws?.dup_ok ?? []), [sheets, store, ws?.dup_ok]);
  const dupBadge = useMemo(() => dupBadges(dupPairs), [dupPairs]);

  /* Tóm tắt trước khi xuất, cho từng phạm vi (hộp Xuất file tự chọn phạm vi nào hiện phạm vi đó). Dùng đúng
     `perSheet`-style định nghĩa «cần soát», `alarms` và `dupPairs` ở trên nên không thể lệch với màn hình. */
  const exportSummaries = useMemo(() => {
    const make = (scope: "current" | "ticked" | "all") =>
      exportSummary(sheets, store, scopeIds(scope, store, active, ticked), links, dupPairs);
    return { current: make("current"), ticked: make("ticked"), all: make("all") };
  }, [sheets, store, active, ticked, links, dupPairs]);
  const dupWith = useMemo(
    () => Object.fromEntries(Object.entries(dupBadge).map(([b, p]) => [b, sheets.find((x) => x.id === p.a)?.name ?? p.a])),
    [dupBadge, sheets],
  );

  /* Lưới an toàn cho lớp phủ kéo-thả: mọi nhánh con đều có thể gọi
     stopPropagation (thẻ mặt sổ làm vậy để trang không xử lý lại), nên onDrop
     của trang không chắc chạy. Nghe ở mức CỬA SỔ thì luôn tắt được lớp phủ. */
  useEffect(() => {
    const clear = () => setDragging(false);
    window.addEventListener("drop", clear);
    window.addEventListener("dragend", clear);
    // Chuột rời hẳn cửa sổ khi đang kéo cũng phải tắt
    const leave = (e: DragEvent) => {
      if (!e.relatedTarget) clear();
    };
    window.addEventListener("dragleave", leave);
    return () => {
      window.removeEventListener("drop", clear);
      window.removeEventListener("dragend", clear);
      window.removeEventListener("dragleave", leave);
    };
  }, []);

  /** Chạy một thao tác đổi workspace. Trả về true nếu thành công. */
  const guard = async (fn: () => Promise<Workspace>): Promise<boolean> => {
    setBusy(true);
    setErr(null);
    try {
      const w = await fn();
      setWs(w);
      // GỘP: giữ nguyên các ô người dùng đã sửa ở những mặt sổ khác
      if (w.results) syncStore(w.results);
      return true;
    } catch (e) {
      setErr({ text: e instanceof Error ? e.message : String(e) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  /** Tải file lên. `beforeId` = chèn NGAY TRƯỚC mặt sổ đó (thả vào giữa danh sách).
   *
   * Thẻ tạm kèm thanh tiến độ hiện NGAY lúc thả file; máy chủ trả lời ngay khi nhận đủ file
   * (phần nặng chạy nền), rồi `hasBusy` ở trên lo việc hỏi lại tiến độ. */
  const upload = useCallback(
    async (files: File[], beforeId?: string) => {
      if (!ws) return;
      const ok = files.filter((f) => /\.(jpe?g|png|webp|pdf)$/i.test(f.name));
      // Loại không mở được thì NÓI RA: bỏ qua im lặng (ảnh HEIC, Word…) thì người dùng tưởng app hỏng
      const bad = files.filter((f) => !ok.includes(f)).map((f) => f.name);
      setErr(bad.length ? { text: t.fileUnsupported(bad.join(", ")) } : null);
      if (ok.length === 0) return;
      const pend: PendingUpload[] = ok.map((f) => ({
        key: Math.random().toString(36).slice(2),
        name: f.name,
        size: f.size,
        pct: 0,
      }));
      setUploads((prev) => [...prev, ...pend]);
      const sum = pend.reduce((n, u) => n + u.size, 0) || 1;
      try {
        const created = await addSheetsWithProgress(ws.id, ok, autoPrep, (sent, all) => {
          const bytes = (sent / Math.max(1, all)) * sum;   // bỏ phần đệm của multipart
          setUploads((prev) =>
            prev.map((u) => {
              const i = pend.findIndex((x) => x.key === u.key);
              if (i < 0) return u;
              const from = pend.slice(0, i).reduce((n, x) => n + x.size, 0);
              const pct = Math.round(((bytes - from) / Math.max(1, u.size)) * 100);
              return { ...u, pct: Math.max(0, Math.min(100, pct)) };
            }),
          );
        });
        const added = created.added;
        let next: Workspace = created;

        // File mới luôn được thêm vào CUỐI; nếu người dùng thả vào giữa danh
        // sách thì sắp lại cho đúng chỗ họ nhắm tới.
        if (beforeId && added.length) {
          const rest = created.sheets
            .map((sh) => sh.id)
            .filter((id) => !added.includes(id));
          const at = rest.indexOf(beforeId);
          if (at >= 0) {
            rest.splice(at, 0, ...added);
            next = await reorderSheets(ws.id, rest);
          }
        }

        setWs(next);
        if (next.results) syncStore(next.results);
        if (added.length) {
          setActive(added[0]);
          setTicked((prev) => new Set([...prev, ...added]));
          setBatch((prev) => [...prev, ...added]);
        }
        // Có file hỏng trong lô: các file tốt vẫn vào, file xấu báo ở đây
        if (created.errors?.length) {
          setErr({ text: created.errors.map((e) => e.message).join(" · ") });
        }
      } catch (e) {
        setErr({ text: e instanceof Error ? e.message : String(e) });
      } finally {
        setUploads((prev) => prev.filter((u) => !pend.some((x) => x.key === u.key)));
      }
    },
    [ws, autoPrep, t],
  );

  /** Cho máy tự xoay + cắt gọn các mặt sổ đang tích chọn (mặt đã quét bị bỏ qua). */
  const runAutoprep = async () => {
    if (!ws) return;
    const ids = tickedIds().filter(
      (id) => (sheets.find((s) => s.id === id)?.status ?? "ready") === "ready",
    );
    if (ids.length === 0) return;
    setErr(null);
    try {
      const r = await autoprepSheets(ws.id, ids);
      setWs(r);
      if (r.queued.length) setBatch((prev) => [...prev, ...r.queued]);
      if (r.skipped.length) setErr({ text: t.autoSkipped(r.skipped.length) });
    } catch (e) {
      setErr({ text: e instanceof Error ? e.message : String(e) });
    }
  };

  const toggle = (id: string) => {
    setTicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setLastTicked(id);
  };

  /** Shift+tick: tick cả dải từ lần tick trước tới đây. */
  const toggleRange = (id: string) => {
    const ids = sheets.map((s) => s.id);
    const a = lastTicked ? ids.indexOf(lastTicked) : -1;
    const b = ids.indexOf(id);
    if (a < 0 || b < 0) return toggle(id);
    const [from, to] = a < b ? [a, b] : [b, a];
    setTicked((prev) => new Set([...prev, ...ids.slice(from, to + 1)]));
    setLastTicked(id);
  };

  const allTicked = sheets.length > 0 && ticked.size === sheets.length;
  const tickedIds = () => sheets.filter((s) => ticked.has(s.id)).map((s) => s.id);
  /** Mọi mặt đang tick đã có kết quả còn khớp ảnh: quét không còn là việc chính nữa. */
  const scanDone =
    Object.keys(store).length > 0 &&
    sheets.filter((s) => ticked.has(s.id)).every((s) => s.scanned && store[s.id]?.blocks?.length);

  /* Gợi ý dưới nút quét: hỏi ước tính cho các mặt đang tích. Chỉ là phần phụ nên lỗi thì im lặng.
     `estKey` (danh sách id) và `estStamp` (sha256 — xoay/cắt đổi ảnh thì kết quả lưu sẵn không còn khớp)
     là CHUỖI để effect không chạy lại vô ích; `scanning` để quét xong tính lại. */
  const estSheets = sheets.filter((s) => ticked.has(s.id) && (s.status ?? "ready") === "ready");
  const estKey = estSheets.map((s) => s.id).join(",");
  const estStamp = estSheets.map((s) => s.sha256).join(",");
  const estWs = ws?.id;
  const estFull = `${estKey}|${estStamp}`;       // ước tính chỉ được vẽ khi khoá khớp lựa chọn HIỆN TẠI
  useEffect(() => {
    if (!estWs || !estKey || scanning) return;
    const ac = new AbortController();
    const timer = setTimeout(() => {
      scanEstimate(estWs, estKey.split(","), ac.signal)
        .then((data) => setEstimate({ key: `${estKey}|${estStamp}`, data }))
        .catch(() => {
          if (!ac.signal.aborted) setEstimate(null);
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, [estWs, estKey, estStamp, scanning]);

  /* F5 giữa lúc quét: hồ sơ vừa nạp xong mà máy chủ còn lần quét dở thì nghe tiếp (nó phát lại từ đầu). */
  useEffect(() => {
    if (!estWs) return;
    let alive = true;
    activeJob(estWs)
      .then((job) => {
        if (!alive || !job || stopSse.current) return;
        // followJob trước: không nghe được (đã có ai nghe job này) thì không bật `scanning`, khỏi kẹt "đang quét"
        if (!followJob(job.id, job.sheet_ids, estWs)) return;
        setScanning(true);
        setErr(null);
        setProgress(null);
        setStates(Object.fromEntries(job.sheet_ids.map((id) => [id, "wait" as const])));
        setStopping(!!job.stopping);
      })
      .catch(() => { /* không hỏi được thì thôi: chỉ mất việc theo dõi tiếp */ });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [estWs]);

  /** Dòng gợi ý dưới nút quét, đã dịch sẵn (null = không có gì để nói). */
  const hintText = (() => {
    if (scanning && linkDown) return t.scanLinkDown;
    if (scanning && stopping) return t.scanStopping;
    if (scanning && progress?.wait) return t.scanBusyWait(progress.wait);
    if (scanning || !estKey || !estimate || estimate.key !== estFull) return null;
    const est = estimate.data;
    const h = scanHint(est);
    if (h.kind === "none") return null;
    if (h.kind === "allFree") return t.scanHintAllFree;
    let txt = h.kind === "mixed" ? t.scanHintMixed(h.fresh, h.free) : t.scanHintAllNew(h.fresh);
    if (est.demo_left != null) txt += t.scanHintLeft(est.demo_left);
    const usd = prefs.showCost ? formatUsd(est.est_usd) : null;
    if (usd) txt += t.scanHintCost(usd);
    return txt;
  })();


  /** Các dòng của mặt đang xem kèm「có cần soát không」và ô cần đặt con trỏ — dùng cho phím n/p.
   *
   * Lấy từ `analyzeRows` chứ không đọc `status` đóng băng của máy: sửa một ô là phím n thôi dẫn
   * về dòng đã xong, và ✓ một dòng là dòng đó hết bị tính.
   */
  const flatRows = useMemo(() => {
    if (!active) return [];
    const data = store[active];
    if (!data) return [];
    return data.blocks.flatMap((b, bi) =>
      analyzeRows(b.rows).map((info, ri) => ({
        ref: { sheet: active, block: bi, row: ri } as TxRef,
        bad: info.need,
        field: info.field,
      })),
    );
  }, [active, store]);

  // Cùng số với huy hiệu ở cột trái (cùng `perSheet`)
  const badCount = active ? (perSheet[active]?.need_check ?? 0) : 0;
  /** Kho mới nhất — cho các hàm bất đồng bộ (học từ điển xong mới đếm «dòng giống») khỏi đọc bản đã cũ. */
  const storeRef = useRef(store);
  storeRef.current = store;
  /** Số dòng cần soát của TOÀN hồ sơ — «Soát nhanh» đi qua mọi mặt sổ. */
  const totalNeed = Object.values(perSheet).reduce((n, s) => n + s.need_check, 0);
  const totalRows = Object.values(perSheet).reduce((n, s) => n + s.rows, 0);

  /** Thoát «Soát nhanh»: bảng nhảy về ĐÚNG dòng đang xem (con trỏ vào ô gây lệch). */
  const closeQuick = (ref: RowRef | null, field: FocusField | null) => {
    setQuickOpen(false);
    if (!ref) return;
    setActive(ref.sheet);
    setSelRow(ref);
    setPendingFocus({ ref, field: field ?? "description" });
  };

  /* Đặt con trỏ vào ô gây lệch — SAU khi React đã vẽ dòng mới.
     Không dùng requestAnimationFrame trong hàm xử lý: nó có thể chạy trước khi
     React commit, lúc đó chưa tìm được ô. */
  useEffect(() => {
    if (!pendingFocus) return;
    const { ref, field } = pendingFocus;
    const tr = document.querySelector<HTMLElement>(
      `[data-row="${ref.sheet}:${ref.block}:${ref.row}"]`,
    );
    tr?.scrollIntoView({ block: "nearest" });
    // Tìm ô theo `data-field` chứ không theo số thứ tự: thêm/bớt cột (行, 区分…) không làm lệch
    const el = tr?.querySelector<HTMLInputElement>(`input[data-field="${field}"]`);
    el?.focus();
    el?.select();
    setPendingFocus(null);
  }, [pendingFocus]);

  /* Lộ dòng vừa bấm trên ảnh: cuộn tới + nháy. Cũng chạy sau khi React vẽ (xem effect trên). Điện thoại: bảng đang ở thẻ
     ẩn thì scrollIntoView không có tác dụng, dòng vẫn được chọn; người dùng sang thẻ bảng bằng nút «表で見る» của kính lúp. */
  useEffect(() => {
    if (!pendingReveal) return;
    const tr = document.querySelector<HTMLElement>(
      `[data-row="${pendingReveal.sheet}:${pendingReveal.block}:${pendingReveal.row}"]`,
    );
    if (!tr) return;
    tr.scrollIntoView({ block: "nearest" });
    tr.classList.remove("row-flash");
    void tr.offsetWidth;      // khởi động lại animation nếu bấm lại đúng dòng đó
    tr.classList.add("row-flash");
    const timer = window.setTimeout(() => tr.classList.remove("row-flash"), 700);
    // Không đặt lại state về null: mỗi lần bấm tạo object mới nên effect tự chạy lại, còn cleanup này không bị kích sớm
    return () => {
      window.clearTimeout(timer);
      tr.classList.remove("row-flash");
    };
  }, [pendingReveal]);

  // Show the geometry band as soon as it is ready, then replace it with a
  // content-matched band. The latter never moves an old sheet's highlight.
  useEffect(() => {
    if (!ws || !activeSheet || anchorRows === "[]") return;
    let alive = true;
    const abort = new AbortController();
    const rows = JSON.parse(anchorRows) as AnchorRow[];
    rowMapEstimate(ws.id, activeSheet.id, rows.length, abort.signal)
      .then(data => {
        if (alive && data.bands.length === rows.length) setMappedRows(previous =>
          previous?.key === rowMapKey && previous.data?.ocr_status === "ready"
            ? previous : { key: rowMapKey, data });
      })
      .catch(() => { /* OCR request can still supply the result. */ });
    // Wait only for an actual edit burst, not for a click on a result row.
    const timer = setTimeout(() => {
      rowMap(ws.id, activeSheet.id, rows, activeSheet.sha256, abort.signal)
        .then(data => {
          if (alive && data.image_revision === activeSheet.sha256) setMappedRows({ key: rowMapKey, data });
        })
        .catch(() => {
          if (alive) setMappedRows(previous => previous?.key === rowMapKey
            ? previous : { key: rowMapKey, data: null });
        });
    }, 120);
    return () => {
      alive = false;
      clearTimeout(timer);
      abort.abort();
    };
  }, [ws?.id, activeSheet?.id, activeSheet?.sha256, anchorRows, rowMapKey]);


  /** Nhảy tới dòng cần soát kế tiếp và ĐẶT CON TRỎ vào chính ô gây lệch.
   *
   * Chỉ cuộn tới thì màu vàng đã làm được rồi; giá trị nằm ở chỗ gõ được ngay
   * mà không phải với chuột tìm đúng ô.
   */
  const jumpBad = (dir: 1 | -1, from: TxRef | null = selRow, skipFrom = false): boolean => {
    if (flatRows.length === 0) return false;
    const cur = from
      ? flatRows.findIndex(
          (r) =>
            r.ref.sheet === from.sheet && r.ref.block === from.block && r.ref.row === from.row,
        )
      : -1;
    for (let k = 1; k <= flatRows.length; k++) {
      const i =
        (cur + dir * k + flatRows.length * 2) % flatRows.length;
      if (!flatRows[i].bad) continue;
      // Vừa ✓ xong dòng `from` mà bảng chưa vẽ lại: nó vẫn còn "bad" trong flatRows, đừng nhảy về chính nó
      if (skipFrom && i === cur) continue;
      const { ref, field } = flatRows[i];
      setSelRow(ref);
      setPendingFocus({ ref, field });   // effect bên dưới sẽ focus sau khi vẽ
      return true;
    }
    return false;
  };

  /* Sau khi áp một gợi ý sửa: dòng đã hết cờ thì tự sang dòng cần soát kế; còn cờ khác thì ở lại và
     đặt con trỏ vào ô cần xem. Chạy SAU khi bảng vẽ lại (flatRows đã tính theo dữ liệu mới) — dùng
     flatRows cũ thì sẽ nhảy nhầm vào dòng kế vừa hết lệch theo. */
  useEffect(() => {
    if (!jumpNext) return;
    const here = flatRows.find(
      (r) => r.ref.sheet === jumpNext.sheet && r.ref.block === jumpNext.block && r.ref.row === jumpNext.row,
    );
    if (here?.bad) {
      setSelRow(here.ref);
      setPendingFocus({ ref: here.ref, field: here.field });
    } else {
      jumpBad(1, jumpNext, true);
    }
    setJumpNext(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpNext, flatRows]);

  /* Từ «Tóm tắt trước khi xuất»: đợi bảng của mặt sổ đích vẽ xong (flatRows tính theo mặt đang xem) rồi nhảy tới
     dòng cần soát đầu tiên của nó. */
  useEffect(() => {
    if (!goNeed || active !== goNeed) return;
    jumpBad(1, null);
    setGoNeed(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goNeed, active, flatRows]);

  /** Thanh gợi ý: vì sao dòng đang chọn vàng + các phương án sửa một chạm (null nếu dòng không cần soát). */
  const fixBar = useMemo(() => {
    if (!selRow) return null;
    const rows = store[selRow.sheet]?.blocks[selRow.block]?.rows;
    const tx = rows?.[selRow.row];
    if (!rows || !tx) return null;
    const info = analyzeRows(rows)[selRow.row];
    if (info.state !== "review") return null;
    return { ref: selRow, explain: explainOpen(tx, info, lang), fixes: suggestFixes(rows, selRow.row) };
  }, [selRow, store, lang]);

  /** Chỉnh ảnh CHỈ tác động mặt đang xem. */
  const editTarget = () => (active ? [active] : []);

  /** Nghe một lần quét đang chạy (SSE): dùng cho cả lần vừa bấm lẫn lần quét còn dở sau khi F5.
   *  Máy chủ phát lại mọi sự kiện từ đầu nên trạng thái từng mặt tự dựng lại đúng. */
  const followJob = (jobId: string, ids: string[], wsId: string): boolean => {
    // Một job chỉ được nghe MỘT lần (StrictMode chạy effect hai lần; người dùng có thể bấm quét ngay lúc đang nạp lại)
    if (followed.current === jobId) return false;
    followed.current = jobId;
    setJobId(jobId);
    setStopping(false);
    setLinkDown(false);
    stopSse.current = followScan({
      open: (onEvent, onDrop) => listenEvents(jobId, onEvent, onDrop),
      check: async () => {
        try {
          const j = await getJob(jobId);
          return j.status === "done" || j.status === "error" ? "ended" : "running";
        } catch (e) {
          // Máy chủ trả lời nhưng không biết lần quét này: vừa khởi động lại (danh sách nằm trong bộ nhớ)
          if (e instanceof ApiError && e.status === 404) return "gone";
          throw e;
        }
      },
      onLink: (up) => setLinkDown(!up),
      onEvent: (e) => {
        setStates((prev) => nextStates(prev, ids, e));
        setProgress((prev) => nextProgress(prev, e));
        if (e.stage === "stopping") setStopping(true);
        if (e.stage === "error") setErr(scanErr({ code: e.code, sheet: e.sheet, info: e.info, text: e.message }, ids));
      },
      onEnd: (how) => void finishScan(jobId, ids, wsId, how),
    });
    return true;
  };

  /** Lần quét đã kết thúc (hoặc mất dấu): lấy kết quả về và nói rõ mặt nào CHƯA có. */
  const finishScan = async (jobId: string, ids: string[], wsId: string, how: FollowEnd) => {
    try {
      let read: string[] = [];
      if (how === "ended") {
        const done = await untilOnline(() => getJob(jobId), (up) => setLinkDown(!up));
        const failed = done.failed ?? [];
        read = done.result?.sheet_ids ?? [];
        if (done.error) {
          setErr(scanErr({ code: done.error_code, sheet: done.error_sheet, info: done.error_info, text: done.error }, ids));
        } else if (failed.length) {
          const retry = failed.filter((f) => canRetry(f.code)).map((f) => f.sheet_id);
          setErr({ text: "", failed, okCount: read.length, retry: retry.length ? retry : undefined });
        }
        if (done.cancelled) {
          const bad = new Set(failed.map((f) => f.sheet_id));
          const left = ids.filter((id) => !read.includes(id) && !bad.has(id));
          setToast({
            id: Date.now(),
            text: t.scanStopped(read.length, left.length),
            actions: left.length ? [{ label: t.scanResume(left.length), onClick: () => void requestScanLatest.current(left) }] : [],
            ms: 12000,
          });
        }
      } else {
        setErr({ code: how === "gone" ? "scan_gone" : "scan_lost", text: "", retry: how === "gone" ? ids : undefined });
        // Không biết mặt nào đã xong: gỡ «đang chờ / đang quét» để thẻ không kẹt
        setStates((prev) => settleStates(prev, ids, []));
      }
      if (how !== "lost") {
        // Nạp lại từ backend: kho đã được lưu theo TỪNG mặt sổ nên kết quả
        // các mặt quét trước vẫn còn nguyên.
        const w = await untilOnline(() => getWorkspace(wsId), (up) => setLinkDown(!up));
        setWs(w);
        // Chỉ những mặt VỪA ĐỌC ĐƯỢC mới lấy bản mới; các mặt khác (kể cả mặt quét
        // hỏng) giữ nguyên bản người dùng đang sửa dở.
        syncStore(w.results ?? {}, read);
        setStates((prev) => settleStates(prev, ids, read));
        // Quét xong mà khung phải trống thì người dùng tưởng thất bại →
        // tự mở mặt sổ đầu tiên vừa quét mà CÓ giao dịch
        const first = read.find((id) => w.results?.[id]?.blocks?.length);
        if (first) {
          setActive(first);
          setPane("result");          // màn hẹp: quét xong là để xem bảng, không bắt người dùng tự tìm thẻ (màn rộng không đổi gì)
        }
      }
    } catch (e) {
      setStates((prev) => settleStates(prev, ids, []));
      setErr(e instanceof TypeError ? { code: "scan_lost", text: "" } : { text: e instanceof Error ? e.message : String(e) });
    }
    stopSse.current = null;
    followed.current = null;
    setJobId(null);
    setStopping(false);
    setLinkDown(false);
    setScanning(false);
    window.dispatchEvent(new Event("tsucho:quota"));       // thanh dùng thử đếm lại số lượt còn
  };

  const stopScan = async () => {
    if (!jobId || stopping) return;
    setStopping(true);
    try {
      await cancelJob(jobId);
    } catch {
      setStopping(false);           // chưa gửi được: cho bấm lại
    }
  };

  const runScan = async (ids: string[]) => {
    // Mặt sổ còn đang xử lý nền chưa quét được (server cũng trả 409)
    ids = ids.filter((id) => (sheets.find((s) => s.id === id)?.status ?? "ready") === "ready");
    if (!ws || ids.length === 0) return;

    setScanning(true);
    setErr(null);
    setProgress(null);
    setEstimate(null);            // quét xong thì số «AI sẽ đọc N mặt · còn M» đã khác: chờ hỏi lại, đừng hiện số cũ
    setStates(Object.fromEntries(ids.map((id) => [id, "wait" as const])));

    try {
      const job = await startScan(ws.id, ids);
      followJob(job.id, ids, ws.id);
    } catch (e) {
      setErr(
        e instanceof ApiError
          ? { code: e.code, info: e.info as NonNullable<ErrInfo>["info"], text: e.message }
          : { text: e instanceof Error ? e.message : String(e) },
      );
      // Chưa quét được (mạng, hết lượt…): gỡ chữ «待機中» đã đặt trước đó. Về «chưa quét» chứ không «failed»,
      // vì «không quét được» sai nghĩa với lỗi hết lượt / mất mạng — lỗi đã nằm trên thanh đỏ.
      setStates((prev) => {
        const next = { ...prev };
        for (const id of ids) delete next[id];
        return next;
      });
      setScanning(false);
    }
  };

  /** MỘT cửa duy nhất cho mọi thao tác quét của người dùng: hỏi máy chủ ước tính MỚI (không dùng gợi ý
   *  cũ, có thể đã lỗi thời) rồi mới quyết định quét luôn, hỏi lại, hay chặn vì hết lượt dùng thử. */
  const requestScan = async (ids: string[]) => {
    ids = ids.filter((id) => (sheets.find((s) => s.id === id)?.status ?? "ready") === "ready");
    if (!ws || ids.length === 0 || scanning || scanGate.current) return;
    scanGate.current = true;       // chặn bấm đúp trong lúc chờ ước tính
    try {
      let est: ScanEstimate | null = null;
      try {
        est = await scanEstimate(ws.id, ids);
      } catch {
        /* không ước tính được thì cứ quét như trước: máy chủ vẫn tự chặn hạn mức */
      }
      // Trong lúc chờ ước tính có thể đã có lần quét khác bắt đầu (`scanning` của closure đã cũ): bỏ qua lặng lẽ
      if (scanningRef.current || stopSse.current) return;
      if (est && overDemoQuota(est)) {
        setErr({ code: "demo_quota", info: { limit: est.demo_limit ?? 0 }, text: "" });
        return;
      }
      if (est && needsScanConfirm(est, prefs.showCost)) {
        const usd = prefs.showCost && est.new > 0 ? formatUsd(est.est_usd) : null;
        setConfirm({
          title: t.scanAskTitle,
          message: [
            t.scanAskFresh(est.new),
            est.free > 0 ? t.scanAskFree(est.free) : "",
            usd ? t.scanAskCost(usd) : "",
            est.demo_left != null ? t.scanAskLeft(est.demo_left) : "",
          ].filter(Boolean).join(" "),
          label: t.scanAskGo,
          run: () => void runScan(ids),
        });
        return;
      }
      void runScan(ids);
    } finally {
      scanGate.current = false;
    }
  };

  // Nút trong thông báo «Đã dừng» sống lâu hơn lần vẽ tạo ra nó: gọi bản MỚI NHẤT, không gọi closure cũ
  const requestScanLatest = useRef(requestScan);
  useEffect(() => {
    requestScanLatest.current = requestScan;
  });

  /** Đổi một dòng trong kho. Mọi hàm sửa đều đi qua đây nên Ctrl+Z bao hết. */
  const patchRows = (
    sheetId: string,
    blockIndex: number,
    fn: (rows: Tx[]) => Tx[],
  ) => {
    commitStore((prev) => {
      const data = prev[sheetId];
      const cur = data?.blocks[blockIndex];
      if (!data || !cur) return prev;
      const rows = fn(cur.rows);
      // fn trả lại đúng mảng cũ = không có gì đổi: đừng tạo bước Ctrl+Z hay lượt autosave rỗng
      if (rows === cur.rows) return prev;
      const blocks = data.blocks.map((b, bi) => (bi === blockIndex ? { ...b, rows } : b));
      return { ...prev, [sheetId]: { ...data, blocks } };
    });
  };

  const undoEdit = () =>
    setHist((h) =>
      h.past.length === 0
        ? h
        : {
            past: h.past.slice(0, -1),
            present: h.past[h.past.length - 1],
            future: [h.present, ...h.future.slice(0, 49)],
          },
    );

  const redoEdit = () =>
    setHist((h) =>
      h.future.length === 0
        ? h
        : {
            past: [...h.past.slice(-49), h.present],
            present: h.future[0],
            future: h.future.slice(1),
          },
    );

  /** Thay kho do NGƯỜI DÙNG sửa → có vào lịch sử Ctrl+Z. */
  const commitStore = (next: (prev: ResultStore) => ResultStore) =>
    setHist((h) => {
      const present = next(h.present);
      if (present === h.present) return h;       // không đổi gì thì không ghi vào lịch sử
      return { past: [...h.past.slice(-49), h.present], present, future: [] };
    });

  /** Đồng bộ kết quả từ server. GỘP chứ không ghi đè, và KHÔNG vào lịch sử.
   *
   * Ghi đè cả kho là nguyên nhân làm mất các ô người dùng đã sửa ở mặt sổ khác
   * mỗi khi quét thêm file, xoá file hay đổi thứ tự. Chỉ những mặt vừa được
   * quét lại (`replace`) mới lấy bản mới từ server.
   */
  const syncStore = (fromServer: ResultStore, replace: string[] = []) => {
    setAutoTick((n) => n + 1);
    return setHist((h) => {
      const merged: ResultStore = { ...fromServer };
      for (const [sid, local] of Object.entries(h.present)) {
        if (!replace.includes(sid) && fromServer[sid]) merged[sid] = local;
      }
      // Mặt sổ đã bị xoá ở server thì cũng bỏ khỏi kho
      for (const sid of Object.keys(merged)) {
        if (!fromServer[sid]) delete merged[sid];
      }

      /* Mặt nào vừa lấy từ server thì coi như đã lưu, mặt nào giữ bản sửa tại
         chỗ thì vẫn còn nợ. Thiếu bước này, autosave sẽ gửi lại toàn bộ kho
         ngay sau mỗi lần quét. (Phép tính chỉ dựa trên dữ liệu đầu vào nên
         chạy hai lần cũng ra cùng kết quả — an toàn với StrictMode.) */
      const known: ResultStore = {};
      for (const sid of Object.keys(merged)) {
        const fromSrv = merged[sid] === fromServer[sid];
        const prev = savedRef.current[sid];
        if (fromSrv) known[sid] = merged[sid];
        else if (prev) known[sid] = prev;
      }
      savedRef.current = known;

      return { ...h, present: merged };
    });
  };

  /** Đẩy các mặt sổ đã sửa lên server. Gọi qua bộ đếm giờ ở effect bên dưới. */
  const flushSave = useCallback(async (wsId: string, snapshot: ResultStore) => {
    const dirty = Object.keys(snapshot).filter(
      (sid) => snapshot[sid] !== savedRef.current[sid],
    );
    if (dirty.length === 0) return;
    setSaveState("saving");
    try {
      for (const sid of dirty) {
        await saveSheetResult(wsId, sid, snapshot[sid].blocks, snapshot[sid].link_ok ?? null);
        savedRef.current[sid] = snapshot[sid];
      }
      setSaveState("saved");
    } catch (e) {
      // Báo thẳng ra màn hình: im lặng nuốt lỗi ở đây chính là kiểu mất dữ
      // liệu mà autosave sinh ra để chống.
      setSaveState("error");
      setErr({ text: e instanceof Error ? e.message : String(e) });
    }
  }, []);

  /* Chờ ~800ms sau nhịp gõ cuối mới ghi — gõ từng chữ mà mỗi chữ một request
     thì vừa nặng server vừa dễ ghi chồng lên nhau. */
  useEffect(() => {
    if (!ws) return;
    const dirty = Object.keys(store).some((sid) => store[sid] !== savedRef.current[sid]);
    if (!dirty) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void flushSave(ws.id, store), 800);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [store, ws, flushSave]);

  /* Đóng tab lúc còn đang nợ thì hỏi lại. Chỉ hỏi khi thật sự chưa lưu xong,
     nên bình thường người dùng không bao giờ thấy hộp thoại này. */
  useEffect(() => {
    const onLeave = (e: BeforeUnloadEvent) => {
      const dirty = Object.keys(store).some(
        (sid) => store[sid] !== savedRef.current[sid],
      );
      if (dirty) e.preventDefault();
    };
    window.addEventListener("beforeunload", onLeave);
    return () => window.removeEventListener("beforeunload", onLeave);
  }, [store]);

  /** Sửa một ô. Autosave ở trên sẽ đẩy lên server ngay sau đó. */
  const editCell: EditFn = (ref, field, value) => {
    const before = store[ref.sheet]?.blocks[ref.block]?.rows[ref.row];
    // Toàn bộ luật nằm ở lib/review.ts (có test): ngày gõ tay đổi sang ISO, nhớ giá trị MÁY ĐỌC
    // vào `orig`, và trả lại đúng mảng cũ nếu không có gì đổi (gõ lại giá trị đang có).
    patchRows(ref.sheet, ref.block, (rows) => applyEdit(rows, ref.row, field, value));
    // Từ điển sửa lỗi (3.3): học từ MỘT lần ghi nhận ô (không phải từng phím), chỉ ô chữ do máy đọc
    if (before && isDictField(field)) {                // chế độ «Tắt»: corr.learn tự bỏ qua
      const pair = learnableEdit(before, field, typeof value === "string" ? value : null);
      if (pair) void learnFromEdit(field, pair.wrong, pair.right);
    }
  };

  /** Học một cặp sai→đúng, rồi hỏi «áp cho N dòng giống vậy?» (chế độ gợi ý) hoặc tự áp (chế độ tự áp, vẫn báo). */
  const learnFromEdit = async (field: DictField, wrong: string, right: string) => {
    const entry = await corr.learn(field, wrong, right);
    if (!entry) return;
    const order = sheets.map((s) => s.id);
    const key = wrongKey(wrong);
    const n = similarRows(storeRef.current, order, field, key, right).length;
    const applyAll = () =>
      commitStore((prev) => applyToRows(prev, similarRows(prev, order, field, key, right), field, right));
    const id = Date.now();
    // Học là việc máy tự làm, nên lần nào cũng phải có lối bỏ ngay tại chỗ (toàn bộ từ điển nằm ở ⚙)
    const forget = { label: t.dictForget, onClick: () => void corr.remove(entry.id).catch(() => {}) };
    if (n === 0) {
      setToast({ id, text: t.dictLearned(wrong, right), actions: [forget], ms: 7000 });
    } else if (corr.mode === "auto") {
      applyAll();
      setToast({ id, text: t.dictAutoDone(n), actions: [{ label: t.undoEdit, onClick: undoEdit }] });
    } else {
      setToast({ id, text: t.dictLearnedAsk(wrong, right, n), actions: [{ label: t.dictApply, onClick: applyAll }, { label: t.dictNo, onClick: () => {} }], ms: 12000 });
    }
  };

  /** Nhận gợi ý của từ điển cho MỘT ô (bấm 💡 hoặc Tab): một lần sửa như mọi lần, đánh dấu «sửa theo từ điển». */
  const acceptSuggestion = (ref: RowRef, field: DictField, right: string) =>
    commitStore((prev) => applyToRows(prev, [ref], field, right));

  /* Chế độ «tự áp»: chạy MỘT lượt sau khi kết quả mới nạp về (mở hồ sơ, quét xong) — không chạy sau mỗi lần người sửa
     ô, nếu không người dùng gõ lại chữ trùng khoá từ điển là bị sửa ngược ngay. Luôn báo + hoàn tác được. */
  useEffect(() => {
    if (autoTick === 0 || corr.mode !== "auto" || !corr.loaded) return;
    const order = sheets.map((s) => s.id);
    const r = autoApplyAll(store, order, corr.index);
    setAutoTick(0);
    if (r.changed > 0) {
      commitStore(() => r.store);
      setToast({ id: Date.now(), text: t.dictAutoDone(r.changed), actions: [{ label: t.undoEdit, onClick: undoEdit }] });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoTick, corr.mode, corr.loaded, corr.index]);

  /** Lưu thông tin sổ (銀行名…) của một khối, và điền luôn cho các mặt sau chưa có thông tin nếu `propagate`.
   *  Đi qua commitStore nên Ctrl+Z hoàn tác CẢ lượt (kể cả các mặt được điền theo) và autosave tự lưu. */
  const saveMeta = (ref: BlockRef, draft: MetaDraft, propagate: boolean) =>
    commitStore((prev) => applyMetaEdit(sheets.map((s) => s.id), prev, ref, draft, propagate));

  /** Bấm ✓ / bỏ ✓「đã soát」của một dòng. Đi qua patchRows nên Ctrl+Z hoàn tác được và autosave tự lưu. */
  const toggleReviewed: RowActionFn = (ref) => {
    const now = Math.floor(Date.now() / 1000);       // lấy giờ NGOÀI hàm cập nhật state (React có thể gọi nó hai lần)
    patchRows(ref.sheet, ref.block, (rows) => setReviewed(rows, ref.row, !rows[ref.row]?.reviewed, now));
  };

  /** Xoá một dòng (có hỏi lại) — dùng khi model đọc thừa một dòng. */
  const deleteRow: RowActionFn = (ref) =>
    setConfirm({
      title: t.confirmDeleteRowTitle,
      message: t.confirmDeleteRowMsg,
      label: t.deleteRow,
      danger: true,
      run: () =>
        patchRows(ref.sheet, ref.block, (rows) => rows.filter((_, i) => i !== ref.row)),
    });

  /** Chèn một dòng trống NGAY DƯỚI dòng `ref` — dùng khi máy bỏ sót dòng (chuỗi số dư không bắt
   *  được). Dòng mới có `added: true` nên cần ✓; con trỏ nhảy vào ô ngày của nó để gõ luôn. */
  const addRow = (ref: TxRef) => {
    const row = blankRow(ref.sheet);       // tạo NGOÀI hàm cập nhật state (React có thể gọi nó hai lần)
    patchRows(ref.sheet, ref.block, (rows) => insertRowAfter(rows, ref.row, row));
    const made: TxRef = { sheet: ref.sheet, block: ref.block, row: ref.row + 1 };
    setSelRow(made);
    setPendingFocus({ ref: made, field: "date" });
  };

  /** Nút ↺: trả một ô về giá trị MÁY ĐỌC (và xoá nó khỏi `orig`). */
  const restoreCell: RestoreFn = (ref, field) =>
    patchRows(ref.sheet, ref.block, (rows) => restoreField(rows, ref.row, field));

  /** 「Không phải trùng」: ghi vào server rồi đóng hộp so sánh; cặp này không bị nghi nữa. */
  const notDuplicate = (p: DupPair) => {
    if (!ws) return;
    setDupOpen(null);
    void guard(() => markNotDuplicate(ws.id, p.a, p.b));
  };
  /** 「Xoá mặt bên phải」: xoá bản nghi là chụp lại (có hỏi lại như mọi lần xoá mặt sổ). */
  const deleteDupRight = (p: DupPair) => {
    const sh = sheets.find((x) => x.id === p.b);
    if (!ws || !sh) return;
    setConfirm({
      title: t.confirmDeleteSheetTitle,
      message: t.confirmDeleteSheetMsg(sh.name),
      warning: store[sh.id]?.blocks?.length ? t.confirmDeleteSheetHasResult : undefined,
      label: t.deleteSheet,
      danger: true,
      run: () => {
        setDupOpen(null);
        if (active === sh.id) setActive(null);
        setTicked((prev) => {
          const next = new Set(prev);
          next.delete(sh.id);
          return next;
        });
        void guard(() => deleteSheet(ws.id, sh.id));
      },
    });
  };

  /** 「Không phải lỗi」cho một chỗ đứt chuỗi: nhớ ở file kết quả của mặt sổ được kiểm, kèm mặt trước và
   *  mức chênh (đổi thứ tự hoặc sửa số làm chỗ đứt khác đi thì xác nhận cũ hết hiệu lực). Hoàn tác được. */
  const dismissLink = (l: SheetLink) =>
    commitStore((prev) => {
      const r = prev[l.to];
      if (!r || l.diff == null) return prev;
      return { ...prev, [l.to]: { ...r, link_ok: { prev: l.from, diff: l.diff } } };
    });
  const undismissLink = (to: string) =>
    commitStore((prev) => {
      const r = prev[to];
      return r?.link_ok ? { ...prev, [to]: { ...r, link_ok: null } } : prev;
    });
  /** Bấm một mục trong «Tóm tắt trước khi xuất»: đóng hộp rồi nhảy tới chỗ đó. */
  const jumpFromExport = (kind: "need" | "break" | "dup", s: ExportSummary) => {
    setShowExport(false);
    if (kind === "need" && s.firstNeed) {
      setActive(s.firstNeed);
      setPane("result");
      setGoNeed(s.firstNeed);                 // effect bên dưới đặt con trỏ vào ô lệch SAU khi bảng của mặt đó vẽ xong
    } else if (kind === "break" && s.firstBreak) {
      setMode("list");
      setActive(s.firstBreak.to);
      setPane("result");
    } else if (kind === "dup" && s.firstDup) {
      setDupOpen(s.firstDup);
    }
  };
  /** Bấm chip「⚠ N chỗ đứt」: sang dạng danh sách và cuộn tới mặt sổ có chỗ đứt đầu tiên. */
  const goFirstBreak = () => {
    if (!alarms.length) return;
    setMode("list");
    setActive(alarms[0].to);
    setPane("result");
  };

  /** Bấm một gợi ý sửa. Là một lần sửa như mọi lần khác (Ctrl+Z hoàn tác được). */
  const applyFixAt = (ref: TxRef, fix: Fix) => {
    patchRows(ref.sheet, ref.block, (rows) => applyFix(rows, ref.row, fix));
    if (fix.kind === "addrow") {
      // Dòng sót mới nằm đúng chỗ dòng cũ; con trỏ vào 摘要 của nó để điền tên từ ảnh
      setSelRow(ref);
      setPendingFocus({ ref, field: "description" });
    } else {
      setJumpNext(ref);
    }
  };

  /** 「✓ Xác nhận cả mặt sổ」: ✓ mọi dòng của một khối. Còn dòng NG thì hỏi lại trước. */
  const confirmAll = (sheetId: string, block: number) => {
    const rows = store[sheetId]?.blocks[block]?.rows;
    if (!rows) return;
    const todo = rows.filter((r) => !r.is_note && !r.reviewed).length;
    if (todo === 0) return;
    const now = Math.floor(Date.now() / 1000);
    const run = () => patchRows(sheetId, block, (rs) => setAllReviewed(rs, now));
    const ng = ngCount(rows);
    if (ng === 0) return run();
    setConfirm({
      title: t.confirmAllTitle,
      message: t.confirmAllMsg(todo),
      warning: t.confirmAllNg(ng),
      label: t.confirmAll,
      run,
    });
  };

  /** Ctrl+Enter: ✓ dòng đang đứng, rồi nhảy tới dòng cần soát kế tiếp. Trả true nếu đã nhảy được. */
  const confirmAndNext = (ref: TxRef | null): boolean => {
    if (ref) {
      const now = Math.floor(Date.now() / 1000);
      patchRows(ref.sheet, ref.block, (rows) => setReviewed(rows, ref.row, true, now));
    }
    return jumpBad(1, ref ?? selRow, true);
  };

  /** Suy số dư còn trống từ chuỗi: trước − rút + gửi. Không sửa ô đã có số. */
  const autoBalance = (sheetId: string, blockIndex: number) =>
    patchRows(sheetId, blockIndex, (rows) => {
      let running: number | null = null;
      let changed = false;
      const out = rows.map((tx) => {
        if (tx.balance != null) {
          running = tx.balance;
          return tx;
        }
        if (running == null || tx.is_note) return tx;
        running = running - (tx.amount_out ?? 0) + (tx.amount_in ?? 0);
        changed = true;
        // `inferred`: số này do máy SUY RA, không phải số in trên sổ — Excel phải phân biệt được
        return { ...tx, balance: running, inferred: [...(tx.inferred ?? []), "balance" as const] };
      });
      return changed ? out : rows;           // không suy được ô nào thì không tạo bước Ctrl+Z
    });

  /* Phím tắt toàn cục.
     Ctrl+Z hoàn tác bảng, Ctrl+Shift+Z / Ctrl+Y làm lại, n/p nhảy dòng cần
     soát, Ctrl+Enter ✓ dòng đang đứng rồi nhảy tiếp, Ctrl+Shift+Enter chèn dòng
     trống bên dưới, Ctrl+A chọn tất cả mặt sổ, Escape bỏ chọn.
     n/p bị bỏ qua khi đang gõ trong ô, nếu không sẽ không đánh được chữ "n". */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing =
        el?.tagName === "INPUT" || el?.tagName === "TEXTAREA" || el?.isContentEditable;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redoEdit();
        else undoEdit();
        return;
      }
      // Ctrl+Y = làm lại (thói quen Windows, song song với Ctrl+Shift+Z)
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        redoEdit();
        return;
      }
      // Soát nhanh tự xử lý n / p / Ctrl+Enter / Esc (components/QuickReview.tsx); ở đây chỉ còn hoàn tác / làm lại
      if (quickOpen) return;
      // Ctrl+Enter / Ctrl+Shift+Enter cũng phải bắt TRƯỚC nhánh `typing`: lúc soát con trỏ thường
      // đang nằm trong một ô của bảng. Ô nhập NGOÀI bảng (lọc, đổi tên, tên sổ) thì bỏ qua.
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        const tr = el?.closest("tr[data-row]") as HTMLElement | null;
        if (typing && !tr) return;
        e.preventDefault();
        if (typing) el?.blur();                     // ghi nốt chữ đang gõ dở trước đã
        const ref = tr ? parseRowKey(tr.dataset.row) : selRow;
        if (e.shiftKey) {
          if (ref) addRow(ref);
        } else if (!confirmAndNext(ref) && typing) {
          el?.focus();                              // không còn dòng nào để nhảy tới: giữ con trỏ ở chỗ cũ
        }
        return;
      }
      if (typing) return;

      // Ctrl+A: chọn tất cả MẶT SỔ thay vì bôi đen cả trang
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        setTicked(new Set(sheets.map((sh) => sh.id)));
        return;
      }
      // Bỏ chọn: Escape đơn. KHÔNG dùng Ctrl+Esc — trên Windows đó là phím mở
      // Start menu, trình duyệt không nhận được.
      if (e.key === "Escape") {
        // Đang mở hộp thoại (cài đặt, xuất, xác nhận…) thì Esc chỉ đóng hộp, đừng bỏ chọn mặt sổ
        if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
        setTicked(new Set());
        return;
      }
      if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        jumpBad(1);
      } else if (e.key === "p" || e.key === "P") {
        e.preventDefault();
        jumpBad(-1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const doExport = async (o: ExportOpts) => {
    if (!ws || Object.keys(store).length === 0) return;
    setExporting(true);
    setErr(null);
    try {
      const scopeIds =
        o.scope === "all"
          ? undefined
          : o.scope === "ticked"
            ? tickedIds()
            : active
              ? [active]
              : undefined;

      const { blob, filename } = await exportFile(ws.id, {
        format: o.format,
        structure: o.structure,
        add_total: o.add_total,
        name: o.name || "tsucho",
        sheet_ids: scopeIds,
        accounts: buildAccounts(sheets, store),
      });
      saveBlob(blob, filename);
      setShowExport(false);
    } catch (e) {
      setErr({ text: e instanceof Error ? e.message : String(e) });
    } finally {
      setExporting(false);
    }
  };

  /* Các hàm xử lý đưa xuống bảng kết quả phải có DANH TÍNH CỐ ĐỊNH (task 3.5): hàm mới sau mỗi lần vẽ thì `React.memo`
     của `Row`/`AccountCard` vô dụng và chọn một dòng là cả bảng (hàng trăm dòng) vẽ lại. Bản bọc luôn gọi hàm mới nhất. */
  const sEdit = useStable(editCell);
  const sDeleteRow = useStable(deleteRow);
  const sToggleReviewed = useStable(toggleReviewed);
  const sRestore = useStable(restoreCell);
  const sConfirmAll = useStable(confirmAll);
  const sAddRow = useStable(addRow);
  const sAutoBalance = useStable(autoBalance);
  const sSaveMeta = useStable(saveMeta);
  const sAcceptSug = useStable(acceptSuggestion);
  const sDismissLink = useStable(dismissLink);
  const sUndismissLink = useStable(undismissLink);
  const sToggleCol = useStable((k: keyof OptCols, current: boolean) => setCols((p) => ({ ...p, [k]: !current })));
  /** Điện thoại: chạm vào dòng (hoặc bước sang dòng kề) → tờ sửa mở đúng dòng đó, ảnh và khung chọn đi theo. */
  const sOpenRow = useStable((ref: TxRef) => {
    setSelRow(ref);
    if (ref.sheet !== active) setActive(ref.sheet);
    setRowSheet(ref);
  });
  const sSelectRow = useStable((ref: TxRef) => {
    setSelRow(ref);
    setActive(ref.sheet);
  });

  /* Rê hai chiều ảnh ↔ bảng: trạng thái rê nằm ở `lib/hoverlink` (ngoài React) để rê không làm trang/bảng vẽ lại.
     Bảng → ảnh: hàm ổn định này đổi địa chỉ dòng thành chỉ số phẳng rồi ghi vào kho. */
  const sHoverRow = useStable((ref: TxRef | null) => {
    const i = ref ? flatRowIndex(storeRef.current, ref.sheet, ref) : -1;
    if (ref && i >= 0) setHover({ from: "table", sheet: ref.sheet, index: i });
    else clearHover("table");
  });
  /* Ảnh → bảng: MỘT listener, chỉ đổi thuộc tính data-hot của <tr> (không setState, không cuộn bảng). */
  const activeRef = useRef(active);
  activeRef.current = active;
  const hotRow = useRef<Element | null>(null);
  useEffect(() => {
    const off = subscribe(() => {
      hotRow.current?.removeAttribute("data-hot");
      hotRow.current = null;
      const h = getHover();
      if (!h || h.from !== "image" || h.sheet !== activeRef.current) return;
      const ref = rowAtSheetIndex(storeRef.current, h.sheet, h.index);
      if (!ref) return;
      const el = document.querySelector(`tr[data-row="${ref.sheet}:${ref.block}:${ref.row}"]`);
      if (!el || el.hasAttribute("data-sel")) return;      // dòng đang chọn không đổi nền vì rê
      el.setAttribute("data-hot", "");
      hotRow.current = el;
    });
    return () => {
      off();
      hotRow.current?.removeAttribute("data-hot");
      hotRow.current = null;
    };
  }, []);

  /* Màn hẹp: MỘT việc kế tiếp cho cả hồ sơ, tính từ dữ liệu chứ không từ thẻ đang mở — quét → soát → xuất.
     Có tích thì quét đúng những mặt đã tích (trừ mặt đã đọc rồi), không tích gì thì quét mọi mặt chưa đọc. */
  // Mặt đã có kết quả mà ảnh bị xoay/chỉnh sau đó thì KHÔNG tính là chưa đọc: đọc lại là một lượt AI phải trả tiền, để người dùng
  // tự bấm «Quét lại» ở dải vàng trên ảnh chứ nút chính không mời
  const unread = sheets.filter((x) => (x.status ?? "ready") === "ready" && !x.scanned && !store[x.id]?.blocks?.length).map((x) => x.id);
  const unreadTicked = unread.filter((id) => ticked.has(id));
  const toScan = unreadTicked.length ? unreadTicked : unread;
  const nextStep: NextStep = quickOpen || (imgEditing && pane === "image")
    ? null
    : scanning
      ? { kind: "scanning", done: progress?.done ?? 0, total: progress?.total ?? 0, stopping, canStop: !!jobId, note: hintText, onStop: () => void stopScan() }
      : toScan.length > 0
        ? { kind: "scan", n: toScan.length, note: hintText, onGo: () => void requestScan(toScan) }
        : totalNeed > 0
          ? {
              kind: "review",
              n: totalNeed,
              onGo: () => {
                setPane("result");
                setQuickOpen(true);
              },
            }
          : totalRows > 0
            ? { kind: "export", onGo: () => setShowExport(true) }
            : null;

  /* Tên hồ sơ (cũng là tên file xuất): máy tính nằm ở chân bảng, màn hẹp nằm đầu khung danh sách trang. */
  const nameField = (
    <input
      value={ws?.book_name ?? ""}
      onChange={(e) =>
        setWs((p) => (p ? { ...p, book_name: e.target.value } : p))
      }
      onBlur={(e) => ws && void renameBook(ws.id, e.target.value)}
      /* Ô này có mặt từ lúc trang vừa dựng, TRƯỚC khi hồ sơ nạp xong: gõ lúc đó thì chữ bị bỏ âm thầm (không
         có hồ sơ để ghi vào) — mạng chậm là gặp. Khoá tới khi có hồ sơ. */
      disabled={!ws}
      placeholder={t.bookNamePlaceholder}
      aria-label={t.bookNamePlaceholder}
      className="field min-h-[calc(34px*var(--fs))] w-auto min-w-0 flex-[0_1_220px] text-t13 max-lg:min-h-11 max-lg:flex-1 max-lg:text-t16"
    />
  );

  // Chưa biết ai đang đăng nhập thì chưa vẽ bàn làm việc — nếu vẽ, người dùng
  // thấy giao diện rỗng loé lên một nhịp rồi mới bị đá sang /login.
  // (Đặt SAU mọi hook: React cấm số lượng hook thay đổi giữa các lần render.)
  if (!ready || !user) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-t14 text-ink2">
        {t.authChecking}
      </div>
    );
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onDragOver={(e) => {
        // CHỈ nhận khi đang kéo FILE từ máy. Kéo thẻ mặt sổ trong danh sách
        // cũng bắn dragover lên đây; trước kia nó bật lớp phủ "Thả ra để thêm",
        // rồi onDrop của thẻ gọi stopPropagation nên lớp phủ không bao giờ tắt
        // — màn hình kẹt luôn.
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.types.includes("Files")) {
          setDragging(false);
          return;
        }
        e.preventDefault();
        setDragging(false);
        void upload(Array.from(e.dataTransfer.files));
      }}
      // Lưới an toàn: kéo xong dù thả ở đâu cũng phải tắt lớp phủ
      onDragEnd={() => setDragging(false)}
    >
      <div className="workbench">
        {/* ── Cột trang: nút thêm file, chọn để quét, danh sách mặt sổ ── */}
        <aside
          className={`min-h-0 flex-col overflow-hidden bg-page lg:flex ${
            pane === "list" ? `flex ${firstRun ? "flex-none" : "flex-1"}` : "hidden"
          }`}
        >
          <div
            data-tour="drop"
            className={`flex h-12 flex-none items-center gap-2 border-b border-rule pl-3.5 pr-2.5 max-lg:h-auto max-lg:flex-col max-lg:items-stretch max-lg:p-3 ${firstRun ? "max-lg:hidden" : ""}`}
          >
            {narrow && <div className="flex">{nameField}</div>}
            <DropZone busy={false} onFiles={(f) => void upload(f)} inputRef={fileInput} />
          </div>

          {/* Điện thoại, chưa có mặt sổ: khung ảnh hiện ngay dưới nút thêm file nên phần chọn và danh sách còn trống thì ẩn */}
          <div className={`flex-none border-b border-rule pb-2 pl-3.5 pr-2.5 ${firstRun ? "max-lg:hidden" : ""}`}>
            {/* Cao cố định: các nút chỉ hiện khi có mặt được tick, không được xô danh sách */}
            <div className="flex h-9 items-center gap-1 pl-[9px] max-lg:h-11">
              <Tick
                on={allTicked}
                title={t.selectAll}
                onClick={() =>
                  setTicked(allTicked ? new Set() : new Set(sheets.map((s) => s.id)))
                }
              />
              <span className="tnum ml-1.5 min-w-0 truncate text-t13 font-bold">{t.chosen(ticked.size)}</span>
              <span className="flex-1" />
              {ticked.size > 0 && (
                <button
                  onClick={() => {
                    const ids = tickedIds();
                    if (!ws || ids.length === 0) return;
                    const withResult = ids.filter((id) => store[id]?.blocks?.length).length;
                    setConfirm({
                      title: t.confirmDeleteManyTitle,
                      message: t.confirmDeleteManyMsg(ids.length),
                      warning:
                        withResult > 0 ? t.confirmDeleteManyHasResult(withResult) : undefined,
                      label: t.deleteSheet,
                      danger: true,
                      run: () => {
                        setTicked(new Set());
                        if (active && ids.includes(active)) setActive(null);
                        void (async () => {
                          for (const id of ids) await guard(() => deleteSheet(ws.id, id));
                        })();
                      },
                    });
                  }}
                  title={t.remove}
                  aria-label={t.remove}
                  className="btn btn-ghost btn-sm btn-icon flex-none hover:!text-danger max-lg:min-h-10 max-lg:w-10"
                >
                  <Trash size={16} />
                </button>
              )}
              {ticked.size > 0 && (
                <button
                  onClick={() => void runAutoprep()}
                  title={t.autoPrepBtn}
                  aria-label={t.autoPrepBtn}
                  className="btn btn-ghost btn-sm btn-icon flex-none max-lg:min-h-10 max-lg:w-10"
                >
                  <MagicWand size={16} />
                </button>
              )}
            </div>
            {/* Màn hẹp: nút quét nằm ở thanh «việc kế tiếp» dưới đáy (PhoneDock), không vẽ hai nút cùng việc */}
            {!narrow && (
            <div className="flex gap-1.5">
            <button
              data-tour="scan"
              onClick={() => void requestScan(tickedIds())}
              /* Mặt còn đang tách trang / xoay nền chưa quét được: để nút sáng thì bấm vào im lặng không gì xảy ra */
              disabled={scanning || !sheets.some((s) => ticked.has(s.id) && (s.status ?? "ready") === "ready")}
              className={`btn tnum min-w-0 flex-1 max-lg:min-h-10 ${scanDone ? "btn-quiet font-bold" : "btn-primary"}`}
            >
              {scanning ? (
                <CircleNotch size={16} className="animate-spin motion-reduce:animate-none" />
              ) : (
                <Scan size={16} />
              )}
              {scanning
                ? progress?.total
                  ? `${progress.done}/${progress.total}`
                  : t.scanning
                : t.scanN(ticked.size)}
            </button>
            {scanning && jobId && (
              <button
                data-testid="scan-stop"
                onClick={() => void stopScan()}
                disabled={stopping}
                title={t.scanStopHint}
                className="btn btn-quiet flex-none max-lg:min-h-10"
              >
                {/* Nhãn cố định: «停止しています…» dài gấp ba, ở cỡ chữ lớn nó đè mất số tiến độ. Câu đó nằm ở dòng gợi ý */}
                {t.scanStop}
              </button>
            )}
            </div>
            )}
            {/* Chỉ chiếm chỗ khi có gì để nói */}
            {hintText && !narrow && (
              <p data-testid="scan-hint" aria-live="polite" className="mt-1.5 text-t12 leading-snug text-ink2 [overflow-wrap:anywhere]">
                {hintText}
              </p>
            )}
          </div>

          {/* Chừa sẵn chỗ thanh cuộn: có cuộn hay không thì hàng mặt sổ vẫn đứng nguyên */}
          <div
            data-tour="rail"
            className={`thin-scroll min-h-0 flex-1 overflow-y-auto pt-2 [scrollbar-gutter:stable] ${firstRun ? "max-lg:hidden" : ""}`}
          >
            <ImportProgress
              uploads={uploads}
              done={batchTotal - busySheets.length}
              total={batchTotal}
              stage={busySheets[0]?.status}
            />
            <SheetRail
              wsId={ws?.id ?? ""}
              sheets={sheets}
              selected={ticked}
              active={active}
              states={states}
              perSheet={perSheet}
              brokenLinks={new Set(alarms.map((l) => l.to))}
              dupWith={dupWith}
              onOpenDup={(id) => setDupOpen(dupBadge[id] ?? null)}
              onToggle={toggle}
              onToggleRange={toggleRange}
              onActivate={(id) => {
                setActive(id);
                // Màn hẹp: mặt đã có bảng thì mở bảng, chưa quét thì mở ảnh để xem / chỉnh trước khi quét.
                // Máy rộng thì cả ba khung cùng hiện nên dòng này không đổi gì.
                setPane(store[id]?.blocks?.length ? "result" : "image");
              }}
              onRename={(id, name) =>
                ws && void guard(() => renameSheet(ws.id, id, name))
              }
              onReorder={(ids) => {
                setDragging(false);
                if (ws) void guard(() => reorderSheets(ws.id, ids));
              }}
              onDropFiles={(files, beforeId) => {
                // Thẻ mặt sổ gọi stopPropagation nên sự kiện KHÔNG lên tới
                // window — phải tự tắt lớp phủ ở đây, nếu không nó kẹt lại.
                setDragging(false);
                void upload(files, beforeId);
              }}
            />
          </div>

          <div className={`flex-none border-t border-rule py-2 pl-3.5 pr-2.5 text-t12 leading-snug text-ink2 ${firstRun ? "max-lg:hidden" : ""}`}>
            {/* Màn hình cảm ứng: tổng số đã có ở thanh trạng thái, còn phím Shift thì không có */}
            <p className="text-ink3 max-lg:hidden">{t.shiftHint}</p>
            {/* Công tắc tự xoay & cắt gọn — bật sẵn */}
            <div className="mt-2 flex items-start gap-2 max-lg:mt-0" title={t.autoPrepToggleHint}>
              <Tick
                on={autoPrep}
                size={15}
                title={t.autoPrepToggleHint}
                onClick={() => {
                  const v = !autoPrep;
                  setAutoPrep(v);
                  try {
                    localStorage.setItem("tsucho.autoprep", v ? "1" : "0");
                  } catch {
                    /* không nhớ được cũng không sao */
                  }
                }}
              />
              <span>{t.autoPrepToggle}</span>
            </div>
          </div>
        </aside>

        {/* ── Khung giữa: chỉnh ảnh ──────────────────────────── */}
        <section
          data-tour="viewer"
          className={`on-ink min-h-0 min-w-0 bg-bench text-shellink lg:block ${
            pane === "image" || (firstRun && pane === "list") ? "block flex-1" : "hidden"
          }`}
        >
          {!ws ? null : firstRun ? (
            /* Sổ mẫu: hai ảnh chụp sổ thật, CHƯA quét — tick sẵn để người xem chỉ cần bấm Quét và thấy app đọc
               sổ thế nào. Quét ảnh mẫu không gọi model nên không tốn lượt và không cần đưa sổ của mình lên. */
            <BenchDrop
              busy={busy}
              onPick={(camera) => openPicker(fileInput.current, camera)}
              onSample={() => {
                if (!ws) return;
                void (async () => {
                  setBusy(true);
                  try {
                    const w = await addSampleBooks(ws.id);
                    setWs(w);
                    syncStore(w.results ?? {}, w.added);
                    if (w.added[0]) setActive(w.added[0]);
                    setTicked(new Set(w.added));
                  } catch (e) {
                    setErr({ text: e instanceof Error ? e.message : String(e) });
                  } finally {
                    setBusy(false);
                  }
                })();
              }}
            />
          ) : activeSheet && activeSheet.status && activeSheet.status !== "ready" ? (
            <SheetBusy
              sheet={activeSheet}
              onDelete={() => {
                if (!ws || !active) return;
                const id = active;
                setActive(null);
                setTicked((p) => {
                  const n = new Set(p);
                  n.delete(id);
                  return n;
                });
                void guard(() => deleteSheet(ws.id, id));
              }}
            />
          ) : (
          <SheetViewer
            wsId={ws?.id ?? ""}
            sheet={activeSheet}
            preload={(() => {
              // Hai mặt liền kề mặt đang xem — để SheetViewer tải sẵn
              const i = sheets.findIndex((s) => s.id === active);
              return i < 0 ? [] : [sheets[i - 1], sheets[i + 1]].filter(Boolean);
            })()}
            place={activeSheet ? { n: sheets.indexOf(activeSheet) + 1, total: sheets.length } : undefined}
            onStep={(d) => {
              const to = sheets[sheets.findIndex((x) => x.id === active) + d];
              if (to) setActive(to.id);
            }}
            busy={busy}
            scanning={scanning}
            scanBeam={!!active && states[active] === "scanning"}
            onRotate={(deg) =>
              ws && active && void guard(() => rotateSheets(ws.id, editTarget(), deg))
            }
            onAdjust={async (a) => {
              if (!ws || !active || !(await guard(() => adjustSheets(ws.id, editTarget(), a)))) return false;
              setToast({ id: Date.now(), text: t.adjustDone, actions: [] });    // bảng chỉnh tự đóng nên phải nói là đã xong
              return true;
            }}
            onCrop={(box) =>
              ws && active && void guard(() => cropSheet(ws.id, editTarget(), box))
            }
            onWarp={(corners, mids) =>
              ws && active && void guard(() => warpSheet(ws.id, active, corners, mids))
            }
            onReset={() => {
              if (!ws || !active) return;
              setConfirm({
                title: t.confirmResetTitle,
                message: t.confirmResetMsg,
                label: t.resetImage,
                run: () => void guard(() => resetSheets(ws.id, editTarget())),
              });
            }}
            onUndo={() =>
              ws && active && void guard(() => undoSheet(ws.id, editTarget()))
            }
            onScanThis={() => active && void requestScan([active])}
            onDelete={() => {
              if (!ws || !active) return;
              const hasResult = !!store[active]?.blocks?.length;
              setConfirm({
                title: t.confirmDeleteSheetTitle,
                message: t.confirmDeleteSheetMsg(activeSheet?.name ?? ""),
                warning: hasResult ? t.confirmDeleteSheetHasResult : undefined,
                label: t.deleteSheet,
                danger: true,
                run: () => {
                  setActive(null);
                  setTicked((p) => {
                    const n = new Set(p);
                    n.delete(active);
                    return n;
                  });
                  void guard(() => deleteSheet(ws.id, active));
                },
              });
            }}
            highlight={highlight}
            highlightKind={highlight?.method ?? "estimated"}
            highlightSkew={highlight?.skew_deg ?? bands?.skew_deg ?? 0}
            highlightSpan={bands ? { x0: highlight?.x0 ?? bands.x0, x1: highlight?.x1 ?? bands.x1 } : null}
            stale={!!active && !!store[active]?.blocks?.length && !activeSheet?.scanned}
            rowBands={!!active && !!store[active]?.blocks?.length && !activeSheet?.scanned ? null : bands}
            bandsState={bands ? "ready" : mappedRows?.key === rowMapKey ? "unavailable" : "loading"}
            pickedIndex={quickOpen ? null : pickedIndex}
            hasRows={!quickOpen && !!active && !!store[active]?.blocks?.some((b) => b.rows.length > 0)}
            onPickRow={quickOpen ? undefined : (i) => {
              if (!active) return;
              const ref = rowAtSheetIndex(store, active, i);
              if (!ref) return;
              setSelRow(ref);
              setPendingReveal({ ...ref });
            }}
            onOpenTable={() => setPane("result")}
            onEditing={setImgEditing}
          />
          )}
        </section>

        <Splitter />

        {/* ── Cột phải: kết quả ──────────────────────────────── */}
        <section
          data-tour="review"
          className={`min-h-0 min-w-0 flex-col bg-card lg:flex ${
            pane === "result" ? "flex flex-1" : "hidden"
          }`}
        >
          {Object.keys(store).length > 0 && (
            <LedgerToolbar
              undoCount={hist.past.length}
              redoCount={hist.future.length}
              onUndo={undoEdit}
              onRedo={redoEdit}
              onNextBad={() => jumpBad(1)}
              badCount={badCount}
              totalNeed={totalNeed}
              quickOpen={quickOpen}
              onQuick={() => {
                setPane("result");
                setQuickOpen(true);
              }}
              alarmCount={alarms.length}
              onFirstBreak={goFirstBreak}
              saveState={saveState}
              rowLink={
                highlight
                  ? highlight.method === "content"
                    ? "exact"
                    : highlight.method === "inferred"
                      ? "inferred"
                      : "estimated"
                  : selRow?.sheet === active && anchorRows !== "[]"
                    ? mappedRows?.key === rowMapKey
                      ? "unavailable"
                      : "loading"
                    : null
              }
              onExport={() => setShowExport(true)}
              exportDisabled={Object.keys(store).length === 0}
              tagCount={active ? badCount : totalNeed}
            />
          )}
          <div className="min-h-0 flex-1">
            {quickOpen && ws ? (
              <QuickReview
                wsId={ws.id}
                sheets={sheets}
                store={store}
                bands={bands}
                bandsSheet={active}
                bandsState={bands ? "ready" : mappedRows?.key === rowMapKey ? "unavailable" : "loading"}
                onActivate={setActive}
                onEdit={editCell}
                onFix={(ref, fix) => patchRows(ref.sheet, ref.block, (rows) => applyFix(rows, ref.row, fix))}
                onAcceptSug={acceptSuggestion}
                onConfirm={(ref) =>
                  patchRows(ref.sheet, ref.block, (rows) => setReviewed(rows, ref.row, true, Math.floor(Date.now() / 1000)))
                }
                onExport={() => {
                  setQuickOpen(false);
                  setShowExport(true);
                }}
                onClose={closeQuick}
              />
            ) : (
            <ReviewPane
              store={store}
              sheets={sheets}
              activeSheet={active}
              mode={mode}
              cols={cols}
              onToggleCol={sToggleCol}
              onModeChange={setMode}
              onEdit={sEdit}
              onDeleteRow={sDeleteRow}
              onToggleReviewed={sToggleReviewed}
              onRestore={sRestore}
              onConfirmAll={sConfirmAll}
              onAddRow={sAddRow}
              onAutoBalance={sAutoBalance}
              onSaveMeta={sSaveMeta}
              suggest={corr.suggest}
              onAcceptSug={sAcceptSug}
              links={linkByTo}
              onDismissLink={sDismissLink}
              onUndismissLink={sUndismissLink}
              selected={selRow}
              onSelectRow={sSelectRow}
              onHoverRow={sHoverRow}
              onOpenRow={sOpenRow}
              onStepSheet={setActive}
              /* Màn hẹp: tên hồ sơ sửa ở khung danh sách trang, để bảng được thêm một hàng */
              footer={narrow ? null : nameField}
              fixBar={
                fixBar && !quickOpen ? (
                  <FixBar
                    explain={fixBar.explain}
                    fixes={fixBar.fixes}
                    onApply={(fix) => applyFixAt(fixBar.ref, fix)}
                  />
                ) : null
              }
              scanText={
                scanning
                  ? progress?.total
                    ? t.scanningProgress(progress.done, progress.total)
                    : t.scanning
                  : undefined
              }
            />
            )}
          </div>
          <CaveatLine />
        </section>
      </div>

      {/* Nằm NGOÀI lưới và DƯỚI lưới: khi hiện ra chỉ mép dưới co lại, bảng neo từ trên nên dòng đang bấm không xê dịch */}
      {err && (
        // role=alert: trình đọc màn hình phải ĐỌC LÊN thanh lỗi này, nếu không
        // người khiếm thị bấm quét xong chỉ thấy im lặng, tưởng không có gì xảy ra.
        <p
          role="alert"
          aria-live="assertive"
          className="flex flex-none items-start gap-2 border-t border-shu bg-shupale px-3 py-1.5 text-t13 text-shu"
        >
          {/* Dịch tại chỗ VẼ, không dịch lúc lưu → đổi ngôn ngữ là đổi ngay */}
          <span className="min-w-0 flex-1">{errText(err)}</span>
          {err.retry && !scanning && (
            <button
              data-testid="scan-retry"
              onClick={() => {
                const ids = err.retry ?? [];
                setErr(null);
                void requestScan(ids);
              }}
              className="btn btn-quiet btn-sm -my-0.5 flex-none max-lg:min-h-10"
            >
              {t.scanRetryFailed(err.retry.length)}
            </button>
          )}
          <button
            onClick={() => setErr(null)}
            className="btn btn-ghost btn-sm btn-icon -my-0.5 flex-none !text-shu max-lg:min-h-10 max-lg:w-10"
            aria-label={t.cancel}
          >
            <X size={15} />
          </button>
        </p>
      )}

      {/* Giới hạn công cụ — không bao giờ giấu (WEB_PLAN §7.4-5) */}
      <StatusBar pages={sheets.length} rows={totalRows} />

      {narrow && (
        <PhoneDock
          pane={pane}
          onPane={setPane}
          sheets={sheets.length}
          need={totalNeed}
          tabs={!firstRun || pane !== "list"}
          step={nextStep}
        />
      )}

      {rowSheet && ws && !quickOpen && (
        <RowSheet
          wsId={ws.id}
          sheets={sheets}
          store={store}
          bands={bands}
          bandsSheet={active}
          bandsState={bands ? "ready" : mappedRows?.key === rowMapKey ? "unavailable" : "loading"}
          at={rowSheet}
          onMove={sOpenRow}
          onEdit={editCell}
          onFix={applyFixAt}
          onAcceptSug={acceptSuggestion}
          onConfirm={toggleReviewed}
          onDelete={(ref) => {
            setRowSheet(null);
            deleteRow(ref);
          }}
          onAdd={(ref) => {
            addRow(ref);
            setRowSheet({ ...ref, row: ref.row + 1 });
          }}
          onShowImage={() => {
            setRowSheet(null);
            setPane("image");
          }}
          onClose={() => setRowSheet(null)}
        />
      )}

      {dupOpen && ws && sheets.some((x) => x.id === dupOpen.a) && sheets.some((x) => x.id === dupOpen.b) && (
        <DupCompare
          wsId={ws.id}
          pair={dupOpen}
          left={sheets.find((x) => x.id === dupOpen.a)!}
          right={sheets.find((x) => x.id === dupOpen.b)!}
          suspended={!!confirm}
          onNotDup={() => notDuplicate(dupOpen)}
          onDeleteRight={() => deleteDupRight(dupOpen)}
          onLater={() => setDupOpen(null)}
        />
      )}

      <ConfirmDialog
        open={!!confirm}
        title={confirm?.title ?? ""}
        message={confirm?.message ?? ""}
        warning={confirm?.warning}
        confirmLabel={confirm?.label ?? ""}
        danger={confirm?.danger}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          confirm?.run();
          setConfirm(null);
        }}
      />

      {/* Hướng dẫn dựng ở đây chứ không ở layout: trên màn hình hẹp nó phải
          chuyển khung (mặt sổ / chỉnh ảnh / kết quả) mới chỉ được vào đúng chỗ,
          mà `pane` là state của trang này. */}
      <Tour onPane={setPane} />

      <Toast toast={toast} onClose={() => setToast(null)} />

      <ExportDialog
        open={showExport}
        bookName={ws?.book_name ?? ""}
        tickedCount={ticked.size}
        totalCount={Object.keys(store).length || sheets.length}
        hasCurrent={!!active}
        summary={exportSummaries}
        onJump={jumpFromExport}
        busy={exporting}
        onCancel={() => setShowExport(false)}
        onExport={doExport}
      />

      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-accentpale/90">
          <p className="flex items-center gap-3 text-t22 font-bold text-accent">
            <UploadSimple size={28} />
            {t.dropActive}
          </p>
        </div>
      )}
    </div>
  );
}
