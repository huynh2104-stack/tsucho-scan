"use client";

/**
 * Thanh trạng thái cuối màn hình, đọc như thanh dưới của Excel: bên trái là số đếm của cả hồ sơ, bên phải là giới hạn
 * của công cụ. Câu giới hạn KHÔNG BAO GIỜ được giấu (WEB_PLAN §7.4-5): hẹp thì cắt và để đủ chữ trong `title`.
 */

import { useState } from "react";

import { CaretDown } from "@/components/ui/icons";
import { useT } from "@/lib/i18n";

export default function StatusBar({ pages, rows }: { pages: number; rows: number }) {
  const { t } = useT();
  return (
    <footer className="flex h-7 flex-none items-center gap-x-4 border-t border-rule bg-page px-3.5 text-t12 leading-snug text-ink2 max-lg:hidden">
      <div className="flex flex-none items-center gap-3 whitespace-nowrap">
        <span className="tnum">{t.totalSheets(pages)}</span>
        {rows > 0 && <span className="tnum">{t.statusRows(rows)}</span>}
      </div>
      <p title={t.caveat} className="min-w-0 flex-1 truncate text-right">
        {t.caveat}
      </p>
    </footer>
  );
}

/** Màn hẹp: cùng câu giới hạn đó, một dòng ngay dưới bảng; chạm vào thì mở đủ chữ. Chỉ nằm ở khung kết quả vì đó là
 *  chỗ người dùng đang tin vào con số — ở khung danh sách và khung ảnh nó chỉ chiếm chỗ. */
export function CaveatLine() {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      data-testid="caveat"
      aria-expanded={open}
      aria-label={open ? undefined : t.caveatMore}
      onClick={() => setOpen((v) => !v)}
      className="flex w-full flex-none items-start gap-2 border-t border-rule2 bg-card px-4 py-2 text-left text-t12 leading-[1.55] text-ink2 lg:hidden"
    >
      <span className={`min-w-0 flex-1 ${open ? "" : "truncate"}`}>{open ? t.caveat : t.caveatShort}</span>
      <CaretDown size={12} aria-hidden className={`mt-[calc(4px*var(--fs))] flex-none transition-transform duration-150 motion-reduce:transition-none ${open ? "rotate-180" : ""}`} />
    </button>
  );
}
