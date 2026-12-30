"use client";

/** Khổ màn hình, đọc thẳng từ trình duyệt (không giữ bản sao trong state nên không bao giờ lệch nhịp với CSS). */

import { useCallback, useSyncExternalStore } from "react";

export function useMedia(query: string): boolean {
  const subscribe = useCallback(
    (cb: () => void) => {
      const mq = window.matchMedia(query);
      mq.addEventListener("change", cb);
      return () => mq.removeEventListener("change", cb);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false);
}

/** Dưới 1024px: mỗi lúc một khung (trang / ảnh / bảng), có thanh «việc kế tiếp» ở đáy. Trùng mốc `lg:` của Tailwind. */
export const useNarrow = () => useMedia("(max-width: 1023.98px)");
/** Dưới 640px: điện thoại — bảng viết hai dòng mỗi giao dịch, thanh trên gom vào một nút. Trùng mốc `sm:`. */
export const usePhone = () => useMedia("(max-width: 639.98px)");
