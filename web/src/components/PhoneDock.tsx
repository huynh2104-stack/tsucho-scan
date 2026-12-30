"use client";

/**
 * Đáy màn hình hẹp (dưới 1024px): thanh «việc kế tiếp» + ba thẻ chuyển khung.
 *
 * Bàn làm việc có ba khung mà điện thoại chỉ hiện được một, nên người dùng từng phải tự nhớ «quét xong thì sang thẻ nào,
 * bấm nút nào». Thanh này luôn ở cùng một chỗ, dưới ngón cái, và chỉ nói MỘT việc: quét → soát → xuất. Trạng thái do
 * page.tsx tính; ở đây chỉ vẽ.
 */

import { ArrowRight, DownloadSimple, Files, ImageIcon, Rows, Scan, Stamp } from "@/components/ui/icons";
import { useT } from "@/lib/i18n";

export type Pane = "list" | "image" | "result";

export type NextStep =
  | { kind: "scanning"; done: number; total: number; stopping: boolean; canStop: boolean; note: string | null; onStop: () => void }
  | { kind: "scan"; n: number; note: string | null; onGo: () => void }
  | { kind: "review"; n: number; onGo: () => void }
  | { kind: "export"; onGo: () => void }
  | null;

function NextBar({ step }: { step: Exclude<NextStep, null> }) {
  const { t } = useT();
  if (step.kind === "scanning") {
    const pct = step.total > 0 ? Math.round((step.done / step.total) * 100) : 0;
    return (
      <div className="flex items-center gap-3" data-tour="scan">
        <div className="min-w-0 flex-1" role="status">
          <p className="tnum truncate text-t14 font-bold">{step.total > 0 ? t.nextScanning(step.done, step.total) : t.scanning}</p>
          {step.note && <p className="truncate text-t12 text-ink2">{step.note}</p>}
          <span aria-hidden className="mt-1.5 block h-1 overflow-hidden rounded-full bg-card3">
            <span
              className={`block h-full bg-form transition-[width] duration-300 ease-out motion-reduce:transition-none ${pct === 0 ? "animate-pulse motion-reduce:animate-none" : ""}`}
              style={{ width: `${Math.max(pct, 6)}%` }}
            />
          </span>
        </div>
        {step.canStop && (
          <button type="button" data-testid="scan-stop" onClick={step.onStop} disabled={step.stopping} className="btn btn-quiet min-h-12 flex-none px-4">
            {t.scanStop}
          </button>
        )}
      </div>
    );
  }
  const [icon, label] =
    step.kind === "scan"
      ? [<Scan key="i" size={20} aria-hidden />, t.nextScan(step.n)]
      : step.kind === "review"
        ? [<Stamp key="i" size={20} weight="fill" aria-hidden />, t.nextReview(step.n)]
        : [<DownloadSimple key="i" size={20} aria-hidden />, t.nextExport];
  return (
    <>
      <button
        type="button"
        data-tour={step.kind === "scan" ? "scan" : undefined}
        data-next={step.kind}
        data-testid={step.kind === "review" ? "quick-start" : undefined}
        onClick={step.onGo}
        className="btn btn-primary btn-lg tnum min-h-[50px] w-full justify-between px-4 text-t16"
      >
        <span className="flex min-w-0 items-center gap-2.5">
          {icon}
          <span className="truncate">{label}</span>
        </span>
        <ArrowRight size={18} aria-hidden className="flex-none" />
      </button>
      {step.kind === "scan" && step.note && (
        <p data-testid="scan-hint" className="mt-1 truncate text-center text-t12 text-ink2">
          {step.note}
        </p>
      )}
    </>
  );
}

export default function PhoneDock({
  pane,
  onPane,
  sheets,
  need,
  tabs,
  step,
}: {
  pane: Pane;
  onPane: (p: Pane) => void;
  sheets: number;
  /** Số dòng còn cần soát của cả hồ sơ — hiện ngay trên thẻ bảng. */
  need: number;
  /** Màn đầu tiên chưa có mặt sổ nào thì ba thẻ chưa dẫn đi đâu cả: ẩn. */
  tabs: boolean;
  step: NextStep;
}) {
  const { t } = useT();
  const items = [
    { id: "list", label: t.paneSheets, icon: Files },
    { id: "image", label: t.paneImage, icon: ImageIcon },
    { id: "result", label: t.paneResult, icon: Rows },
  ] as const;
  return (
    <div className="flex-none border-t border-rule bg-card pb-[env(safe-area-inset-bottom)] lg:hidden">
      {step && <div data-tour="next" className="px-3 pb-1.5 pt-2.5">{<NextBar step={step} />}</div>}
      {tabs && (
        <nav data-tour="panes" className="flex" aria-label={t.panesLabel}>
          {items.map(({ id, label, icon: Icon }) => {
            const on = pane === id;
            return (
              <button
                key={id}
                type="button"
                data-pane-tab={id}
                onClick={() => onPane(id)}
                aria-current={on ? "page" : undefined}
                className={`relative flex h-14 flex-1 flex-col items-center justify-center gap-0.5 text-t12 transition-colors duration-100 active:bg-card2 ${
                  on ? "font-bold text-ink" : "text-ink3"
                }`}
              >
                <span className="relative">
                  <Icon size={23} weight={on ? "fill" : "regular"} aria-hidden />
                  {id === "list" && sheets > 0 && (
                    <span className="tnum absolute -right-3.5 -top-1 text-t12 font-normal leading-none text-ink3">{sheets}</span>
                  )}
                  {id === "result" && need > 0 && (
                    <span className="tnum absolute -right-4 -top-1.5 min-w-[18px] rounded-full bg-warnbg px-1 text-center text-t12 font-bold leading-[18px] text-warnink ring-1 ring-warnedge">
                      {need}
                    </span>
                  )}
                </span>
                {label}
              </button>
            );
          })}
        </nav>
      )}
    </div>
  );
}
