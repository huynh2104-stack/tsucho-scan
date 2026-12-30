"use client";

/**
 * Khung giữa: XƯỞNG CHỈNH ẢNH — làm ảnh đúng chiều và dễ đọc trước khi quét.
 *
 * Nguyên tắc đã chốt: **mọi thao tác chỉnh ảnh chỉ tác động MẶT SỔ ĐANG HIỆN
 * Ở ĐÂY**, dù bên trái đang tick bao nhiêu mặt. Tick là để chọn quét; chỉnh ảnh
 * là việc của trang đang mở. Không trộn hai ý nghĩa vào một lần bấm.
 *
 * Hai tầng thao tác:
 *   • Thanh trượt = xem trước bằng CSS, tức thì, không tốn gì.
 *   • 「Áp dụng」 mới ghi thật vào ảnh — vì ảnh đổi = mất cache = tốn tiền quét lại.
 *
 * Khung này nằm trên mực đậm (`.on-ink` ở page.tsx): tấm ảnh là chi tiết duy nhất, nên công cụ chỉ một hàng,
 * thanh trượt gom sau nút 補正.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import RowLoupe from "@/components/RowLoupe";
import { sheetImage, type RowBands, type Sheet } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useNarrow } from "@/lib/media";
import { clearHover, getHover, setHover as publishHover, subscribe } from "@/lib/hoverlink";
import { bandAt } from "@/lib/rowhit";
import { pinch, zoomAbout, type View } from "@/lib/viewgesture";
import {
  ArrowClockwise,
  ArrowCounterClockwise,
  ArrowUUpLeft,
  ArrowsClockwise,
  CaretLeft,
  CaretRight,
  Check,
  CircleNotch,
  CornersOut,
  Eye,
  EyeSlash,
  Crop,
  DotsThree,
  ImageIcon,
  Lightbulb,
  MagnifyingGlassMinus,
  MagnifyingGlassPlus,
  Perspective,
  Rows,
  Scan,
  SlidersHorizontal,
  Trash,
  Warning,
  X,
} from "@/components/ui/icons";

type Box = { left: number; top: number; right: number; bottom: number };

/** Một góc của vùng nắn, theo tỉ lệ 0..1 của ảnh. */
type Pt = [number, number];

/** Trái-trên → phải-trên → phải-dưới → trái-dưới. Thứ tự này khớp với backend. */
const FULL_QUAD: Pt[] = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
];

/** Điểm giữa 4 cạnh: trên → phải → dưới → trái.
 *
 * Sổ mở ra thường KHÔNG bẹt phẳng, còn cong sấp, nên mép trang là đường cong
 * chứ không phải đoạn thẳng — 4 góc thôi thì không tả được. Kéo điểm giữa cạnh
 * là uốn cong cạnh đó.
 */
function midsOf(q: Pt[]): Pt[] {
  const giua = (a: Pt, b: Pt): Pt => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  return [giua(q[0], q[1]), giua(q[1], q[2]), giua(q[2], q[3]), giua(q[3], q[0])];
}

/** Hai thanh trượt → 4 góc.
 *
 * `doc` (dọc): chụp chếch từ trên xuống thì mép TRÊN của trang bị thu hẹp lại.
 * Kéo dương = coi như mép trên đang hẹp, nắn cho nó rộng ra bằng mép dưới.
 * `ngang` làm y hệt nhưng cho hai mép trái/phải.
 *
 * Tối đa 25% bề rộng: quá tay nữa thì ảnh giãn tới mức chữ nhoè không đọc nổi.
 */
function quadFromSliders(doc: number, ngang: number): Pt[] {
  const kv = (doc / 100) * 0.25;
  const kh = (ngang / 100) * 0.25;
  const [t, b] = kv >= 0 ? [kv, 0] : [0, -kv];      // thu mép trên / mép dưới
  const [l, r] = kh >= 0 ? [kh, 0] : [0, -kh];      // thu mép trái / mép phải
  return [
    [t, l],
    [1 - t, r],
    [1 - b, 1 - r],
    [b, 1 - l],
  ];
}

/* Phần ảnh chiếm trong khung. Khung ảnh giờ hẹp hơn sổ nên ảnh lấy gần hết bề ngang, chừa mép cho tay nắm khi cắt. */
const BASE_WIDTH = 0.94;

/** Cỡ chung của nút trên thanh công cụ: 28px trên máy tính, 40px trên điện thoại. */
const TOOL = "btn btn-sm flex-none min-w-[calc(28px*var(--fs))] px-1.5 max-lg:min-h-10 max-lg:min-w-10";
const TOOL_TONE = { ghost: "btn-ghost", quiet: "btn-quiet", ink: "btn-ink" };

function Tool({
  onClick,
  disabled,
  title,
  children,
  icon,
  tone = "ghost",
  textAt = "hidden @[42em]:inline",
  className = "",
  expanded,
  pressed,
}: {
  onClick: () => void;
  disabled?: boolean;
  title: string;
  /** Chữ trên nút — TỰ ẨN khi thanh công cụ hẹp, chỉ còn `icon`. */
  children?: React.ReactNode;
  icon?: React.ReactNode;
  tone?: keyof typeof TOOL_TONE;
  /** Từ bề rộng nào của thanh thì hiện chữ. Tính bằng em để cỡ chữ lớn tự co về biểu tượng sớm hơn. */
  textAt?: string;
  className?: string;
  expanded?: boolean;
  /** Nút bật/tắt: trạng thái hiện tại. */
  pressed?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      aria-expanded={expanded}
      aria-pressed={pressed}
      className={`${TOOL} ${TOOL_TONE[tone]} ${className}`}
    >
      {icon}
      {/* Thanh công cụ hẹp thì bỏ chữ, giữ biểu tượng — vẫn có `title` và
          `aria-label` nên không mất nghĩa.
          ⚠ CHỈ giấu chữ khi nút CÓ biểu tượng. Nút không có biểu tượng mà
          giấu chữ thì thành ô trống, người dùng không đoán nổi nó là gì —
          đã ship nhầm đúng lỗi này với nút「↕ 180°」và「Quét trang này」. */}
      {children != null && <span className={icon ? textAt : ""}>{children}</span>}
    </button>
  );
}

/** Một dòng trong menu ⋯ — chữ đầy đủ, không bao giờ bị rút gọn. */
function MenuItem({
  onClick,
  disabled,
  danger,
  icon,
  className = "",
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
  icon: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`flex min-h-[calc(32px*var(--fs))] w-full items-center gap-2 whitespace-nowrap px-3 text-left text-t13 transition-colors hover:bg-shell3 disabled:opacity-40 disabled:hover:bg-transparent max-lg:min-h-11 max-lg:px-4 max-lg:text-t14 ${
        danger ? "text-shuonink" : "text-shellink"
      } ${className}`}
    >
      {icon}
      {children}
    </button>
  );
}

/** Nút công cụ của màn hẹp: biểu tượng + CHỮ. Chỉ có biểu tượng thì không ai đoán ra «nắn thẳng» với «cắt» khác nhau chỗ nào. */
function PhoneTool({
  label,
  title,
  icon,
  onClick,
  disabled,
  expanded,
}: {
  label: string;
  title: string;
  icon: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  expanded?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={title}
      aria-expanded={expanded}
      className="flex min-h-14 min-w-0 cursor-pointer flex-col items-center justify-center gap-1 px-px text-shellink transition-colors duration-100 active:bg-shell3 disabled:cursor-default disabled:opacity-40 aria-expanded:bg-shell3"
    >
      {icon}
      <span className="max-w-full truncate text-t12 leading-tight max-[389px]:text-[calc(11px*var(--fs))] max-[389px]:tracking-tight">{label}</span>
    </button>
  );
}

/** Hàng «Thôi / Áp dụng» của các chế độ chỉnh ảnh trên màn hẹp. */
function DoneRow({
  cancel,
  apply,
  onCancel,
  onApply,
  applyDisabled,
}: {
  cancel: string;
  apply: string;
  onCancel: () => void;
  onApply: () => void;
  applyDisabled: boolean;
}) {
  return (
    <div className="mt-2.5 flex gap-2">
      <button type="button" onClick={onCancel} className="btn btn-quiet min-h-11 flex-none px-5">
        {cancel}
      </button>
      <button type="button" onClick={onApply} disabled={applyDisabled} className="btn btn-ink min-h-11 flex-1">
        <Check size={17} weight="bold" aria-hidden />
        {apply}
      </button>
    </div>
  );
}

/** Một hàng thanh trượt. Ba ô `contents` để các hàng dùng chung lưới của khung chứa: nhãn và số thẳng cột. */
function Slider({
  label,
  value,
  min,
  max,
  step,
  unit,
  onChange,
  onReset,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  onChange: (v: number) => void;
  onReset: () => void;
}) {
  return (
    <div className="contents" title={label}>
      <span className="truncate text-t12 text-shellink2">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        onChange={(e) => onChange(Number(e.target.value))}
        className="range-ink"
      />
      <button
        type="button"
        onClick={onReset}
        className="tnum min-h-7 min-w-[3.6em] rounded-sm px-1 text-right text-t12 text-shellink2 transition-colors hover:bg-shell3 hover:text-shellink"
        title={label}
      >
        {value > 0 && unit === "°" ? "+" : ""}
        {value}
        {unit}
      </button>
    </div>
  );
}

export default function SheetViewer({
  wsId,
  sheet,
  busy,
  scanning,
  scanBeam,
  onRotate,
  onAdjust,
  onCrop,
  onWarp,
  onReset,
  onUndo,
  onScanThis,
  onDelete,
  highlight,
  highlightKind,
  highlightSkew,
  highlightSpan,
  stale,
  rowBands,
  bandsState,
  pickedIndex,
  onPickRow,
  hasRows,
  onOpenTable,
  preload,
  place,
  onStep,
  onEditing,
}: {
  wsId: string;
  sheet: Sheet | null;
  busy: boolean;
  scanning: boolean;
  /** Mặt đang xem chính là mặt máy đang đọc: tia quét lướt trên ảnh. */
  scanBeam: boolean;
  onRotate: (deg: number) => void;
  onAdjust: (a: {
    fine_deg: number;
    brightness: number;
    contrast: number;
  }) => Promise<boolean>;
  onCrop: (box: Box) => void;
  onWarp: (corners: [number, number][], mids: [number, number][]) => void;
  onReset: () => void;
  onUndo: () => void;
  onScanThis: () => void;
  onDelete: () => void;
  /** Dải ảnh của dòng đang chọn ở bảng kết quả — để khoanh đúng chỗ. */
  highlight: { y0: number; y1: number } | null;
  /** Cách tìm ra dải đó: khớp nội dung / suy từ các dòng đã khớp (khung liền) hay chỉ ước lượng (khung nét đứt). */
  highlightKind: "content" | "inferred" | "estimated";
  /** Bề ngang TỜ GIẤY trong ảnh (0..1) — vệt chỉ kéo trong khoảng này. */
  highlightSpan: { x0: number; x1: number } | null;
  /** Trang chụp nghiêng bao nhiêu độ — vệt nghiêng theo cho khớp dòng chữ. */
  highlightSkew: number;
  /** Có kết quả cũ nhưng ảnh đã bị chỉnh sau đó → kết quả không còn khớp. */
  stale: boolean;
  /** Mọi dải (dòng) của mặt đang xem — để biết bấm / rê chuột trúng dòng nào. Null khi chưa có, hoặc ảnh đã đổi sau khi quét (toạ độ không còn đúng). */
  rowBands: RowBands | null;
  /** Tình trạng tải dải, cho kính lúp biết nên chờ hay báo không có. */
  bandsState: "loading" | "unavailable" | "ready";
  /** Thứ tự phẳng của dòng đang chọn ở bảng (thuộc mặt này) — để khung rê không trùng khung chọn, và kính lúp biết dòng nào. */
  pickedIndex: number | null;
  /** Bấm vào một dòng trên ảnh → báo thứ tự phẳng của dòng đó để trang chọn nó ở bảng. */
  onPickRow?: (index: number) => void;
  /** Mặt đang xem có kết quả (ít nhất một dòng): kính lúp chỉ hiện khi có, để chỗ của nó không nhảy theo việc chọn dòng / tải dải. */
  hasRows: boolean;
  /** Điện thoại: ảnh và bảng là hai thẻ riêng — kính lúp có nút chuyển sang bảng. */
  onOpenTable?: () => void;
  /** Hai mặt liền kề (trước/sau) — tải sẵn ảnh đầy đủ để đổi mặt không phải chờ. */
  preload?: Sheet[];
  /** Màn hẹp không thấy cột trang: ghi «mặt thứ mấy» và cho lật tới lui ngay ở khung ảnh. */
  place?: { n: number; total: number };
  onStep?: (dir: 1 | -1) => void;
  /** Đang ở chế độ cắt / nắn / tinh chỉnh hay không. */
  onEditing?: (on: boolean) => void;
}) {
  const { t } = useT();
  const narrow = useNarrow();

  const [zoom, setZoom] = useState(1);
  const [fine, setFine] = useState(0);
  const [bright, setBright] = useState(100);
  const [contrast, setContrast] = useState(100);
  const [cropping, setCropping] = useState(false);
  const [menu, setMenu] = useState(false);      // menu ⋯ (việc ít dùng)
  const [adjust, setAdjust] = useState(false);   // bảng 補正
  const [box, setBox] = useState<Box | null>(null);

  /* ── Nắn phối cảnh ────────────────────────────────────────────────
     `quad` là NGUỒN SỰ THẬT DUY NHẤT: 4 góc của vùng sẽ được kéo thành hình
     chữ nhật. Hai thanh trượt chỉ là cách nhanh để đặt lại 4 góc đó — kéo tay
     một góc rồi động vào thanh trượt thì 4 góc bị tính lại từ đầu (có ghi rõ
     trong dòng nhắc), vì giữ hai nguồn sự thật song song thì không ai đoán
     nổi kết quả. */
  const [warping, setWarping] = useState(false);
  const [quad, setQuad] = useState<Pt[]>(FULL_QUAD);
  const [mids, setMids] = useState<Pt[]>(midsOf(FULL_QUAD));
  const [vert, setVert] = useState(0);
  const [horz, setHorz] = useState(0);
  /* Đang kéo tay nắm nào: 0-3 là góc, 4-7 là điểm giữa cạnh.
     Dùng ref chứ KHÔNG dùng state: state phải chờ React vẽ lại mới có giá trị
     mới, mà `pointermove` đầu tiên có thể tới ngay trong cùng một nhịp —
     lúc đó state vẫn là null nên cú kéo đầu bị nuốt. */
  const grab = useRef<number | null>(null);
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const imgBox = useRef<HTMLDivElement>(null);
  const scrollBox = useRef<HTMLDivElement>(null);
  const zoomNow = useRef(1);
  zoomNow.current = zoom;
  /* Khung đỏ của dòng đang chọn: có người thấy rối mắt, nên cho tắt; nhớ trên máy này */
  const [showMark, setShowMark] = useState(true);
  useEffect(() => {
    try {
      if (localStorage.getItem("tsucho.rowmark") === "0") setShowMark(false);
    } catch {
      /* không đọc được thì cứ hiện */
    }
  }, []);
  const toggleMark = () =>
    setShowMark((v) => {
      try {
        localStorage.setItem("tsucho.rowmark", v ? "0" : "1");
      } catch {
        /* không nhớ được cũng không sao */
      }
      return !v;
    });

  /* Kính lúp dòng đang chọn: bật sẵn, tắt được, nhớ trên máy này (cùng mẫu với khung đỏ ở trên) */
  const [showLoupe, setShowLoupe] = useState(true);
  useEffect(() => {
    try {
      if (localStorage.getItem("tsucho.loupe") === "0") setShowLoupe(false);
    } catch {
      /* không đọc được thì cứ hiện */
    }
  }, []);
  const toggleLoupe = () =>
    setShowLoupe((v) => {
      try {
        localStorage.setItem("tsucho.loupe", v ? "0" : "1");
      } catch {
        /* không nhớ được cũng không sao */
      }
      return !v;
    });

  /* Rê chuột trên ảnh: dải dưới con trỏ (khung mờ báo trước bấm sẽ chọn dòng nào). Gom bằng rAF để không tính lại mỗi
     pixel; `downAt` phân biệt BẤM với KÉO (kéo là di ảnh) bằng quãng con trỏ dời giữa nhấn và nhả. */
  const [hover, setHover] = useState<number | null>(null);
  const hoverRaf = useRef(0);

  /* Rê hai chiều ảnh ↔ bảng qua kho `lib/hoverlink` (ngoài React, để rê không làm trang/bảng vẽ lại).
     Ảnh → bảng: đẩy dải đang rê lên kho; mọi chỗ xoá `hover` cục bộ (rời khung, đổi mặt, vào cắt/nắn, bắt đầu kéo) tự
     xoá luôn bên kia vì chúng đều đi qua effect này. */
  const sheetId = sheet?.id ?? null;
  /* Mặt sổ lúc `hover` được tạo: đổi mặt giữa lúc chuột nằm trên ảnh thì hover cũ không được đẩy lên kèm `sheet` của mặt mới. */
  const hoverSheet = useRef<string | null>(null);
  useEffect(() => {
    if (hover != null && sheetId && hoverSheet.current === sheetId) publishHover({ from: "image", sheet: sheetId, index: hover });
    else clearHover("image");
  }, [hover, sheetId]);
  useEffect(() => () => clearHover("image"), []);
  /* Bảng → ảnh: dòng đang rê ở bảng, nếu thuộc mặt này. */
  /* Snapshot là SỐ (không phải đối tượng): chỉ vẽ lại khi dải rê ở bảng của mặt NÀY đổi; rê ảnh hay rê bảng ở mặt khác
     không đánh thức. */
  const tableSnap = useCallback(() => {
    const h = getHover();
    return h?.from === "table" && h.sheet === sheetId ? h.index : -1;
  }, [sheetId]);
  const tableIdx = useSyncExternalStore(subscribe, tableSnap, () => -1);
  const tableHover = tableIdx >= 0 ? tableIdx : null;
  const frameIdx = hover ?? tableHover;

  /* «Xem trước» ở kính lúp: dải đang rê, nhưng chỉ khi con trỏ đã DỪNG ở đó ≥ 90ms (lia ngang qua không làm nháy).
     Bị xoá khi: bấm phím bất kỳ (đang đi bằng phím thì kính lúp theo dòng ĐANG CHỌN), dòng chọn đổi, rời vùng, đổi mặt;
     sau khi bị xoá, chỉ bật lại khi chuột sang một dải KHÁC (`peekBlocked`). */
  const [peek, setPeek] = useState<number | null>(null);
  const peekBlocked = useRef<number | null>(null);
  const wantRef = useRef<number | null>(null);
  wantRef.current = frameIdx;
  /* setPeek(null) khi đã null vẫn có thể gây thêm một lần vẽ: chỉ gọi khi thật sự có gì để xoá. */
  const peekRef = useRef<number | null>(null);
  peekRef.current = peek;
  const clearPeek = useCallback(() => {
    if (peekRef.current != null) setPeek(null);
  }, []);
  useEffect(() => {
    // Sang một dải KHÁC dải đang bị chặn (hoặc rời vùng) thì bỏ chặn
    if (peekBlocked.current != null && frameIdx !== peekBlocked.current) peekBlocked.current = null;
    // Sang một dải khác xem trước được: GIỮ dải cũ thêm 90ms rồi đổi thẳng sang dải mới. Xoá ngay rồi mới bật thì di chuột
    // chậm dọc trang làm kính lúp nháy về dòng đang chọn giữa mỗi hai dòng. Chỉ xoá khi dải dưới con trỏ không xem trước được.
    if (frameIdx == null || frameIdx === pickedIndex || peekBlocked.current === frameIdx) {
      clearPeek();
      return;
    }
    const id = window.setTimeout(() => {
      if (peekBlocked.current !== frameIdx) setPeek(frameIdx);
    }, 90);
    return () => window.clearTimeout(id);
  }, [frameIdx, pickedIndex, clearPeek]);
  useEffect(() => {
    clearPeek();
    peekBlocked.current = wantRef.current;
  }, [pickedIndex, sheetId, clearPeek]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Chỉ phím bổ trợ (giữ Ctrl để lăn phóng ảnh…) không phải là "đang đi bằng phím"
      if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta") return;
      peekBlocked.current = wantRef.current;
      clearPeek();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [clearPeek]);
  const downAt = useRef<{ x: number; y: number; type: string } | null>(null);
  useEffect(() => () => cancelAnimationFrame(hoverRaf.current), []);

  /* Di ảnh bằng transform translate, KHÔNG bằng scrollLeft/scrollTop: ảnh nhỏ
     hơn khung thì không có gì để cuộn, kéo sẽ chẳng nhúc nhích — đúng lỗi
     người dùng gặp. translate thì di được mọi lúc, kể cả ra ngoài khung. */
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const offsetNow = useRef({ x: 0, y: 0 });
  offsetNow.current = offset;
  const pan = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const [panning, setPanning] = useState(false);

  /* Lướt: chỉ BẬT cho thao tác một phát (nút, chạm đúp, tự trượt tới dòng). Thao tác trực tiếp (kéo, chụm, lăn) phải
     bám tay tức thì — có transition là thấy trễ. Tắt/bật cùng lượt vẽ với đổi view nên transition áp đúng lúc. */
  const [glide, setGlide] = useState(false);

  /* Đặt view và cập nhật ref ngay: nhiều sự kiện tới trước khi React vẽ lại (lăn nhanh, chụm) vẫn đọc đúng giá trị mới. */
  const setView = useCallback((v: View) => {
    zoomNow.current = v.zoom;
    offsetNow.current = { x: v.x, y: v.y };
    setZoom(v.zoom);
    setOffset({ x: v.x, y: v.y });
  }, []);
  /* Đang lướt (≤180ms) mà người dùng chạm/lăn: lấy vị trí THẬT đang hiển thị làm gốc, không để ảnh nhảy tới đích. */
  const freezeGlide = useCallback(() => {
    const el = imgBox.current;
    if (!el) return;
    const cs = getComputedStyle(el);
    if (!(parseFloat(cs.transitionDuration) > 0)) return;
    const m = new DOMMatrix(cs.transform);
    setView({ zoom: m.a, x: m.e, y: m.f });
  }, [setView]);
  const viewNow = (): View => ({ zoom: zoomNow.current, x: offsetNow.current.x, y: offsetNow.current.y });
  /** Toạ độ so với TÂM khung xem — hệ toạ độ của viewgesture. */
  const fromCenter = (cx: number, cy: number) => {
    const r = scrollBox.current!.getBoundingClientRect();
    return { x: cx - r.left - r.width / 2, y: cy - r.top - r.height / 2 };
  };

  /* Khung xem chỉ có khi đã có mặt sổ — effect gắn listener phải chạy lại lúc đó (mount với sheet=null thì scrollBox chưa có). */
  const hasSheet = !!sheet;

  /* Lăn chuột = phóng to / thu nhỏ quanh con trỏ (không cần giữ Ctrl). Mỗi nấc chuột (deltaY ≈ 100) chỉ ~10%, bàn di chuột
     thì mượt theo độ lăn. Phải gắn listener thường với passive:false: onWheel của React là passive nên không chặn được trang. */
  useEffect(() => {
    const box = scrollBox.current;
    if (!box) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = box.getBoundingClientRect();
      // Vị trí con trỏ so với TÂM khung — giữ điểm đang trỏ đứng yên
      const mx = e.clientX - r.left - r.width / 2;
      const my = e.clientY - r.top - r.height / 2;
      const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
      freezeGlide();
      const v = { zoom: zoomNow.current, x: offsetNow.current.x, y: offsetNow.current.y };
      setGlide(false);
      setView(zoomAbout(v, mx, my, v.zoom * Math.exp(-Math.max(-200, Math.min(200, dy)) * 0.001)));
    };
    box.addEventListener("wheel", onWheel, { passive: false });
    return () => box.removeEventListener("wheel", onWheel);
  }, [setView, freezeGlide, hasSheet]);

  /* Con trỏ đang chạm khung (chuột, ngón, bút). Ref chứ không state: pointermove tới dồn dập, và cử chỉ chỉ cần giá trị
     mới nhất chứ không cần vẽ lại theo từng con trỏ. */
  const ptrs = useRef(new Map<number, { x: number; y: number }>());
  /* Đang chụm: view + trung điểm + khoảng cách lúc ngón thứ hai chạm xuống. */
  const pinchStart = useRef<{ view: View; midX: number; midY: number; dist: number } | null>(null);
  /* Cú chạm này đã qua chế độ chụm → nhả ra KHÔNG được coi là bấm chọn dòng. */
  const wasPinch = useRef(false);
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null);
  const lastType = useRef("mouse");

  /* Ảnh chính: theo dõi "đã tải" bằng chính `src` (không dùng cờ boolean — đổi src nhanh hai lần sẽ lệch). */
  const imgSrc = sheet ? sheetImage(wsId, sheet) : "";
  const [loadedSrc, setLoadedSrc] = useState("");
  const loaded = loadedSrc === imgSrc;
  const imgRef = useRef<HTMLImageElement>(null);
  /* Ảnh đã nằm trong bộ nhớ đệm thì `complete` đúng ngay khi gắn: đừng nháy lớp mờ. */
  useLayoutEffect(() => {
    const el = imgRef.current;
    if (imgSrc && el && el.complete && el.naturalWidth > 0 && el.getAttribute("src") === imgSrc) setLoadedSrc(imgSrc);
  }, [imgSrc]);

  /* Tải sẵn hai mặt liền kề sau khi ảnh hiện tại xong. `crossOrigin` PHẢI giống thẻ <img> thật, không thì trình duyệt coi
     là hai tài nguyên khác nhau và tải lại lần nữa. Giữ tham chiếu để ảnh đang tải không bị thu dọn giữa chừng. */
  const preKey = (preload ?? []).slice(0, 2).map((s) => `${s.id}.${s.sha256}`).join("|");
  const preHold = useRef<HTMLImageElement[]>([]);
  useEffect(() => {
    if (!loaded || !preKey || !wsId || scanning) return;
    const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    if (conn?.saveData) return;
    const urls = (preload ?? []).slice(0, 2).map((s) => sheetImage(wsId, s));
    const id = window.setTimeout(() => {
      if (document.hidden) return;      // thẻ đang ẩn thì đừng tốn băng thông
      preHold.current = urls.map((u) => {
        const im = new Image();
        im.crossOrigin = "use-credentials";
        im.src = u;
        return im;
      });
    }, 400);
    return () => {
      window.clearTimeout(id);
      // Đổi mặt / unmount / bắt đầu quét: huỷ các ảnh đang tải dở rồi mới bỏ
      preHold.current.forEach((im) => (im.src = ""));
      preHold.current = [];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, preKey, wsId, scanning]);

  /* Cỡ hiển thị của ảnh, tính bằng JS thay vì để CSS tự lo.
   *
   * Trước đây ảnh rộng cố định 70% khung, chiều cao thì tuỳ tỉ lệ ảnh — sổ dọc
   * trên màn hình thấp là tràn ra ngoài và bị `overflow-hidden` cắt mất đầu và
   * chân. Hậu quả: vào chế độ Cắt / Nắn phối cảnh thì **không với tới được hai
   * tay nắm trên và dưới**, phải zoom nhỏ lại mới làm được (người dùng báo
   * 03/08/2026).
   *
   * Tính tay thì bảo đảm ảnh LUÔN lọt trong khung ở mọi cỡ màn hình, mà 4 tay
   * nắm vẫn đặt theo % của đúng khung ảnh nên toạ độ không lệch.
   */
  const [fit, setFit] = useState<{ w: number; h: number } | null>(null);
  const aw = sheet?.width ?? 0;
  const ah = sheet?.height ?? 0;

  /* Đo lại sau MỖI lần vẽ, cộng thêm khi cửa sổ đổi cỡ.
   *
   * Đo sau mỗi lần vẽ nghe có vẻ thừa, nhưng nó tự đúng trong mọi tình huống:
   * đổi mặt sổ, đổi thẻ khung trên điện thoại (khung từ `hidden` thành hiện),
   * mở/đóng thanh cảnh báo... Không lặp vô tận vì chỉ gọi `setFit` khi số ĐO
   * ĐƯỢC lệch quá nửa pixel.
   *
   * Cố ý KHÔNG chỉ dựa vào `ResizeObserver`: đã gặp môi trường nó không kích
   * hoạt dù phần tử đổi cỡ thật, và khi đó ảnh giữ nguyên cỡ cũ rồi tràn ra
   * ngoài khung — đúng cái lỗi đang phải sửa.
   */
  useLayoutEffect(() => {
    const box = scrollBox.current;
    if (!box || !aw || !ah) return;
    const r = box.getBoundingClientRect();
    if (!r.width || !r.height) return;
    // Chừa mép để tay nắm ở sát biên vẫn bấm được
    const k = Math.min((r.width * BASE_WIDTH) / aw, (r.height * 0.96) / ah);
    const w = aw * k;
    const h = ah * k;
    if (!fit || Math.abs(fit.w - w) > 0.5 || Math.abs(fit.h - h) > 0.5) {
      setFit({ w, h });
    }
  });

  useEffect(() => {
    const doLai = () => setFit(null);      // xoá đi, lần vẽ kế sẽ đo lại
    window.addEventListener("resize", doLai);
    return () => window.removeEventListener("resize", doLai);
  }, []);

  /* Kéo vạch chia giữa ảnh và sổ không làm trang vẽ lại (xem Splitter) nên phải tự nghe đổi cỡ. Cách đo sau mỗi lần vẽ ở
     trên vẫn giữ: observer không bắn khi khung đi từ ẩn sang hiện. */
  useEffect(() => {
    const box = scrollBox.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setFit(null));
    ro.observe(box);
    return () => ro.disconnect();
  }, [hasSheet]);

  /* Chọn một dòng ở bảng mà dải của nó đang nằm NGOÀI khung nhìn (ảnh đang phóng to, hoặc đã bị kéo đi) thì đưa dải về
     giữa khung theo chiều dọc. Chỉ chạy khi DÒNG đổi, không chạy khi người dùng kéo/zoom: nếu không ảnh cứ giật về chỗ
     cũ mỗi lần họ muốn nhìn chỗ khác. Dải còn nhìn thấy thì để yên — ảnh tự nhảy khi không cần là rối mắt. */
  const markY = highlight ? (highlight.y0 + highlight.y1) / 2 : null;
  const fitH = fit?.h ?? 0;
  useEffect(() => {
    const box = scrollBox.current;
    if (markY == null || !fitH || !box) return;
    const half = box.getBoundingClientRect().height / 2;
    const dy = (markY - 0.5) * fitH * zoomNow.current;
    const o = offsetNow.current;
    if (Math.abs(o.y + dy) <= Math.max(0, half - 28)) return;
    setGlide(true);      // trượt êm tới dòng thay vì nhảy cụp
    setView({ zoom: zoomNow.current, x: o.x, y: -dy });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markY]);

  const dirty = fine !== 0 || bright !== 100 || contrast !== 100;

  const clearPreview = () => {
    setFine(0);
    setBright(100);
    setContrast(100);
  };

  /** Đưa ảnh về đúng cỡ vừa khung, bỏ mọi phóng to/di chuyển đang có. */
  const vuaKhung = () => {
    setGlide(true);
    setView({ zoom: 1, x: 0, y: 0 });
  };

  /** Nút phóng/thu: quanh TÂM khung, lướt êm. */
  const zoomStep = (d: number) => {
    setGlide(true);
    const v = viewNow();
    setView(zoomAbout(v, 0, 0, v.zoom + d));
  };

  useEffect(() => {
    setCropping(false);
    setBox(null);
    // 4 góc là của ẢNH NÀY — đổi sang mặt sổ khác mà giữ lại là nắn nhầm chỗ
    setWarping(false);
    setMenu(false);
    setAdjust(false);
    setQuad(FULL_QUAD);
    setMids(midsOf(FULL_QUAD));
    setVert(0);
    setHorz(0);
    setGlide(false);      // đổi mặt thì về giữa ngay, không lướt
    setView({ zoom: 1, x: 0, y: 0 });
    clearPreview();
    setHover(null);
    ptrs.current.clear();
    pinchStart.current = null;
    pan.current = null;
    downAt.current = null;
    setPanning(false);
  }, [sheet?.id]);

  /* Ảnh vừa đổi HÌNH (xoay, cắt, nắn, trả về bản gốc): độ phóng và độ dời cũ tính theo tấm ảnh trước. Giữ lại thì tấm mới
     nằm lệch hẳn ra ngoài khung và khung trông trống trơn cho tới khi bấm «vừa khung» (báo cáo dùng thử 30/12/2026). */
  const shape = `${sheet?.id}|${sheet?.width}x${sheet?.height}|${sheet?.rotation}`;
  useEffect(() => {
    setGlide(false);
    setView({ zoom: 1, x: 0, y: 0 });
    setFit(null);
  }, [shape, setView]);

  const inTool = cropping || warping || adjust;
  useEffect(() => {
    onEditing?.(inTool);
    return () => onEditing?.(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inTool]);

  // Vào chế độ cắt / nắn thì chuột dành cho khung cắt và tay nắm: bỏ khung rê
  useEffect(() => {
    if (cropping || warping) setHover(null);
  }, [cropping, warping]);

  if (!sheet) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center">
        <div className="flex w-full max-w-[440px] flex-col items-center gap-2 px-6 py-10">
          <p className="font-disp text-t20 font-semibold leading-normal text-shellink">{t.viewerEmpty}</p>
          <p className="text-t13 leading-normal text-balance text-shellink2 [word-break:auto-phrase]">{t.viewerEmptyHint}</p>
        </div>
      </div>
    );
  }

  const rel = (e: { clientX: number; clientY: number }) => {
    const r = imgBox.current!.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
      y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
    };
  };

  /* Nhả / huỷ một con trỏ trên khung ảnh. */
  const endPointer = (e: React.PointerEvent, canceled: boolean) => {
    if (!ptrs.current.delete(e.pointerId)) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* đã nhả rồi */
    }
    const left = ptrs.current.size;
    if (left >= 1 && pinchStart.current) {
      if (left === 1) {
        // Hai → một ngón: lấy ngón còn lại làm gốc kéo mới (ảnh không giật), vẫn không coi là bấm
        const q = [...ptrs.current.values()][0];
        pinchStart.current = null;
        pan.current = { x: q.x, y: q.y, ox: offsetNow.current.x, oy: offsetNow.current.y };
      } else {
        const [a, b] = [...ptrs.current.values()];
        const m = fromCenter((a.x + b.x) / 2, (a.y + b.y) / 2);
        pinchStart.current = { view: viewNow(), midX: m.x, midY: m.y, dist: Math.hypot(a.x - b.x, a.y - b.y) };
      }
      return;
    }
    if (left > 0) return;
    // Con trỏ cuối đã nhả
    const d = downAt.current;
    downAt.current = null;
    pan.current = null;
    pinchStart.current = null;
    setPanning(false);
    if (canceled || !d || wasPinch.current || cropping || warping) return;
    const touchy = d.type !== "mouse";
    // Bấm = nhả gần chỗ nhấn (kéo là di ảnh). Ngón tay rung nhiều hơn chuột nên ngưỡng rộng hơn.
    const tol = touchy ? 10 : 4;
    if (Math.abs(e.clientX - d.x) >= tol || Math.abs(e.clientY - d.y) >= tol) return;
    if (touchy) {
      const lt = lastTap.current;
      if (lt && e.timeStamp - lt.t < 300 && Math.hypot(e.clientX - lt.x, e.clientY - lt.y) < 24) {
        // Chạm đúp: gần 100% thì phóng 2.2× quanh điểm chạm, ngược lại về 100%. Lần chạm thứ hai không chọn dòng.
        lastTap.current = null;
        setGlide(true);
        const v = viewNow();
        if (Math.abs(v.zoom - 1) < 0.05) {
          const m = fromCenter(e.clientX, e.clientY);
          setView(zoomAbout(v, m.x, m.y, 2.2));
        } else {
          setView({ zoom: 1, x: 0, y: 0 });
        }
        return;
      }
      lastTap.current = { t: e.timeStamp, x: e.clientX, y: e.clientY };
    }
    if (fine !== 0 || !onPickRow) return;
    const i = bandUnder(e.clientX, e.clientY);
    if (i != null) onPickRow(i);
  };

  /* Dải dưới điểm (clientX, clientY). getBoundingClientRect đã gồm cả phóng to lẫn dịch chuyển, nên không tự nhân zoom/offset.
     Khác `rel`: KHÔNG kẹp về 0..1 — điểm ngoài ảnh là không trúng gì. */
  const bandUnder = (cx: number, cy: number): number | null => {
    const el = imgBox.current;
    if (!el || !rowBands || fine !== 0 || cropping || warping) return null;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const fx = (cx - r.left) / r.width;
    const fy = (cy - r.top) / r.height;
    if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return null;
    return bandAt(rowBands, fx, fy, sheet.width / sheet.height);
  };

  const startCrop = () => {
    setCropping(true);
    setWarping(false);
    setAdjust(false);    // bảng 補正 che đúng góc có tay nắm
    vuaKhung();
    setBox({ left: 0.06, top: 0.06, right: 0.94, bottom: 0.94 });
  };
  const endCrop = (apply: boolean) => {
    if (apply && box) onCrop(box);
    setCropping(false);
    setBox(null);
  };
  const endWarp = (apply: boolean) => {
    if (apply) onWarp(quad, mids);
    setWarping(false);
  };
  /** Áp dụng xong thì ĐÓNG bảng tinh chỉnh: để mở thì nó che đúng tấm ảnh vừa đổi, người dùng không thấy kết quả. */
  const applyAdjust = async () => {
    const ok = await onAdjust({ fine_deg: fine, brightness: bright / 100, contrast: contrast / 100 });
    // Xoá lớp xem trước CSS, nếu không hiệu ứng bị áp HAI LẦN
    if (ok) {
      clearPreview();
      setAdjust(false);
    }
  };

  const startWarp = () => {
    setWarping(true);
    setCropping(false);
    setAdjust(false);    // bảng 補正 che đúng góc có tay nắm
    vuaKhung();          // đang phóng to mà vào nắn thì tay nắm nằm ngoài màn hình
    setQuad(FULL_QUAD);
    setMids(midsOf(FULL_QUAD));
    setVert(0);
    setHorz(0);
  };

  // Đang cắt/nắn mà thanh hẹp: chỗ dành cho Áp dụng/Huỷ, các nút còn lại tạm lui (huỷ là có lại)
  const editing = cropping || warping;
  const yields = editing ? "hidden @[38em]:inline-flex" : "";

  const adjustFields = (
    <>
      <Slider label={t.fineTilt} value={fine} min={-15} max={15} step={0.5} unit="°" onChange={setFine} onReset={() => setFine(0)} />
      <Slider label={t.brightness} value={bright} min={40} max={200} step={5} unit="%" onChange={setBright} onReset={() => setBright(100)} />
      <Slider label={t.contrast} value={contrast} min={40} max={220} step={5} unit="%" onChange={setContrast} onReset={() => setContrast(100)} />
    </>
  );

  /** Ảnh vẫn là bản gốc: không có gì để trả về. */
  const untouched = sheet.rotation === 0 && !sheet.cropped && !sheet.adjusted && !sheet.warped;

  const autoLabel =
    sheet.auto && (sheet.auto.rotate !== 0 || sheet.auto.cropped)
      ? [
          sheet.auto.rotate
            ? t.autoRotated(sheet.auto.rotate > 180 ? sheet.auto.rotate - 360 : sheet.auto.rotate)
            : "",
          sheet.auto.cropped ? t.autoCropped : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : "";

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      {/* ── Màn hẹp: đang xem mặt nào + lật tới lui. Công cụ nằm dưới ảnh, trong tầm ngón cái, có chữ đọc được ── */}
      {narrow && (
        <div className="flex h-12 flex-none items-center gap-1 border-b border-shellrule bg-shell px-1.5">
          <button type="button" onClick={() => onStep?.(-1)} disabled={!place || place.n <= 1 || editing} aria-label={t.pagePrev} className="btn btn-ghost btn-icon h-11 w-11 flex-none">
            <CaretLeft size={20} aria-hidden />
          </button>
          <p className="min-w-0 flex-1 text-center leading-tight">
            <span className="block truncate text-t14 font-bold text-shellink">{sheet.name}</span>
            {place && (
              <span className="tnum block truncate text-t12 text-shellink2">
                {place.n}/{place.total}
                {autoLabel && ` · ${autoLabel}`}
              </span>
            )}
          </p>
          <button type="button" onClick={() => onStep?.(1)} disabled={!place || place.n >= place.total || editing} aria-label={t.pageNext} className="btn btn-ghost btn-icon h-11 w-11 flex-none">
            <CaretRight size={20} aria-hidden />
          </button>
        </div>
      )}
      {/* ── Thanh công cụ: MỘT hàng cao cố định, không bao giờ xuống dòng ── */}
      {!narrow && (
      <div className="@container flex h-11 flex-none items-center gap-0.5 border-b border-shellrule px-2">
        <Tool onClick={() => onRotate(-90)} disabled={busy} title={t.rotateLeft} className={yields}
          icon={<ArrowCounterClockwise size={16} />}
        />
        <Tool onClick={() => onRotate(90)} disabled={busy} title={t.rotateRight} className={yields}
          icon={<ArrowClockwise size={16} />}
        />
        <span aria-hidden className={`mx-1 hidden h-4 w-px flex-none bg-shellrule ${editing ? "" : "@[30em]:block"}`} />

        {!cropping ? (
          <Tool
            onClick={startCrop}
            disabled={busy}
            title={t.crop}
            icon={<Crop size={16} />}
          >
            {t.crop}
          </Tool>
        ) : (
          <>
            <Tool
              tone="ink"
              onClick={() => endCrop(true)}
              disabled={busy}
              title={t.cropApply}
              textAt=""
              className="px-2"
              icon={<Check size={15} weight="bold" />}
            >
              {t.cropApply}
            </Tool>
            <Tool
              tone="quiet"
              onClick={() => endCrop(false)}
              title={t.cancel}
              className="px-2"
            >
              {t.cancel}
            </Tool>
          </>
        )}

        {/* Nắn phối cảnh — ảnh chụp chếch thì trang ra hình thang, xoay không cứu được */}
        {!warping ? (
          <Tool
            onClick={startWarp}
            disabled={busy}
            title={t.warp}
            className={editing ? yields : "hidden @[20em]:inline-flex"}
            icon={<Perspective size={16} />}
          >
            {t.warp}
          </Tool>
        ) : (
          <>
            <Tool
              tone="ink"
              onClick={() => endWarp(true)}
              disabled={busy}
              title={t.warpApply}
              textAt=""
              className="px-2"
              icon={<Check size={15} weight="bold" />}
            >
              {t.warpApply}
            </Tool>
            <Tool tone="quiet" onClick={() => endWarp(false)} title={t.cancel} className="px-2">
              {t.cancel}
            </Tool>
          </>
        )}

        <Tool
          onClick={() => setAdjust((a) => !a)}
          title={t.adjustPanel}
          expanded={adjust}
          className={`${yields} ${adjust || dirty ? "!bg-shell3 !text-shellink" : ""}`}
          icon={<SlidersHorizontal size={16} />}
        >
          {t.adjustPanel}
        </Tool>
        <span aria-hidden className={`mx-1 hidden h-4 w-px flex-none bg-shellrule ${editing ? "" : "@[30em]:block"}`} />
        <Tool
          onClick={() => {
            clearPreview();
            onUndo();
          }}
          disabled={busy || !sheet.undo}
          title={t.undo}
          className={editing ? yields : "hidden @[23em]:inline-flex"}
          icon={<ArrowUUpLeft size={16} />}
        />

        {/* Việc ít dùng gom vào đây: thanh công cụ có 12 nút thì cái nào cũng
            khó tìm, mà hẹp quá lại phải cuộn ngang mới thấy「Quét trang này」. */}
        <div className="relative flex-none">
          <Tool onClick={() => setMenu((m) => !m)} title={t.moreTools} expanded={menu} icon={<DotsThree size={18} weight="bold" />} />
          {menu && (
            <>
              {/* Bấm ra ngoài là đóng */}
              <button
                className="fixed inset-0 z-20 cursor-default"
                onClick={() => setMenu(false)}
                aria-label={t.cancel}
              />
              <div className="absolute right-0 top-full z-30 mt-1.5 min-w-[200px] rounded-md bg-shell2 py-1 shadow-lift">
                <MenuItem
                  onClick={() => {
                    onRotate(180);
                    setMenu(false);
                  }}
                  disabled={busy}
                  icon={<ArrowsClockwise size={16} />}
                >
                  {t.flip180}
                </MenuItem>
                {/* Thanh hẹp đã giấu hai nút này thì menu phải có lối vào */}
                <MenuItem
                  onClick={() => {
                    startWarp();
                    setMenu(false);
                  }}
                  disabled={busy}
                  className="@[20em]:hidden"
                  icon={<Perspective size={16} />}
                >
                  {t.warp}
                </MenuItem>
                <MenuItem
                  onClick={() => {
                    clearPreview();
                    onUndo();
                    setMenu(false);
                  }}
                  disabled={busy || !sheet.undo}
                  className="@[23em]:hidden"
                  icon={<ArrowUUpLeft size={16} />}
                >
                  {t.undo}
                </MenuItem>
                <MenuItem
                  onClick={() => {
                    clearPreview();
                    onReset();
                    setMenu(false);
                  }}
                  disabled={busy || untouched}
                  icon={<ImageIcon size={16} />}
                >
                  {t.resetImage}
                </MenuItem>
                <span className="my-1 block h-px bg-shellrule" />
                <MenuItem
                  onClick={() => {
                    onDelete();
                    setMenu(false);
                  }}
                  disabled={busy}
                  danger
                  icon={<Trash size={16} />}
                >
                  {t.deleteSheet}
                </MenuItem>
              </div>
            </>
          )}
        </div>

        <span className="min-w-0 flex-1" />

        {/* Việc CHÍNH của khung này. Hẹp quá thì chỉ còn biểu tượng nhưng không bao giờ bị đẩy ra ngoài. */}
        <Tool
          tone="quiet"
          onClick={onScanThis}
          disabled={scanning}
          title={t.scanThisPage}
          textAt="hidden @[27.5em]:inline"
          className="@[27.5em]:px-2"
          icon={scanning ? <CircleNotch size={15} className="animate-spin motion-reduce:animate-none" /> : <Scan size={16} />}
        >
          {scanning ? t.scanning : t.scanThisPage}
        </Tool>
      </div>
      )}

      {/* Bảng 補正 nổi trên khung ảnh, không phải hộp thoại: phải nhìn được ảnh đổi theo thanh trượt, và kéo ảnh được.
          Đóng lại mà còn bản xem thử thì nút 補正 vẫn sáng để không quên. */}
      {adjust && !narrow && (
        <div
          role="group"
          aria-label={t.adjustPanel}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.stopPropagation();          // Esc ở đây là đóng bảng, không phải bỏ chọn mặt sổ
            setAdjust(false);
          }}
          className="absolute left-2 top-[52px] z-30 w-[340px] max-w-[calc(100%-16px)] rounded-md bg-shell2 p-3 shadow-lift"
        >
          <div className="flex items-center justify-between">
            <span className="text-t13 font-bold text-shellink">{t.adjustPanel}</span>
            <Tool onClick={() => setAdjust(false)} title={t.cancel} icon={<X size={15} />} />
          </div>
          <div className="mt-1 grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1">{adjustFields}</div>
          <div className="mt-2 flex min-h-[calc(28px*var(--fs))] flex-wrap items-center gap-2">
            {dirty ? (
              <>
                <button
                  type="button"
                  onClick={() => void applyAdjust()}
                  disabled={busy}
                  title={t.applyAdjust}
                  className="btn btn-ink btn-sm"
                >
                  {t.applyAdjust}
                </button>
                <button type="button" onClick={clearPreview} title={t.discardPreview} className="btn btn-quiet btn-sm">
                  {t.discardPreview}
                </button>
                <span className="basis-full text-t12 leading-snug text-shellink">{t.previewOnly}</span>
              </>
            ) : (
              <span className="text-t12 leading-snug text-shellink2">{t.adjustHint}</span>
            )}
          </div>
        </div>
      )}

      {/* Kết quả cũ không còn khớp ảnh — phải nói ra, nếu không người dùng xuất
          file từ kết quả của một tấm ảnh khác mà không biết. */}
      {stale && (
        <div className="flex flex-none flex-wrap items-center gap-x-2 gap-y-1 bg-warnbg px-3 py-1.5 text-t12 text-warnink [&_:focus-visible]:outline-accent">
          <Warning size={14} weight="bold" className="flex-none" />
          <b className="font-bold">{t.staleTitle}</b>
          <span>{t.staleMsg}</span>
          <span className="flex-1" />
          <button type="button" onClick={onScanThis} disabled={scanning} title={t.scanThisPage} className="btn btn-ink btn-sm max-lg:min-h-10">
            {scanning ? t.scanning : t.rescanNow}
          </button>
        </div>
      )}
      {sheet.auto && !sheet.auto.sure && sheet.auto.detected !== 0 && sheet.auto.rotate === 0 && (
        <div className="flex flex-none flex-wrap items-center gap-x-2 gap-y-0.5 bg-warnbg px-3 py-1.5 text-t12 text-warnink">
          <Warning size={14} weight="bold" className="flex-none" />
          <b className="font-bold">{t.autoUnsureBadge}</b>
          <span>{t.autoUnsure}</span>
        </div>
      )}

      {/* Dòng nhắc cách dùng — đặt THÀNH MỘT DẢI RIÊNG dưới thanh công cụ,
          KHÔNG phủ lên ảnh. Trước đây nó nổi ở góc trên-trái tấm ảnh và che
          mất đúng phần đầu trang sổ, mà đó lại là chỗ người dùng cần nhìn để
          kéo khung cắt / kéo góc. */}
      {editing && (
        <p className="flex flex-none items-start gap-2 bg-shell2 px-3 py-1.5 text-t12 leading-snug text-shellink">
          <Lightbulb size={14} className="mt-px flex-none text-shellink2" />
          <span>{warping ? t.warpHint : t.cropHint}</span>
        </p>
      )}

      {/* ── Vùng ảnh ──────────────────────────────────────────
          Kéo chuột = di ảnh; lăn chuột = phóng to/thu nhỏ quanh con trỏ.
          Không làm "bôi đen lấy chữ" được vì đây là ẢNH — muốn chọn chữ thì
          phải có toạ độ từng ký tự, mà cái đó phải hỏi model (mất cache, tốn
          tiền). Chữ đã đọc ra nằm ở cột kết quả bên phải và copy được. */}
      <div
        ref={scrollBox}
        onPointerDown={(e) => {
          lastType.current = e.pointerType;
          // Đang nắn thì con trỏ dành cho khung cắt / 4 tay nắm, không dùng để di ảnh
          if (cropping || warping) return;
          if (e.pointerType === "mouse" && e.button !== 0) return;
          // Nút nổi trên ảnh phải bấm được (cũng không bắt con trỏ, để click của nút còn đến nơi)
          if ((e.target as HTMLElement).closest("[data-nopick]")) return;
          e.preventDefault();
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            /* con trỏ đã biến mất — bỏ qua */
          }
          freezeGlide();
          setGlide(false);      // thao tác trực tiếp: bám tay tức thì
          ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
          const n = ptrs.current.size;
          if (n === 1) {
            pan.current = { x: e.clientX, y: e.clientY, ox: offsetNow.current.x, oy: offsetNow.current.y };
            downAt.current = { x: e.clientX, y: e.clientY, type: e.pointerType };
            wasPinch.current = false;
            setPanning(true);
          } else if (n === 2) {
            // Ngón thứ hai: sang chụm, và cú chạm này không còn là một cú bấm
            const [a, b] = [...ptrs.current.values()];
            const m = fromCenter((a.x + b.x) / 2, (a.y + b.y) / 2);
            pinchStart.current = { view: viewNow(), midX: m.x, midY: m.y, dist: Math.hypot(a.x - b.x, a.y - b.y) };
            wasPinch.current = true;
            downAt.current = null;
            pan.current = null;
            setHover(null);
          }
        }}
        onPointerMove={(e) => {
          const me = ptrs.current.get(e.pointerId);
          if (me) {
            me.x = e.clientX;
            me.y = e.clientY;
            const ps = pinchStart.current;
            if (ps && ptrs.current.size >= 2) {
              const [a, b] = [...ptrs.current.values()];
              const m = fromCenter((a.x + b.x) / 2, (a.y + b.y) / 2);
              setView(pinch(ps, { midX: m.x, midY: m.y, dist: Math.hypot(a.x - b.x, a.y - b.y) }));
              return;
            }
            const p = pan.current;
            if (p && ptrs.current.size === 1) {
              setView({ zoom: zoomNow.current, x: p.ox + (e.clientX - p.x), y: p.oy + (e.clientY - p.y) });
              setHover(null);      // ảnh đang trôi, khung rê sẽ lệch chỗ
            }
            return;
          }
          // Khung rê chỉ có với chuột: ngón tay và bút không có khái niệm "rê"
          if (e.pointerType !== "mouse" || cropping || warping || !rowBands) return;
          const cx = e.clientX;
          const cy = e.clientY;
          if (hoverRaf.current) return;
          hoverRaf.current = requestAnimationFrame(() => {
            hoverRaf.current = 0;
            hoverSheet.current = sheet.id;
            setHover(bandUnder(cx, cy));
          });
        }}
        onPointerUp={(e) => endPointer(e, false)}
        onPointerCancel={(e) => endPointer(e, true)}
        onLostPointerCapture={(e) => {
          if (ptrs.current.has(e.pointerId)) endPointer(e, true);
        }}
        onPointerLeave={() => {
          cancelAnimationFrame(hoverRaf.current);
          hoverRaf.current = 0;
          setHover(null);
        }}
        onDoubleClick={(e) => {
          // Chạm đúp đã tự xử lý ở pointerup — đừng làm hai lần; bấm nhanh hai lần vào nút nổi cũng không phải nhấp đúp ảnh
          if (lastType.current !== "mouse" || (e.target as HTMLElement).closest("[data-nopick]")) return;
          vuaKhung();
        }}
        title={hover != null && !cropping && !warping ? t.rowPickHint : undefined}
        className={`relative flex min-h-0 flex-1 touch-none items-center justify-center overflow-hidden ${
          cropping || warping ? "" : panning ? "cursor-grabbing" : hover != null ? "cursor-pointer" : "cursor-grab"
        }`}
      >
        {/* Màn hẹp: chụm hai ngón / chạm đúp để phóng, nên không cần cột nút che ảnh. Đang phóng thì có lối về vừa khung. */}
        {narrow && !editing && (zoom > 1.02 || zoom < 0.98) && (
          <button
            type="button"
            data-nopick
            onClick={vuaKhung}
            className="btn btn-quiet absolute bottom-3 right-3 z-10 min-h-11 rounded-full px-4 shadow-lift"
          >
            <CornersOut size={17} aria-hidden />
            <span className="tnum">{Math.round(zoom * 100)}%</span>
            <span className="sr-only">{t.fitFrame}</span>
          </button>
        )}

        <div
          ref={imgBox}
          className={`relative select-none ${glide ? "transition-transform duration-[180ms] ease-out-expo motion-reduce:transition-none" : ""}`}
          style={{
            // Cỡ tính sẵn để ảnh luôn lọt khung; chưa đo xong thì tạm 70% bề ngang
            width: fit ? `${fit.w}px` : `${BASE_WIDTH * 100}%`,
            height: fit ? `${fit.h}px` : undefined,
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
            transformOrigin: "center center",
          }}
          onPointerDown={(e) => {
            if (!cropping) return;
            // Bắt con trỏ để ngón tay / chuột kéo ra ngoài ảnh vẫn vẽ tiếp khung cắt
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              /* bỏ qua */
            }
            const p = rel(e);
            setDrag(p);
            setBox({ left: p.x, top: p.y, right: p.x, bottom: p.y });
          }}
          onPointerMove={(e) => {
            if (!cropping || !drag) return;
            const p = rel(e);
            setBox({
              left: Math.min(drag.x, p.x),
              top: Math.min(drag.y, p.y),
              right: Math.max(drag.x, p.x),
              bottom: Math.max(drag.y, p.y),
            });
          }}
          onPointerUp={() => setDrag(null)}
          onPointerCancel={() => setDrag(null)}
          onLostPointerCapture={() => setDrag(null)}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {/* Ảnh mờ (thu nhỏ — trình duyệt đã có sẵn vì cột trái đang hiện nó) phủ khung cho tới khi ảnh thật tải xong: đổi
              mặt không còn "trống rồi cụp". Tải xong thì ở lại thêm đúng thời gian ảnh thật hiện dần, rồi mới tắt. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            data-testid="sheet-blur"
            src={sheetImage(wsId, sheet, true)}
            crossOrigin="use-credentials"
            alt=""
            aria-hidden
            draggable={false}
            className={`pointer-events-none absolute inset-0 h-full w-full rounded-sm object-fill ${
              loaded ? "opacity-0 transition-opacity duration-0 delay-[160ms] motion-reduce:delay-0" : "opacity-100"
            }`}
            style={{ filter: "blur(6px) brightness(0.85)" }}
          />
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            ref={imgRef}
            src={imgSrc}
            /* Xem chú thích ở SheetRail: không có cái này thì ảnh 401. */
            crossOrigin="use-credentials"
            alt={sheet.name}
            draggable={false}
            onLoad={(e) => {
              if (e.currentTarget.getAttribute("src") === imgSrc) setLoadedSrc(imgSrc);
            }}
            onError={(e) => {
              // Ảnh hỏng: bỏ lớp mờ, để ảnh hỏng hiện như trình duyệt vẫn làm — đừng kẹt lớp mờ vĩnh viễn
              if (e.currentTarget.getAttribute("src") === imgSrc) setLoadedSrc(imgSrc);
            }}
            className={`relative block h-full w-full rounded-sm bg-white shadow-lift transition-opacity duration-[160ms] motion-reduce:transition-none ${
              loaded ? "opacity-100" : "opacity-0"
            }`}
            style={{
              transform: fine ? `rotate(${fine}deg)` : undefined,
              filter:
                bright !== 100 || contrast !== 100
                  ? `brightness(${bright}%) contrast(${contrast}%)`
                  : undefined,
            }}
          />

          {/* Vệt đọc: viền 朱 quanh đúng dải của dòng đang chọn, phần ảnh trên và dưới dải tối đi như thước kẻ đặt trên trang,
              lướt theo khi chuyển dòng. Bóng đổ của chính dải làm lớp tối nên nghiêng theo dải; khung ngoài cắt nó trong
              tấm ảnh. Solid = khớp số tiền và số dư theo OCR; dashed = chỉ ước lượng hình học. Ẩn khi đang chỉnh hình vì
              toạ độ xem trước khác. */}
          {loaded && highlight && showMark && !cropping && !warping && fine === 0 && (
            <div className="pointer-events-none absolute inset-0 animate-[fadeIn_120ms_ease-out] overflow-hidden rounded-sm motion-reduce:animate-none">
              <div
                className="absolute transition-[top,height,left,width,transform] duration-[160ms] ease-out-expo motion-reduce:transition-none"
                style={{
                  top: `${highlight.y0 * 100}%`,
                  height: `${Math.max(0, highlight.y1 - highlight.y0) * 100}%`,
                  /* Chỉ kéo hết bề ngang TỜ GIẤY, không kéo hết bề ngang ẢNH.
                     Hai lý do, lý do sau mới là lý do thật:
                     1. Ảnh chụp còn cả mặt bàn hai bên — vệt quét qua đó thừa.
                     2. `skewY` của CSS xoay quanh TÂM của chính vệt này. Góc
                        nghiêng lại được api/rowmap.py đo quanh TÂM TỜ GIẤY. Tờ
                        giấy nằm lệch trong khung hình thì hai tâm khác nhau, và
                        cả vệt bị đẩy lệch đi (lệch tâm × tang góc). Cho vệt trùng
                        đúng bề ngang tờ giấy là hai tâm trùng nhau, hết lệch. */
                  left: `${(highlightSpan?.x0 ?? 0) * 100}%`,
                  width: `${((highlightSpan?.x1 ?? 1) - (highlightSpan?.x0 ?? 0)) * 100}%`,
                  border: `1.5px ${highlightKind === "estimated" ? "dashed" : "solid"} var(--mark)`,
                  // Sổ chụp nghiêng thì dòng chữ cũng nghiêng — vệt thẳng băng
                  // sẽ cắt ngang hai dòng khác nhau ở hai đầu trang.
                  transform: highlightSkew ? `skewY(${highlightSkew}deg)` : "skewY(0deg)",
                }}
                title={highlightKind === "content" ? t.rowMarkExact : highlightKind === "inferred" ? t.rowMarkInferred : t.rowMarkEstimated}
              />
            </div>
          )}

          {/* Khung mờ của dòng dưới con trỏ: báo trước bấm sẽ chọn dòng nào. Cùng cách tính vị trí với khung đỏ nhưng không
              có chuyển động (phải bám con trỏ ngay) và không vẽ khi trùng dòng đang chọn. */}
          {loaded && frameIdx != null && frameIdx !== pickedIndex && rowBands?.bands[frameIdx] && showMark && !cropping && !warping && fine === 0 && (
            <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-sm">
              {(() => {
                const hb = rowBands.bands[frameIdx];
                const hx0 = hb.x0 ?? rowBands.x0 ?? 0;
                const hx1 = hb.x1 ?? rowBands.x1 ?? 1;
                const hs = hb.skew_deg ?? rowBands.skew_deg ?? 0;
                return (
                  <div
                    data-testid="row-hover"
                    className="absolute"
                    style={{
                      top: `${hb.y0 * 100}%`,
                      height: `${Math.max(0, hb.y1 - hb.y0) * 100}%`,
                      left: `${hx0 * 100}%`,
                      width: `${(hx1 - hx0) * 100}%`,
                      border: "1px solid color-mix(in srgb, var(--mark) 55%, transparent)",
                      background: "color-mix(in srgb, var(--mark) 7%, transparent)",
                      transform: hs ? `skewY(${hs}deg)` : undefined,
                    }}
                  />
                );
              })()}
            </div>
          )}

          {/* Tia quét lướt qua ảnh của mặt đang quét. `scanSweep` dời -14%..114% theo chiều cao của CHÍNH lớp này, nên lớp cao
              78% ảnh và tia nằm ở 14% của lớp thì tia đi đúng từ mép trên tới mép dưới, không chạy quá ra ngoài. */}
          {loaded && scanBeam && (
            <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-sm">
              <span
                className="scanline absolute inset-x-0 top-0 h-[78%]"
                style={{
                  background:
                    "linear-gradient(to bottom, transparent 8%, color-mix(in srgb, var(--mark) 12%, transparent) 12%, rgb(255 255 255 / 0.4) 13.7%, var(--mark) 13.8%, var(--mark) 14%, transparent 14.1%)",
                }}
              />
            </div>
          )}

          {/* Lưới canh thẳng — chỉ hiện khi đang chỉnh nghiêng, để lấy mốc so
              với dòng kẻ của sổ. Hiện thường trực thì rối mắt. */}
          {fine !== 0 && !cropping && (
            <div
              className="pointer-events-none absolute inset-0"
              style={{
                backgroundImage:
                  "repeating-linear-gradient(to bottom, color-mix(in srgb, var(--accent) 55%, transparent) 0 1px, transparent 1px 40px)," +
                  "repeating-linear-gradient(to right, color-mix(in srgb, var(--accent) 30%, transparent) 0 1px, transparent 1px 40px)",
              }}
            />
          )}

          {/* Tứ giác nắn: 4 tay nắm kéo được + đường nối cho thấy vùng sẽ bị
              kéo thành hình chữ nhật. Vẽ bằng SVG vì tứ giác không phải hình
              chữ nhật nên không dùng div viền được. */}
          {warping && (
            <>
              <svg
                className="pointer-events-none absolute inset-0 h-full w-full"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                aria-hidden
              >
                {/* Cạnh vẽ bằng đường cong bậc hai đi ĐÚNG qua điểm giữa —
                    phải khớp với công thức uốn cong ở backend, nếu không thì
                    xem một đằng ra một nẻo. */}
                <path
                  d={quad
                    .map((p, i) => {
                      const nxt = quad[(i + 1) % 4];
                      const m = mids[i];
                      // Điểm điều khiển để đường cong đi qua đúng m tại t=0.5
                      const cx = 2 * m[0] - (p[0] + nxt[0]) / 2;
                      const cy = 2 * m[1] - (p[1] + nxt[1]) / 2;
                      const head = i === 0 ? `M ${p[0] * 100} ${p[1] * 100} ` : "";
                      return `${head}Q ${cx * 100} ${cy * 100} ${nxt[0] * 100} ${nxt[1] * 100}`;
                    })
                    .join(" ") + " Z"}
                  fill="color-mix(in srgb, var(--mark) 9%, transparent)"
                  stroke="var(--mark)"
                  strokeWidth="0.4"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
              {[...quad, ...mids].map(([x, y], i) => {
                const laGoc = i < 4;
                return (
                  <button
                    key={i}
                    onPointerDown={(e) => {
                      e.stopPropagation();     // đừng để rơi vào thao tác kéo ảnh
                      e.currentTarget.setPointerCapture(e.pointerId);
                      grab.current = i;
                    }}
                    onPointerMove={(e) => {
                      if (grab.current !== i) return;
                      const r = imgBox.current?.getBoundingClientRect();
                      if (!r) return;
                      const nx = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
                      const ny = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
                      if (laGoc) {
                        /* Kéo GÓC thì kéo theo cả hai điểm giữa cạnh kề, giữ
                           nguyên độ cong người dùng đã đặt — nếu để yên, điểm
                           giữa bị bỏ lại giữa đường và cạnh vặn thành hình lạ. */
                        const truoc = quad[i];
                        const dx = nx - truoc[0];
                        const dy = ny - truoc[1];
                        const ke = [(i + 3) % 4, i];      // cạnh trước và cạnh sau góc này
                        setQuad((q) => q.map((p, k) => (k === i ? [nx, ny] : p)) as Pt[]);
                        setMids((m) =>
                          m.map((p, k) =>
                            ke.includes(k) ? [p[0] + dx / 2, p[1] + dy / 2] : p,
                          ) as Pt[],
                        );
                      } else {
                        /* ĐIỂM GIỮA CẠNH: chỉ cho đi VUÔNG GÓC với cạnh.
                           Trước đây thả tự do cả hai chiều, mà trượt DỌC theo
                           cạnh thì không phải là uốn cong — nó kéo lệch tham số
                           của đường cong, làm cả trang vặn đi, và muốn trả về
                           thẳng thì phải rà đúng một điểm nên gần như không
                           sửa lại được. Chiếu điểm thả lên đường vuông góc đi
                           qua trung điểm hai góc: kéo ra là cong, kéo về là
                           thẳng, chỉ còn MỘT chiều nên tay làm là được ngay.

                           Tính trong toạ độ PIXEL (nhân với bề rộng/cao khung)
                           rồi mới đổi lại về 0..1 — khung ảnh không vuông, làm
                           thẳng trên toạ độ 0..1 thì "vuông góc" không còn
                           vuông trên màn hình và tay kéo thấy trượt. */
                        const c = i - 4;
                        const a = quad[c];
                        const b = quad[(c + 1) % 4];
                        const ax = a[0] * r.width, ay = a[1] * r.height;
                        const bx = b[0] * r.width, by = b[1] * r.height;
                        const gx = (ax + bx) / 2, gy = (ay + by) / 2;
                        const dai = Math.hypot(bx - ax, by - ay) || 1;
                        const px = -(by - ay) / dai, py = (bx - ax) / dai;
                        const t =
                          (e.clientX - r.left - gx) * px + (e.clientY - r.top - gy) * py;
                        const kep = (v: number) => Math.max(0, Math.min(1, v));
                        setMids((m) =>
                          m.map((p, k) =>
                            k === c
                              ? [kep((gx + t * px) / r.width), kep((gy + t * py) / r.height)]
                              : p,
                          ) as Pt[],
                        );
                      }
                    }}
                    onPointerUp={() => (grab.current = null)}
                    onPointerCancel={() => (grab.current = null)}
                    /* Bấm đúp vào điểm giữa = trả CẠNH ĐÓ về thẳng. Kéo tay về
                       đúng đường thẳng vẫn được, nhưng lỡ uốn quá đà thì bấm
                       đúp là xong, không phải rà. Bấm đúp vào GÓC thì không
                       làm gì — góc không có trạng thái "thẳng" để trả về. */
                    onDoubleClick={() => {
                      if (laGoc) return;
                      const c = i - 4;
                      const a = quad[c];
                      const b = quad[(c + 1) % 4];
                      setMids((m) =>
                        m.map((p, k) =>
                          k === c ? [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] : p,
                        ) as Pt[],
                      );
                    }}
                    aria-label={
                      laGoc ? t.warpCorner(i + 1) : t.warpMid(i - 3)
                    }
                    className={`absolute z-10 -translate-x-1/2 -translate-y-1/2 cursor-grab touch-none border-2 border-white shadow-ply before:absolute before:-inset-1.5 before:content-[''] active:cursor-grabbing max-lg:before:-inset-3 ${
                      laGoc
                        ? "h-5 w-5 rounded-full bg-[var(--mark)]"
                        : "h-4 w-4 rounded-sm bg-[var(--mark)]"
                    }`}
                    style={{ left: `${x * 100}%`, top: `${y * 100}%` }}
                  />
                );
              })}
            </>
          )}

          {cropping && box && (
            <>
              <div
                className="pointer-events-none absolute border-2 border-[var(--mark)]"
                style={{
                  left: `${box.left * 100}%`,
                  top: `${box.top * 100}%`,
                  width: `${(box.right - box.left) * 100}%`,
                  height: `${(box.bottom - box.top) * 100}%`,
                  boxShadow: "0 0 0 9999px rgb(0 0 0 / 0.5)",
                }}
              />
            </>
          )}
        </div>
      </div>

      {/* Hai thanh nắn phối cảnh — chỉ hiện khi đang ở chế độ nắn, vì
          chúng ghi đè 4 góc nên bày ra lúc khác chỉ gây nhầm. */}
      {warping && (
        <div className="grid flex-none grid-cols-[minmax(0,auto)_minmax(0,1fr)_auto] items-center gap-x-3 bg-shell2 px-3 py-1">
          <Slider
            label={t.warpVert}
            value={vert}
            min={-100}
            max={100}
            step={2}
            unit=""
            onChange={(v) => {
              setVert(v);
              const q = quadFromSliders(v, horz);
              setQuad(q);
              setMids(midsOf(q));
            }}
            onReset={() => {
              setVert(0);
              const q = quadFromSliders(0, horz);
              setQuad(q);
              setMids(midsOf(q));
            }}
          />
          <Slider
            label={t.warpHorz}
            value={horz}
            min={-100}
            max={100}
            step={2}
            unit=""
            onChange={(v) => {
              setHorz(v);
              const q = quadFromSliders(vert, v);
              setQuad(q);
              setMids(midsOf(q));
            }}
            onReset={() => {
              setHorz(0);
              const q = quadFromSliders(vert, 0);
              setQuad(q);
              setMids(midsOf(q));
            }}
          />
        </div>
      )}

      {/* Kính lúp dòng đang chọn. Chỗ của nó ỔN ĐỊNH: không phụ thuộc đã chọn dòng hay dải đang tải (RowLoupe giữ chiều cao). */}
      {showLoupe && hasRows && bandsState !== "unavailable" && !stale && !editing && !adjust && (!narrow || pickedIndex != null) && (
        <RowLoupe
          wsId={wsId}
          sheet={sheet}
          rowBands={rowBands}
          bandsState={bandsState}
          index={pickedIndex}
          peekIndex={peek != null && rowBands?.bands[peek] ? peek : null}
          onOpenTable={onOpenTable}
        />
      )}

      {/* Chú thích dưới ảnh. Việc máy đã tự làm lúc nhập ghi ở đây; nút hoàn tác ảnh ở thanh công cụ. */}
      {!narrow && (
      <div className="flex h-9 flex-none items-center gap-3 border-t border-shellrule pl-3 pr-1.5 text-t12 text-shellink2">
        <span className="min-w-0 flex-1 truncate">
          {t.sheetLabel}: <b className="font-bold text-shellink">{sheet.name}</b>
          <span className="tnum ml-2">
            {sheet.width}×{sheet.height}px
          </span>
        </span>
        {autoLabel && (
          /* Hẹp thì ghi chú co trước, tên mặt sổ và cỡ ảnh giữ nguyên */
          <span className="tnum min-w-0 shrink-[99] truncate" title={autoLabel}>
            {autoLabel}
          </span>
        )}
        {/* Nút phóng nằm ở đây chứ không nổi trên ảnh: cột nút nổi che đúng góc dưới của trang sổ, chỗ có dòng cuối */}
        {!editing && (
        <div className="flex flex-none items-center">
          <Tool
            onClick={() => zoomStep(-0.2)}
            title={t.zoomOut}
            icon={<MagnifyingGlassMinus size={16} />}
          />
          <span className="tnum min-w-[3.2em] text-center text-t12 leading-none text-shellink2">
            {Math.round(zoom * 100)}%
          </span>
          <Tool
            onClick={() => zoomStep(0.2)}
            title={t.zoomIn}
            icon={<MagnifyingGlassPlus size={16} />}
          />
          <Tool onClick={vuaKhung} title={t.fitFrame} icon={<CornersOut size={16} />} />
          <Tool
            onClick={toggleMark}
            title={showMark ? t.rowMarkHide : t.rowMarkShow}
            icon={showMark ? <Eye size={16} /> : <EyeSlash size={16} />}
          />
          <Tool
            onClick={toggleLoupe}
            title={t.loupeToggle}
            pressed={showLoupe}
            icon={<Rows size={16} weight={showLoupe ? "fill" : "regular"} />}
          />
        </div>
        )}
      </div>
      )}

      {/* ── Màn hẹp: công cụ dưới ảnh ── */}
      {narrow && adjust && (
        <div role="group" aria-label={t.adjustPanel} className="flex-none border-t border-shellrule bg-shell2 px-4 pb-2.5 pt-3">
          <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2.5">{adjustFields}</div>
          <DoneRow
            onCancel={() => {
              clearPreview();
              setAdjust(false);
            }}
            onApply={() => void applyAdjust()}
            applyDisabled={busy || !dirty}
            cancel={t.toolCancel}
            apply={t.toolApply}
          />
        </div>
      )}
      {narrow && editing && (
        <div className="flex-none border-t border-shellrule bg-shell2 px-4 pb-2.5">
          <DoneRow
            onCancel={() => (cropping ? endCrop(false) : endWarp(false))}
            onApply={() => (cropping ? endCrop(true) : endWarp(true))}
            applyDisabled={busy}
            cancel={t.toolCancel}
            apply={cropping ? t.cropApply : t.warpApply}
          />
        </div>
      )}
      {narrow && !editing && !adjust && (
        <div role="toolbar" aria-label={t.paneImage} className="relative grid flex-none grid-cols-6 border-t border-shellrule bg-shell2">
          <PhoneTool label={t.toolRotL} title={t.rotateLeft} onClick={() => onRotate(-90)} disabled={busy} icon={<ArrowCounterClockwise size={21} aria-hidden />} />
          <PhoneTool label={t.toolRotR} title={t.rotateRight} onClick={() => onRotate(90)} disabled={busy} icon={<ArrowClockwise size={21} aria-hidden />} />
          <PhoneTool label={t.toolCrop} title={t.crop} onClick={startCrop} disabled={busy} icon={<Crop size={21} aria-hidden />} />
          <PhoneTool label={t.toolWarp} title={t.warp} onClick={startWarp} disabled={busy} icon={<Perspective size={21} aria-hidden />} />
          <PhoneTool label={t.toolAdjust} title={t.adjustPanel} onClick={() => setAdjust(true)} disabled={busy} icon={<SlidersHorizontal size={21} aria-hidden />} />
          <PhoneTool label={t.toolMore} title={t.moreTools} onClick={() => setMenu((m) => !m)} expanded={menu} icon={<DotsThree size={21} weight="bold" aria-hidden />} />
          {menu && (
            <>
              <button type="button" className="fixed inset-0 z-20 cursor-default" onClick={() => setMenu(false)} aria-label={t.cancel} />
              <div className="absolute bottom-full right-2 z-30 mb-2 min-w-[240px] rounded-md bg-shell2 py-1.5 shadow-lift">
                {(
                  [
                    { key: "scan", text: t.scanThisPage, icon: <Scan size={18} />, off: scanning || busy, run: onScanThis },
                    { key: "undo", text: t.undo, icon: <ArrowUUpLeft size={18} />, off: busy || !sheet.undo, run: () => (clearPreview(), onUndo()) },
                    { key: "flip", text: t.flip180, icon: <ArrowsClockwise size={18} />, off: busy, run: () => onRotate(180) },
                    { key: "reset", text: t.resetImage, icon: <ImageIcon size={18} />, off: busy || untouched, run: () => (clearPreview(), onReset()) },
                    { key: "mark", text: showMark ? t.rowMarkHide : t.rowMarkShow, icon: showMark ? <EyeSlash size={18} /> : <Eye size={18} />, off: !hasRows, run: toggleMark },
                  ] as const
                ).map((m) => (
                  <MenuItem
                    key={m.key}
                    icon={m.icon}
                    disabled={m.off}
                    onClick={() => {
                      m.run();
                      setMenu(false);
                    }}
                  >
                    {m.text}
                  </MenuItem>
                ))}
                <span className="my-1 block h-px bg-shellrule" />
                <MenuItem
                  icon={<Trash size={18} />}
                  danger
                  disabled={busy}
                  onClick={() => {
                    onDelete();
                    setMenu(false);
                  }}
                >
                  {t.deleteSheet}
                </MenuItem>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
