"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Activity, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { NAV_ITEMS, isNavActive } from "@/lib/navigation";

export function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();

  return (
    <div className="flex h-full flex-col border-r border-line bg-[#0b1018]">
      <div className="flex h-16 items-center gap-3 border-b border-line px-5">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-accent to-emerald-700 text-[#04120d] shadow-[0_8px_22px_-10px_rgba(55,214,166,0.9)]">
          <Activity size={19} strokeWidth={2.4} />
        </span>
        <div className="leading-tight">
          <p className="text-[15px] font-bold tracking-[0.12em] text-white">VERTEX</p>
          <p className="text-[10px] font-medium uppercase tracking-[0.18em] text-muted">
            Спот-терминал
          </p>
        </div>
      </div>

      <nav className="flex-1 space-y-1 overflow-y-auto px-3 py-5">
        <p className="mb-3 px-3 text-[10px] font-semibold uppercase tracking-[0.18em] text-[#5c6980]">
          Рабочее пространство
        </p>
        {NAV_ITEMS.map((item) => {
          const active = isNavActive(pathname, item.href);
          const Icon = item.icon;
          return (
            <Link
              key={item.href}
              href={item.href}
              onClick={onNavigate}
              aria-current={active ? "page" : undefined}
              className={cn(
                "group flex items-center gap-3 rounded-lg px-3 py-2.5 text-[13px] font-medium transition-colors",
                active
                  ? "bg-accent/10 text-accent"
                  : "text-muted hover:bg-white/[0.04] hover:text-slate-100",
              )}
            >
              <Icon size={17} strokeWidth={active ? 2.2 : 1.8} />
              <span className="flex-1">{item.label}</span>
              {active ? <ChevronRight size={14} className="text-accent/70" /> : null}
            </Link>
          );
        })}
      </nav>

      <div className="p-3">
        <div className="rounded-xl border border-line bg-panel p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Торговый движок
            </span>
            <span className="h-2 w-2 rounded-full bg-accent shadow-[0_0_10px_rgba(55,214,166,0.9)]" />
          </div>
          <p className="mt-2 text-xs text-slate-300">Только спот · без плеча</p>
          <p className="mt-1 text-[11px] text-muted">Риск-лимиты на каждого бота</p>
        </div>
      </div>

      <div className="flex items-center gap-3 border-t border-line px-4 py-4">
        <span className="flex h-9 w-9 items-center justify-center rounded-full border border-line bg-panel-2 text-xs font-semibold text-slate-200">
          TR
        </span>
        <div className="min-w-0 flex-1 leading-tight">
          <p className="truncate text-xs font-medium text-slate-200">Трейдер</p>
          <p className="truncate text-[11px] text-muted">Спотовый портфель</p>
        </div>
        <span className="h-2 w-2 rounded-full bg-accent" />
      </div>
    </div>
  );
}
