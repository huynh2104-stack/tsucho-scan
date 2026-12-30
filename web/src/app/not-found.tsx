"use client";

/** Trang không có: một trang sổ trống có con dấu, và hai lối về. Không dựng gì cần đăng nhập, vì người lạc vào có thể là khách. */

import Link from "next/link";

import Seal from "@/components/ui/Seal";
import { useT } from "@/lib/i18n";

export default function NotFound() {
  const { t } = useT();
  return (
    <div className="thin-scroll flex min-h-0 flex-1 overflow-y-auto bg-page px-5 py-8">
      <div data-testid="not-found" className="m-auto w-full max-w-[460px] bg-card shadow-ply">
        <div aria-hidden className="h-10 border-b-[3px] border-double border-form bg-head" />
        <div className="relative px-6 pb-7 pt-7">
          <Seal size={64} glyph="無" className="absolute -top-6 right-6 bg-card rounded-full" />
          <h1 className="pr-20 font-disp text-t24 font-semibold leading-snug [text-wrap:balance]">{t.nfTitle}</h1>
          <p className="mt-3 text-t14 leading-[1.8] text-ink2 [word-break:auto-phrase]">{t.nfBody}</p>
          <div className="mt-6 flex flex-wrap gap-2.5">
            <Link href="/" className="btn btn-primary btn-lg min-h-11 no-underline max-sm:flex-1">
              {t.nfHome}
            </Link>
            <Link href="/cases/" className="btn btn-quiet btn-lg min-h-11 no-underline max-sm:flex-1">
              {t.nfCases}
            </Link>
          </div>
        </div>
        <div aria-hidden className="flex h-24 flex-col">
          {[0, 1, 2].map((i) => (
            <span key={i} className="flex-1 border-t border-formrule" />
          ))}
        </div>
      </div>
    </div>
  );
}
