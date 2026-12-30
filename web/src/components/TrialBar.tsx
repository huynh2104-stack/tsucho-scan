"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { fetchAuthMethods, fetchMe } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useT } from "@/lib/i18n";

/** Dải mảnh dưới thanh trên cho tài khoản «お試し». Chỉ nhắc, không chặn chức năng nào. */
export default function TrialBar() {
  const { t } = useT();
  const { user } = useAuth();
  const [days, setDays] = useState(7);
  // Số trang còn lại hôm nay: hỏi lại /me (đối tượng user sau «một chạm» lấy từ câu trả lời tạo tài khoản, không có
  // quota) — mỗi lần quay lại tab cũng hỏi lại để số giảm đúng sau khi quét.
  const [left, setLeft] = useState<number | null | undefined>(undefined);
  const isTrial = user?.kind === "trial";
  const uid = user?.id;
  useEffect(() => {
    if (!isTrial) return;
    let con = true;
    fetchAuthMethods()
      .then((m) => con && setDays(m.trial_keep_days ?? 7))
      .catch(() => {});
    const hoi = () =>
      fetchMe()
        .then((m) => con && setLeft(m.quota?.left ?? null))
        .catch(() => {});
    void hoi();
    const onFocus = () => void hoi();
    window.addEventListener("focus", onFocus);
    window.addEventListener("tsucho:quota", onFocus);      // vừa quét xong (page.tsx)
    return () => {
      con = false;
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("tsucho:quota", onFocus);
    };
  }, [isTrial, uid]);
  if (!user || user.kind !== "trial") return null;
  const conLai = left !== undefined ? left : user.quota?.left;
  return (
    <div
      data-testid="trial-bar"
      className="flex flex-none items-center justify-between gap-x-4 border-b border-rule bg-page px-4 py-1 text-t12 leading-[1.6] text-ink2 max-sm:px-3 sm:justify-end max-lg:in-data-[pane=result]:hidden"
    >
      {/* Điện thoại: một dòng. Hạn tự xoá vẫn đọc được ở ⚙ → «Dữ liệu sổ» và ở trang đăng nhập */}
      <span className="min-w-0 truncate sm:hidden">{conLai == null ? t.trialHead : t.trialBarShort(conLai)}</span>
      <span className="max-sm:hidden">
        {conLai == null ? t.trialHead : t.trialBarText(conLai)}
        {user.ephemeral && ` ・ ${t.trialBarKeep(days)}`}
      </span>
      <Link href="/login/?tab=register" className="flex-none font-bold text-ink underline underline-offset-2 max-lg:-my-1 max-lg:py-2">
        {t.trialBarUp}
      </Link>
    </div>
  );
}
