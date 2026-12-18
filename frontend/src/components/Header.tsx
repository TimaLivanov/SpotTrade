"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { LogOut, Server } from "lucide-react";
import { api, getApiBaseUrl, setToken } from "@/lib/api";
import type { TradingModeState } from "@/lib/types";
import { cn } from "@/lib/utils";

const titles: Record<string, string> = {
  "/": "Обзор",
  "/bots": "Торговые боты",
  "/backtest": "Бэктест",
  "/exchanges": "Биржевые аккаунты",
  "/portfolio": "Портфель",
  "/ai": "ИИ-аналитик",
  "/charts": "Графики",
  "/signals": "Разбор сигналов",
  "/settings": "Настройки",
  "/help": "Как работает приложение",
};

export function Header() {
  const pathname = usePathname();
  const router = useRouter();
  const title = titles[pathname] ?? "Рабочее пространство";
  const apiHost = getApiBaseUrl().replace(/^https?:\/\//, "").split("/")[0];
  const [mode, setMode] = useState<TradingModeState | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .tradingMode()
      .then((state) => {
        if (!cancelled) setMode(state);
      })
      .catch(() => {
        // 401 is handled by the API client (redirect to /login).
      });
    return () => {
      cancelled = true;
    };
  }, [pathname]);

  function logout() {
    setToken(null);
    router.replace("/login");
  }

  const isLive = mode?.effective === "live";

  return (
    <header className="safe-top sticky top-0 z-30 border-b border-line bg-canvas/90 backdrop-blur-xl">
      <div className="mx-auto flex h-14 w-full max-w-[1100px] items-center gap-3 px-4 sm:px-6 lg:px-8">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[10px] text-muted">
            <span>Терминал</span>
            <span className="text-[#465268]">/</span>
            <span className="truncate">{title}</span>
          </div>
          <p className="truncate text-sm font-semibold text-white">{title}</p>
        </div>

        <span
          className={cn(
            "hidden items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[10px] font-semibold uppercase tracking-wider sm:flex",
            isLive
              ? "border-red-400/40 bg-red-400/10 text-red-300"
              : "border-amber-400/30 bg-amber-400/10 text-amber-200",
          )}
          title={mode?.env_forced ? "DRY_RUN на сервере принудительно включает демо" : undefined}
        >
          <span
            className={cn(
              "h-1.5 w-1.5 rounded-full",
              isLive ? "bg-red-400" : "bg-amber-300",
            )}
          />
          {isLive ? "Реальная" : "Демо"}
        </span>

        <span className="hidden items-center gap-1.5 rounded-lg border border-line bg-panel px-2.5 py-2 text-[10px] text-muted md:flex">
          <Server size={12} className="text-accent" />
          {apiHost}
        </span>

        <button
          type="button"
          onClick={logout}
          aria-label="Выйти"
          title="Выйти"
          className="rounded-lg border border-line bg-panel p-2 text-muted transition-colors hover:border-red-400/40 hover:text-red-300"
        >
          <LogOut size={15} />
        </button>
      </div>
    </header>
  );
}
