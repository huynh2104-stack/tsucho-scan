"use client";

/**
 * Các lối thêm sổ, dùng chung MỘT ô chọn file (E2E tìm `input[type=file]` phải ra đúng một phần tử):
 *   • `DropZone`: hàng nút ở đầu cột trang, lúc nào cũng thêm được, kể cả khi đang xem kết quả. Màn hẹp có thêm nút
 *     chụp: phần lớn người dùng điện thoại cầm sẵn cuốn sổ trên tay chứ không có file.
 *   • `BenchDrop`: lần đầu chưa có mặt sổ nào, mặt bàn vẽ một cuốn sổ mở trong khung ngắm — vừa là lời mời, vừa chỉ
 *     cách chụp (trọn hai trang, bốn góc nằm trong khung).
 */

import type { RefObject } from "react";
import { useT } from "@/lib/i18n";
import { useNarrow } from "@/lib/media";
import { BookOpen, Camera, UploadSimple } from "@/components/ui/icons";

const ACCEPT = ".jpg,.jpeg,.png,.webp,.pdf";

/** Mở ô chọn file. `camera`: vào thẳng máy ảnh sau. Đặt lại thuộc tính mỗi lần mở, vì cả hai lối dùng chung một ô. */
export function openPicker(el: HTMLInputElement | null, camera = false) {
  if (!el) return;
  if (camera) {
    el.accept = "image/jpeg";              // iPhone tự đổi HEIC sang JPEG khi trang chỉ nhận JPEG
    el.setAttribute("capture", "environment");
  } else {
    el.accept = ACCEPT;
    el.removeAttribute("capture");
  }
  el.click();
}

export default function DropZone({
  busy,
  onFiles,
  inputRef,
}: {
  busy: boolean;
  onFiles: (files: File[]) => void;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const { t } = useT();

  return (
    <>
      <div className="flex w-full gap-2">
        <button
          type="button"
          onClick={() => openPicker(inputRef.current, true)}
          disabled={busy}
          className="btn btn-quiet min-h-11 flex-1 font-bold lg:hidden"
        >
          <Camera size={20} aria-hidden />
          {t.takePhoto}
        </button>
        <button
          type="button"
          onClick={() => openPicker(inputRef.current)}
          disabled={busy}
          title={`${t.dropTitle}\n${t.dropHint}`}
          className="btn btn-quiet min-h-[calc(34px*var(--fs))] flex-1 font-bold max-lg:min-h-11"
        >
          <UploadSimple size={17} aria-hidden />
          {t.addFiles}
        </button>
      </div>

      <input
        ref={inputRef}
        type="file"
        multiple
        accept={ACCEPT}
        className="hidden"
        onChange={(e) => {
          onFiles(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
    </>
  );
}

/** Cuốn sổ mở nằm trong khung ngắm: bốn góc ngắm = «chụp trọn», một dòng vàng có con dấu = việc app làm. Vẽ bằng đúng bốn
 *  loại mực của app nên đổi chủ đề là đổi theo. */
function BookInFrame({ className = "" }: { className?: string }) {
  const rows = [58, 72, 86, 100, 114, 128, 142];
  const mark = "M0 14V0H14";
  return (
    <svg viewBox="0 0 320 196" aria-hidden className={className}>
      <g fill="none" stroke="var(--shell-ink)" strokeWidth="2">
        <path d={mark} transform="translate(5 5)" />
        <path d={mark} transform="translate(315 5) rotate(90)" />
        <path d={mark} transform="translate(315 191) rotate(180)" />
        <path d={mark} transform="translate(5 191) rotate(270)" />
      </g>
      <g transform="rotate(-1.4 160 98)">
        <rect x="33" y="27" width="258" height="146" rx="3" fill="var(--ink)" opacity="0.1" />
        <rect x="30" y="24" width="130" height="146" rx="3" fill="var(--card)" stroke="var(--rule)" />
        <rect x="160" y="24" width="130" height="146" rx="3" fill="var(--card)" stroke="var(--rule)" />
        {/* chỗ gáy sổ gập */}
        <rect x="151" y="24" width="9" height="146" fill="var(--ink)" opacity="0.045" />
        <path d="M160 24V170" stroke="var(--form-line)" />
        {[38, 168].map((x, page) => (
          <g key={x} transform={`translate(${x} 0)`}>
            <path d="M0 35H114M0 38H114" stroke="var(--form)" strokeWidth="0.8" />
            <rect y="38.5" width="114" height="10" fill="var(--head)" />
            <path d="M0 48.5H114" stroke="var(--form)" strokeWidth="0.8" />
            <path d="M22 38V156M58 38V156M86 38V156" stroke="var(--form-rule)" strokeWidth="0.8" />
            {page === 1 && <rect y="86.4" width="114" height="13.2" fill="var(--warn-bg)" />}
            {rows.map((y, i) => (
              <g key={y}>
                <path d={`M0 ${y + 13.6}H114`} stroke="var(--form-rule)" strokeWidth="0.8" />
                <g fill="var(--ink)" opacity="0.72">
                  <rect x="3" y={y + 5} width="15" height="3" rx="0.6" />
                  <rect x="26" y={y + 5} width={[24, 17, 27, 20, 25, 15, 22][(i + page * 3) % 7]} height="3" rx="0.6" />
                  {(i + page) % 3 === 0 ? (
                    <rect x="66" y={y + 5} width="17" height="3" rx="0.6" />
                  ) : (
                    <rect x="68" y={y + 5} width="15" height="3" rx="0.6" fill="var(--out-ink)" />
                  )}
                  <rect x="91" y={y + 5} width="20" height="3" rx="0.6" />
                </g>
              </g>
            ))}
          </g>
        ))}
        <g transform="translate(291 93) rotate(-9)">
          <circle r="11" fill="var(--card)" stroke="var(--shu)" strokeWidth="1.8" />
          <text textAnchor="middle" dominantBaseline="central" fontSize="13" fill="var(--shu)" style={{ fontFamily: "var(--font-seal), var(--font-ui), serif" }}>
            検
          </text>
        </g>
      </g>
    </svg>
  );
}

export function BenchDrop({
  busy,
  onPick,
  onSample,
}: {
  busy: boolean;
  onPick: (camera?: boolean) => void;
  onSample: () => void;
}) {
  const narrow = useNarrow();
  const { t } = useT();

  return (
    /* Canh giữa bằng m-auto chứ không justify-center: màn thấp mà cuộn thì justify-center cắt mất phần đầu */
    <div className="thin-scroll flex h-full overflow-y-auto px-5 py-6 lg:p-8">
      <div className="m-auto flex w-full max-w-[460px] flex-col">
        <BookInFrame className="w-full max-lg:mx-auto max-lg:max-w-[340px]" />
        <h1 className="mt-6 font-disp text-t24 font-semibold leading-snug text-shellink [text-wrap:balance] [word-break:auto-phrase]">{t.startTitle}</h1>
        <p className="mt-2 text-t14 leading-[1.75] text-shellink2 [word-break:auto-phrase]">{t.startBody}</p>

        {/* Màn hẹp: khung danh sách trang (nơi có vùng thả file) đang ẩn nên hướng dẫn chỉ vào đây */}
        <div data-tour={narrow ? "drop" : undefined} className="mt-5 flex flex-col gap-2.5 lg:flex-row lg:flex-wrap">
          <button type="button" onClick={() => onPick(true)} className="btn btn-primary btn-lg min-h-[52px] text-t16 lg:hidden">
            <Camera size={22} aria-hidden />
            {t.takePhoto}
          </button>
          <button type="button" onClick={() => onPick()} className="btn btn-quiet btn-lg max-lg:min-h-12 lg:hidden">
            <UploadSimple size={18} aria-hidden />
            {t.chooseFile}
          </button>
          <button type="button" onClick={() => onPick()} className="btn btn-primary btn-lg max-lg:hidden">
            <UploadSimple size={18} aria-hidden />
            {t.chooseFile}
          </button>
          <button type="button" onClick={onSample} disabled={busy} className="btn btn-quiet btn-lg max-lg:min-h-12">
            <BookOpen size={18} aria-hidden />
            {t.trySample}
          </button>
        </div>
        <p className="mt-3 text-t12 leading-[1.7] text-shellink2">
          <span className="max-lg:hidden">{t.benchDropNote} </span>
          {t.trySample}: {t.trySampleNote}
        </p>
      </div>
    </div>
  );
}
