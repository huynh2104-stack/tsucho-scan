"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAuth } from "@/lib/auth";
import { useEffect, useState } from "react";
import LangMenu from "@/components/LangMenu";
import SettingsDialog from "@/components/SettingsDialog";
import TrialBar from "@/components/TrialBar";
import { BrandMark } from "@/components/ui/Brand";
import Menu, { type MenuEntry } from "@/components/ui/Menu";
import { CaretDown, CaretRight, Gear, List, Monitor, Moon, Question, SignOut, Sun, User } from "@/components/ui/icons";
import { useCase } from "@/lib/case";
import { caseTitle } from "@/lib/casename";
import { usePhone } from "@/lib/media";
import { usePrefs } from "@/lib/prefs";
import { LANGS, LANG_LABEL, useT } from "@/lib/i18n";
import { useTheme } from "@/lib/theme";
import { useTour } from "@/lib/tour";

const ICON_BTN = "btn btn-ghost btn-icon max-lg:h-11 max-lg:w-11";
/* Menu đang mở thì nút giữ nguyên màu như lúc rê chuột, để biết menu thuộc nút nào */
const MENU_OPEN = "aria-expanded:bg-shell3 aria-expanded:text-shellink";

export default function TopBar() {
  const { t, lang } = useT();
  const { mode } = useTheme();
  const { chooseTheme, chooseLang } = usePrefs();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { user, logout } = useAuth();
  const { start: startTour } = useTour();
  const { current } = useCase();
  const phone = usePhone();
  const pathname = usePathname() ?? "/";
  const onCases = pathname.startsWith("/cases");
  const onAuth = /^\/(login|verify|reset|forgot)/.test(pathname);
  const name = current ? caseTitle(t, current.name, current.createdAt) : null;

  /* Tiêu đề tab theo ngôn ngữ đang xem và hồ sơ đang mở: mở ba hồ sơ ở ba tab thì phải phân biệt được */
  const inside = user && !onAuth;
  const docTitle = inside && onCases ? `${t.casesTitle}｜${t.appName}` : inside && name ? `${name}｜${t.appName}` : `${t.appName}｜${t.tagline}`;
  useEffect(() => {
    const put = () => {
      if (document.title !== docTitle) document.title = docTitle;
    };
    put();
    // Next ghi lại <title> tĩnh (tiếng Nhật) muộn hơn effect này ở trang đăng nhập và trang 404 → canh để đặt lại
    const ob = new MutationObserver(put);
    ob.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => ob.disconnect();
  }, [docTitle, pathname]);

  // Trang đăng nhập có bố cục riêng, đã tự vẽ thương hiệu và nút đổi ngôn ngữ
  if (onAuth) return null;

  /** Tài khoản «một chạm» có mã tự sinh (guest-xxxx): chữ đó không giúp gì cho người dùng, để trong tooltip là đủ. */
  const who = user ? (user.kind === "trial" && user.ephemeral ? t.guestName : user.email) : "";

  const themeEntries: MenuEntry[] = [
    { kind: "label", key: "theme", text: t.theme },
    { kind: "item", key: "light", text: t.themeLight, icon: <Sun size={16} aria-hidden />, checked: mode === "light", onSelect: () => chooseTheme("light") },
    { kind: "item", key: "dark", text: t.themeDark, icon: <Moon size={16} aria-hidden />, checked: mode === "dark", onSelect: () => chooseTheme("dark") },
    { kind: "item", key: "system", text: t.themeSystem, icon: <Monitor size={16} aria-hidden />, checked: mode === "system", onSelect: () => chooseTheme("system") },
  ];
  const outEntry: MenuEntry = { kind: "item", key: "out", text: t.signOut, icon: <SignOut size={16} aria-hidden />, onSelect: logout };
  const accountEntries: MenuEntry[] = [{ kind: "label", key: "who", text: who }, { kind: "sep", key: "s1" }, ...themeEntries, { kind: "sep", key: "s2" }, outEntry];

  /* Điện thoại: bốn nút trên thanh chật không ai đoán nổi nút nào làm gì. Gom vào một nút, mỗi mục có chữ. */
  const phoneEntries: MenuEntry[] = [
    { kind: "item", key: "help", text: t.helpBtn, icon: <Question size={18} aria-hidden />, onSelect: startTour },
    { kind: "item", key: "settings", text: t.settingsBtn, icon: <Gear size={18} aria-hidden />, onSelect: () => setSettingsOpen(true) },
    { kind: "sep", key: "s0" },
    { kind: "label", key: "lang", text: "言語 / Language / Ngôn ngữ" },
    ...LANGS.map((l): MenuEntry => ({ kind: "item", key: l, text: LANG_LABEL[l], checked: lang === l, onSelect: () => chooseLang(l) })),
    { kind: "sep", key: "s1" },
    { kind: "label", key: "who", text: who },
    outEntry,
  ];

  return (
    <>
      {/* Luôn một dòng, cao cố định: dòng thứ hai từng làm cả bàn làm việc nhảy xuống giữa lúc bấm */}
      <header className="on-ink sticky top-0 z-30 flex h-[52px] flex-none items-center gap-3 border-b border-rule bg-shell pl-4 pr-2 text-shellink max-sm:gap-1 max-sm:pl-3 max-sm:pr-1.5">
        <Link href="/" className="flex flex-none items-center gap-2.5 rounded-[2px] text-shellink no-underline max-sm:-ml-1 max-sm:p-1">
          <BrandMark size={26} />
          <span className="font-disp text-t18 font-semibold max-sm:sr-only">{t.appName}</span>
        </Link>

        {/* Hồ sơ: lối về danh sách + tên hồ sơ đang mở. Chỉ hiện khi đã đăng nhập. */}
        {user && (
          <nav className="flex min-w-0 items-center gap-1.5 text-t14" aria-label={t.casesTitle}>
            <span aria-hidden className="mx-1 h-4 w-px flex-none bg-shellrule max-sm:hidden" />
            {onCases ? (
              <span data-tour="cases" aria-current="page" className="flex-none font-bold text-shellink max-sm:pl-1">
                {t.casesTitle}
              </span>
            ) : (
              <Link
                href="/cases/"
                data-tour="cases"
                title={t.casesLinkTitle}
                className="flex-none rounded-[2px] text-shellink2 no-underline transition-colors duration-100 hover:text-shellink hover:underline max-lg:flex max-lg:min-h-11 max-lg:items-center max-sm:pl-1 max-sm:pr-0.5"
              >
                {t.casesLink}
              </Link>
            )}
            {!onCases && current && (
              <>
                <CaretRight size={12} aria-hidden className="flex-none text-shellink2" />
                <span className="flex min-w-0 items-center gap-2" data-testid="current-case">
                  <span className="min-w-0 max-w-[340px] truncate font-disp text-t16 font-semibold" title={name ?? undefined}>
                    {name}
                  </span>
                  {current.archived && <span className="tag flex-none bg-shell3 text-shellink2 max-sm:hidden">{t.casesArchivedTag}</span>}
                </span>
              </>
            )}
          </nav>
        )}

        <div className="ml-auto flex flex-none items-center gap-0.5">
          {user && phone ? (
            /* data-tour="help": bước cuối của hướng dẫn chỉ vào đây — trên điện thoại hướng dẫn nằm trong menu này */
            <span data-tour="help">
              <Menu label={t.menuBtn} title={t.menuBtn} entries={phoneEntries} minWidth={232} className={`btn btn-ghost btn-icon h-11 w-11 ${MENU_OPEN}`}>
                <List size={22} aria-hidden />
              </Menu>
            </span>
          ) : (
            <LangMenu className={`${MENU_OPEN} max-lg:h-11`} />
          )}
          {user && !phone && (
            <>
              {/* Xem lại hướng dẫn. Bước cuối của hướng dẫn chỉ thẳng vào nút này. */}
              <button type="button" data-tour="help" onClick={startTour} title={t.helpBtn} aria-label={t.helpBtn} className={ICON_BTN}>
                <Question size={18} aria-hidden />
              </button>
              <button
                type="button"
                data-testid="settings-btn"
                onClick={() => setSettingsOpen(true)}
                title={t.settingsBtn}
                aria-label={t.settingsBtn}
                className={ICON_BTN}
              >
                <Gear size={18} aria-hidden />
              </button>
              <Menu label={t.accountMenu} title={user.email} entries={accountEntries} minWidth={220} className={`btn btn-ghost max-lg:h-11 ${MENU_OPEN}`}>
                <User size={18} aria-hidden className="flex-none" />
                <span className="max-w-[160px] truncate">{who}</span>
                <CaretDown size={12} aria-hidden className="flex-none" />
              </Menu>
            </>
          )}
        </div>
      </header>
      <TrialBar />

      {/* Nằm ngoài <header>: trong đó sẽ ăn theo màu của .on-ink và bị nhốt trong stacking context của thanh trên */}
      {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}
    </>
  );
}
