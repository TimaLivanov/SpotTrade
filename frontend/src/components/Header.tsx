"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Activity, LogOut, Server } from "lucide-react";
import { api, getApiBaseUrl, setToken } from "@/lib/api";
import type { TradingModeState } from "@/lib/types";
import { cn } from "@/lib/utils";

export function Header() {
  const router = useRouter();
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
  }, []);

  function logout() {
    setToken(null);
    router.replace("/login");
  }

  const isLive = mode?.effective === "live";

  return (
    <header className="safe-top sticky top-0 z-30 border-b border-line bg-canvas/90 backdrop-blur-xl">
      <div className="mx-auto flex h-12 w-full max-w-[1180px] items-center gap-3 px-4 sm:px-6 lg:px-8">
        <div className="flex min-w-0 flex-1 items-center gap-2 lg:hidden">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-gradient-to-br from-accent to-emerald-700 text-[#04120d]">
            <Activity size={15} strokeWidth={2.4} />
          </span>
          <span className="text-xs font-bold tracking-[0.14em] text-white">VERTEX</span>
        </div>
        <div className="hidden flex-1 lg:block" />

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
