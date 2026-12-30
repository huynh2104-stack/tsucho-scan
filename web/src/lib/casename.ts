import type { Dict } from "@/lib/i18n";

/** Tên hiện ra của một hồ sơ. Chưa đặt tên thì lấy NGÀY TẠO: «(chưa đặt tên)» lặp năm lần thì không phân biệt nổi. */
export function caseTitle(t: Dict, name: string | null | undefined, createdAt: number | null | undefined): string {
  const own = name?.trim();
  if (own) return own;
  if (!createdAt) return t.casesUntitled;
  const d = new Date(createdAt * 1000);
  const year = d.getFullYear() === new Date().getFullYear() ? null : d.getFullYear();
  return t.caseAuto(d.getDate(), d.getMonth() + 1, year);
}
