"use client";

/**
 * Sổ trên điện thoại: mỗi giao dịch HAI HÀNG CHỮ, đọc dọc như cuốn sổ thật, thay cho bảng 11 cột phải kéo ngang.
 *
 *   ●  摘要                         −1,100
 *   │  2025-04-12 · 区分            12,345
 *
 * Chạm một dòng là mở tờ sửa (`RowSheet`) có ảnh phóng to của đúng dòng đó. Gõ thẳng vào ô bảng bằng ngón tay vừa khó
 * trúng vừa bị bàn phím che, nên ở đây không có ô nhập nào.
 * Màu giữ đúng nghĩa của bảng và của file Excel: nền vàng = cần soát, nền xanh = máy tự sửa, con dấu = người đã xác nhận.
 */

import { memo } from "react";

import Seal from "@/components/ui/Seal";
import { MagicWand, PencilSimple, Plus, Warning } from "@/components/ui/icons";
import type { Tx } from "@/lib/api";
import type { Dict, Lang } from "@/lib/i18n";
import type { RowRef } from "@/lib/quickreview";
import { explainOpen, explainReason, parseReasons, type RowInfo } from "@/lib/review";

const yen = (v: number | null | undefined) => (v == null ? "" : v.toLocaleString("en-US"));

/** Mắt xích của một dòng. Dòng không in số dư (検算 ―) chưa chứng minh được gì nên chỉ là vạch ngang, không phải mắt khép kín. */
export function chainLink(info: RowInfo, first: boolean, last: boolean): string {
  if (info.state === "note") return "note";
  if (info.state === "confirmed") return "sealed";
  if (info.need) return "open";
  if (first) return "first";
  if (last) return "last";
  return info.chk === "OK" ? "ok" : "note";
}

const PhoneRow = memo(function PhoneRow({
  tx,
  info,
  ref_,
  first,
  last,
  gap,
  dim,
  sel,
  t,
  lang,
  onOpen,
}: {
  tx: Tx;
  info: RowInfo;
  ref_: RowRef;
  first: boolean;
  last: boolean;
  gap: boolean;
  dim: boolean;
  sel: boolean;
  t: Dict;
  lang: Lang;
  onOpen: (ref: RowRef) => void;
}) {
  const { state } = info;
  const flag = state === "review";
  const fixed = state === "fixed";
  const why = flag
    ? explainOpen(tx, info, lang).join(" · ")
    : fixed
      ? parseReasons(tx.reason)
          .map((r) => explainReason(r, lang))
          .join(" · ")
      : "";
  // Nhiều dòng của sổ thật không in 摘要 (chỉ có 区分 như 給与, CDカード): lấy 区分 làm tên dòng, đừng để «(trống)» đứng đầu
  const title = tx.description || tx.kind;
  const out = tx.amount_out;
  const inn = tx.amount_in;
  return (
    <li
      data-row={`${ref_.sheet}:${ref_.block}:${ref_.row}`}
      data-state={state}
      className={`relative border-b border-formrule ${flag ? "bg-warnbg" : fixed ? "bg-okbg" : "bg-card"} ${dim ? "opacity-25" : ""}`}
    >
      <span
        aria-hidden
        className="chain !absolute inset-y-0 left-2 w-5 !p-0"
        data-link={chainLink(info, first, last)}
        data-end={first ? "first" : last ? "last" : undefined}
        data-gap={gap ? "" : undefined}
      >
        {state === "confirmed" && (
          <span className="absolute left-0 top-1/2 z-[1] -translate-y-1/2 rounded-full bg-card">
            <Seal size={20} />
          </span>
        )}
      </span>
      <button
        type="button"
        onClick={() => onOpen(ref_)}
        aria-haspopup="dialog"
        className={`grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-0.5 py-2.5 pl-9 pr-4 text-left active:bg-ink/5 ${
          sel ? "shadow-[inset_0_0_0_1.5px_var(--ink)]" : ""
        }`}
      >
        <span className={`truncate text-t15 ${info.state === "note" ? "text-ink2" : "font-bold text-ink"}`}>{title || t.emptyValue}</span>
        <span className={`num text-right text-t16 font-bold ${out != null ? "text-outink" : inn != null ? "text-inink" : "text-ink3"}`}>
          {out != null ? `−${yen(out)}` : inn != null ? `+${yen(inn)}` : ""}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-t13 text-ink2">
          <span className="num flex-none">{tx.date ?? tx.date_raw ?? t.emptyValue}</span>
          {tx.kind && tx.description && <span className="min-w-0 truncate">{tx.kind}</span>}
          {state === "edited" && <PencilSimple size={13} className="flex-none text-ink3" aria-label={t.rowEdited} />}
        </span>
        <span className="num text-right text-t13 text-ink2">{yen(tx.balance)}</span>
        {why && (
          <span className={`col-span-2 mt-0.5 flex items-start gap-1.5 text-t12 leading-[1.5] ${flag ? "text-warnink" : "text-okink"}`}>
            {flag ? <Warning size={14} className="mt-px flex-none" /> : <MagicWand size={14} className="mt-px flex-none" />}
            <span className="line-clamp-2 min-w-0">{why}</span>
          </span>
        )}
      </button>
    </li>
  );
});

export default function PhoneLedger({
  rows,
  infos,
  refs,
  matches,
  filtering,
  selectedRow,
  totals,
  hint,
  t,
  lang,
  onOpen,
  onAdd,
  onAutoBalance,
}: {
  rows: Tx[];
  infos: RowInfo[];
  refs: RowRef[];
  matches: (tx: Tx) => boolean;
  filtering: boolean;
  selectedRow: number | null;
  totals: { out: number; inn: number; last: number | null };
  /** Câu «chạm vào một dòng để…», chỉ ở khối đầu tiên. */
  hint: boolean;
  t: Dict;
  lang: Lang;
  onOpen: (ref: RowRef) => void;
  onAdd: () => void;
  onAutoBalance: () => void;
}) {
  const plain = (s: string) => s.replace(/[:：]\s*$/, "");
  return (
    <div className="border-t-[3px] border-double border-form">
      {hint && <p className="border-b border-formrule bg-head px-4 py-1.5 text-t12 text-headink">{t.ledgerTapHint}</p>}
      <ol>
        {rows.map((tx, i) => (
          <PhoneRow
            key={`${refs[i].sheet}-${refs[i].block}-${refs[i].row}`}
            tx={tx}
            info={infos[i]}
            ref_={refs[i]}
            first={i === 0}
            last={i === rows.length - 1}
            gap={i + 1 < rows.length && infos[i + 1].need}
            dim={filtering && !matches(tx)}
            sel={selectedRow === i}
            t={t}
            lang={lang}
            onOpen={onOpen}
          />
        ))}
      </ol>
      <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 border-t-[3px] border-double border-form px-4 pb-2 pl-9 pt-3 text-t13">
        <dt className="text-ink2">{plain(t.totalOut)}</dt>
        <dd className="num text-right font-bold text-outink">{yen(totals.out)}</dd>
        <dt className="text-ink2">{plain(t.totalIn)}</dt>
        <dd className="num text-right font-bold text-inink">{yen(totals.inn)}</dd>
        {totals.last != null && (
          <>
            <dt className="text-ink2">{plain(t.lastBalance)}</dt>
            <dd className="num text-right font-bold">{yen(totals.last)}</dd>
          </>
        )}
      </dl>
      <div className="flex flex-wrap gap-2 px-4 pb-5 pl-9 pt-1">
        <button type="button" onClick={onAdd} className="btn btn-quiet min-h-11">
          <Plus size={16} aria-hidden />
          {t.addRow}
        </button>
        <button type="button" onClick={onAutoBalance} title={t.autoBalanceHint} className="btn btn-ghost min-h-11">
          {t.autoBalance}
        </button>
      </div>
    </div>
  );
}
