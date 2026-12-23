"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Ellipsis, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { PRIMARY_NAV_ITEMS, SECONDARY_NAV_ITEMS, isNavActive } from "@/lib/navigation";

export function BottomNav() {
  const pathname = usePathname();
  const [moreOpen, setMoreOpen] = useState(false);
  const secondaryActive = SECONDARY_NAV_ITEMS.some((item) => isNavActive(pathname, item.href));

  useEffect(() => {
    setMoreOpen(false);
  }, [pathname]);

  return (
    <>
      <nav className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-[#0b1018]/95 backdrop-blur-xl">
        <div className="safe-bottom mx-auto flex w-full max-w-[640px] items-stretch gap-0.5 px-1.5 pt-1.5">
          {PRIMARY_NAV_ITEMS.map((tab) => {
            const active = isNavActive(pathname, tab.href);
            const Icon = tab.icon;
            return (
              <Link
                key={tab.href}
                href={tab.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "relative flex min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-xl px-1 py-2 text-[10px] font-medium transition-colors",
                  active
                    ? "bg-accent/10 text-accent"
                    : "text-muted hover:bg-white/[0.04] hover:text-slate-200",
                )}
              >
                <Icon size={19} strokeWidth={active ? 2.3 : 1.8} />
                <span className="max-w-full truncate">{tab.shortLabel || tab.label}</span>
                {active ? (
                  <span className="absolute -top-1.5 h-0.5 w-6 rounded-full bg-accent" />
                ) : null}
              </Link>
            );
          })}
          <button
            type="button"
            onClick={() => setMoreOpen(true)}
            aria-expanded={moreOpen}
            className={cn(
              "relative flex min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-xl px-1 py-2 text-[10px] font-medium transition-colors",
              secondaryActive
                ? "bg-accent/10 text-accent"
                : "text-muted hover:bg-white/[0.04] hover:text-slate-200",
            )}
          >
            <Ellipsis size={19} strokeWidth={secondaryActive ? 2.3 : 1.8} />
            <span>Ещё</span>
            {secondaryActive ? (
              <span className="absolute -top-1.5 h-0.5 w-6 rounded-full bg-accent" />
            ) : null}
          </button>
        </div>
      </nav>

      {moreOpen ? (
        <div className="fixed inset-0 z-50 flex items-end bg-black/60 backdrop-blur-sm" onClick={() => setMoreOpen(false)}>
          <div
            className="safe-bottom w-full rounded-t-2xl border-t border-line bg-panel px-4 pt-3 shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mb-2 flex items-center justify-between">
              <p className="text-sm font-semibold text-slate-100">Разделы</p>
              <button
                type="button"
                onClick={() => setMoreOpen(false)}
                aria-label="Закрыть"
                className="rounded-lg border border-line bg-panel-2 p-1.5 text-muted"
              >
                <X size={15} />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2 pb-2">
              {SECONDARY_NAV_ITEMS.map((item) => {
                const active = isNavActive(pathname, item.href);
                const Icon = item.icon;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    onClick={() => setMoreOpen(false)}
                    className={cn(
                      "flex items-center gap-2.5 rounded-xl border px-3 py-3 text-xs font-medium transition-colors",
                      active
                        ? "border-accent/40 bg-accent/10 text-accent"
                        : "border-line bg-panel-2/50 text-slate-200 hover:border-accent/30",
                    )}
                  >
                    <Icon size={17} />
                    <span>{item.label}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
