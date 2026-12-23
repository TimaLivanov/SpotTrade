"use client";

import { useEffect, useState, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { getToken } from "@/lib/api";
import { Header } from "./Header";
import { Sidebar } from "./Sidebar";
import { BottomNav } from "./BottomNav";

interface TelegramWebApp {
  ready(): void;
  expand(): void;
  disableVerticalSwipes?(): void;
  setHeaderColor?(color: string): void;
  setBackgroundColor?(color: string): void;
  setBottomBarColor?(color: string): void;
}

/**
 * Telegram Mini App setup.
 *
 * The reported bug — "when I scroll, the whole app collapses downwards" — is
 * Telegram's pull-to-minimize gesture: the webview itself is draggable, and a
 * page that scrolls on <body> hands every downward swipe to it. Two fixes work
 * together: disableVerticalSwipes() (Bot API 7.7+) turns the gesture off, and
 * the CSS keeps the document itself unscrollable so there is nothing to drag.
 */
function initTelegramWebApp(): void {
  const tg = (window as unknown as { Telegram?: { WebApp?: TelegramWebApp } }).Telegram?.WebApp;
  if (!tg) return;
  document.documentElement.classList.add("tg");
  try {
    tg.ready();
    tg.expand();
    tg.disableVerticalSwipes?.();
    tg.setHeaderColor?.("#080b12");
    tg.setBackgroundColor?.("#080b12");
    tg.setBottomBarColor?.("#0b1018");
  } catch {
    // Older Telegram clients: the CSS fallback below still applies.
  }
}

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const isLogin = pathname === "/login";
  const [ready, setReady] = useState(false);

  useEffect(() => {
    initTelegramWebApp();
  }, []);

  useEffect(() => {
    if (isLogin) {
      setReady(true);
      return;
    }
    if (!getToken()) {
      router.replace("/login");
      return;
    }
    setReady(true);
  }, [isLogin, pathname, router]);

  // Every page lives inside .app-scroll, the one element that scrolls.
  if (isLogin) return <div className="app-scroll">{children}</div>;
  if (!ready) return <div className="app-scroll bg-canvas" />;

  return (
    <div className="app-scroll bg-canvas">
      <div className="flex min-h-full flex-col lg:pl-60">
        <Header />
        <main className="app-content mx-auto w-full max-w-[1180px] flex-1 px-4 pt-3 sm:px-6 lg:px-8">
          {children}
        </main>
      </div>
      <aside className="hidden lg:fixed lg:inset-y-0 lg:left-0 lg:z-40 lg:block lg:w-60">
        <Sidebar />
      </aside>
      <div className="lg:hidden">
        <BottomNav />
      </div>
    </div>
  );
}
