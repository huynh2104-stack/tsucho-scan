/**
 * Trình duyệt không tới được máy chủ (mất mạng, máy chủ tắt) thì `fetch` ném TypeError với câu tiếng Anh riêng của
 * từng trình duyệt: «Failed to fetch» (Chrome, Edge), «NetworkError when…» (Firefox), «Load failed» (Safari).
 * Hiện thẳng câu đó thì người dùng không hiểu. Nhận theo CÂU chứ không theo kiểu lỗi: TypeError còn là lỗi lập trình.
 */
const OFFLINE = /^(failed to fetch|networkerror|load failed)/i;

export const isOfflineText = (text: string): boolean => OFFLINE.test(text.trim());

/** Câu hiện cho người dùng khi lỗi không có mã: mất kết nối thì dùng câu đã dịch, còn lại hiện nguyên văn. */
export function plainError(e: unknown, offline: string): string {
  const text = e instanceof Error ? e.message : String(e);
  return isOfflineText(text) ? offline : text;
}
