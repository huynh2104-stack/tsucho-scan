"use client";

/**
 * Tờ sửa MỘT dòng trên điện thoại, trượt lên từ đáy: ảnh phóng to của đúng dòng đó, phép tính số dư (khi dòng còn nghi),
 * rồi các ô để sửa. Dùng lại nguyên `RowCard` của «Soát nhanh», nên hai chỗ luôn sửa và giải thích giống nhau.
 */

import { useEffect, useMemo, useRef } from "react";

import { RowCard } from "@/components/QuickReview";
import { CaretLeft, CaretRight, ImageIcon, Plus, Stamp, Trash, X } from "@/components/ui/icons";
import type { EditField, ResultStore, RowBands, Sheet } from "@/lib/api";
import type { DictField } from "@/lib/corrections";
import { useCorrections } from "@/lib/corrections-provider";
import { useT } from "@/lib/i18n";
import { calcOf, flattenRows, sheetRowIndex, type RowRef } from "@/lib/quickreview";
import { analyzeRows, balanceBefore, explainOpen, parseYen, suggestFixes, type Fix } from "@/lib/review";

const same = (a: RowRef, b: RowRef) => a.sheet === b.sheet && a.block === b.block && a.row === b.row;

export default function RowSheet({
  wsId,
  sheets,
  store,
  bands,
  bandsSheet,
  bandsState,
  at,
  onMove,
  onEdit,
  onFix,
  onAcceptSug,
  onConfirm,
  onDelete,
  onAdd,
  onShowImage,
  onClose,
}: {
  wsId: string;
  sheets: Sheet[];
  store: ResultStore;
  /** Dải ảnh của mặt sổ đang xem, và mặt mà nó thuộc về (xem QuickReview). */
  bands: RowBands | null;
  bandsSheet: string | null;
  bandsState: "loading" | "unavailable" | "ready";
  at: RowRef;
  /** Sang dòng trên / dưới: trang đổi cả dòng đang chọn lẫn mặt đang xem. */
  onMove: (ref: RowRef) => void;
  onEdit: (ref: RowRef, field: EditField, value: string | number | null) => void;
  onFix: (ref: RowRef, fix: Fix) => void;
  onAcceptSug: (ref: RowRef, field: DictField, right: string) => void;
  /** Đóng / gỡ dấu «đã soát». */
  onConfirm: (ref: RowRef) => void;
  onDelete: (ref: RowRef) => void;
  onAdd: (ref: RowRef) => void;
  onShowImage: () => void;
  onClose: () => void;
}) {
  const { t, lang } = useT();
  const { suggest } = useCorrections();
  const panel = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);

  const rows = useMemo(() => flattenRows(sheets.map((s) => s.id), store), [sheets, store]);
  const idx = rows.findIndex((r) => same(r.ref, at));
  const row = idx >= 0 ? rows[idx] : null;
  const sheet = sheets.find((s) => s.id === at.sheet);
  const block = store[at.sheet]?.blocks[at.block];
  const tx = block?.rows[at.row];
  const info = block && tx ? analyzeRows(block.rows)[at.row] : null;

  // Dòng biến mất (xoá, quét lại) thì tờ sửa không còn gì để chỉ vào
  const gone = !row || !sheet || !block || !tx || !info;
  useEffect(() => {
    if (gone) onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gone]);
  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
  }, []);
  const key = row?.key;
  useEffect(() => {
    body.current?.scrollTo(0, 0);
  }, [key]);

  if (gone) return null;

  const need = info.need;
  const confirmed = info.state === "confirmed";
  const step = (d: 1 | -1) => rows[idx + d] && onMove(rows[idx + d].ref);
  const text = (field: EditField) => (v: string) => onEdit(at, field, v || null);
  const num = (field: EditField) => (v: string) => {
    const r = parseYen(v);
    if (!r.ok) return false;
    onEdit(at, field, r.value);
  };

  return (
    <div className="dlg-scrim !items-end !p-0" role="presentation" onClick={onClose}>
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="row-sheet-title"
        data-testid="row-sheet"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.stopPropagation();
          onClose();
        }}
        className="dlg !max-h-[94dvh] !rounded-b-none outline-none"
      >
        <header className="flex h-14 flex-none items-center gap-1 border-b border-rule2 pl-4 pr-1.5">
          <h2 id="row-sheet-title" className="min-w-0 flex-1 leading-tight">
            <span className="block truncate font-disp text-t18 font-semibold">{t.rowEditTitle}</span>
            <span className="tnum block truncate text-t12 font-normal text-ink2">
              {sheet.name} · {String(at.row + 1).padStart(2, "0")}/{block.rows.length}
            </span>
          </h2>
          <button type="button" onClick={() => step(-1)} disabled={idx <= 0} aria-label={t.rowEditPrev} className="btn btn-ghost btn-icon !h-11 !w-11 flex-none">
            <CaretLeft size={20} className="rotate-90" aria-hidden />
          </button>
          <button type="button" onClick={() => step(1)} disabled={idx >= rows.length - 1} aria-label={t.rowEditNext} className="btn btn-ghost btn-icon !h-11 !w-11 flex-none">
            <CaretRight size={20} className="rotate-90" aria-hidden />
          </button>
          <button type="button" onClick={onClose} aria-label={t.toastClose} className="btn btn-ghost btn-icon !h-11 !w-11 flex-none">
            <X size={20} aria-hidden />
          </button>
        </header>

        <div ref={body} className="thin-scroll min-h-0 flex-1 overflow-y-auto px-4 pb-4 pt-3">
          <RowCard
            key={key}
            rowKey={key ?? ""}
            wsId={wsId}
            sheet={sheet}
            bands={bandsSheet === at.sheet ? bands : null}
            bandsState={bandsSheet === at.sheet ? bandsState : "loading"}
            stripIndex={sheetRowIndex(store, at)}
            tx={tx}
            flagged={need ? row.field : null}
            explain={need ? explainOpen(tx, info, lang) : []}
            fixes={need ? suggestFixes(block.rows, at.row) : []}
            calc={need ? calcOf(tx, balanceBefore(block.rows)[at.row]) : null}
            sugKind={tx.is_note ? null : suggest("kind", tx.kind)}
            sugDesc={tx.is_note ? null : suggest("description", tx.description)}
            t={t}
            text={text}
            num={num}
            onSug={(field, right) => onAcceptSug(at, field, right)}
            onFix={(fix) => onFix(at, fix)}
          />
          <div className="mt-4 flex flex-wrap gap-2 border-t border-rule2 pt-3">
            <button type="button" onClick={onShowImage} className="btn btn-quiet min-h-11">
              <ImageIcon size={17} aria-hidden />
              {t.rowOnImage}
            </button>
            <button type="button" onClick={() => onAdd(at)} className="btn btn-quiet min-h-11">
              <Plus size={17} aria-hidden />
              {t.addRow}
            </button>
            <button type="button" onClick={() => onDelete(at)} className="btn btn-ghost min-h-11 !text-danger">
              <Trash size={17} aria-hidden />
              {t.deleteRow}
            </button>
          </div>
        </div>

        <footer className="flex flex-none gap-2 border-t border-rule bg-card px-4 pb-[calc(10px+env(safe-area-inset-bottom))] pt-2.5">
          {tx.is_note ? (
            <button type="button" onClick={onClose} className="btn btn-ink btn-lg min-h-12 flex-1">
              {t.toastClose}
            </button>
          ) : confirmed ? (
            <>
              <button type="button" onClick={() => onConfirm(at)} className="btn btn-quiet btn-lg min-h-12 flex-1">
                {t.rowUnconfirmTitle}
              </button>
              <button type="button" onClick={onClose} className="btn btn-ink btn-lg min-h-12 flex-1">
                {t.toastClose}
              </button>
            </>
          ) : (
            <button
              type="button"
              data-testid="row-sheet-confirm"
              onClick={() => {
                onConfirm(at);
                onClose();
              }}
              className="btn btn-seal btn-lg min-h-12 flex-1"
            >
              <Stamp size={19} weight="fill" aria-hidden />
              {t.rowConfirm}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
