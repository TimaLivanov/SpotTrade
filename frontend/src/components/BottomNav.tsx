"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Activity,
  Bot,
  BrainCircuit,
  HelpCircle,
  History,
  Layers,
  PlugZap,
  Radio,
  Settings,
  TrendingUp,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";

interface Tab {
  href: string;
  label: string;
  icon: LucideIcon;
}

const tabs: Tab[] = [
  { href: "/", label: "Обзор", icon: Activity },
  { href: "/bots", label: "Боты", icon: Bot },
  { href: "/strategies", label: "Стратегии", icon: Layers },
  { href: "/backtest", label: "Бэктест", icon: History },
  { href: "/portfolio", label: "Портфель", icon: Wallet },
  { href: "/charts", label: "Графики", icon: TrendingUp },
  { href: "/ai", label: "ИИ", icon: BrainCircuit },
  { href: "/exchanges", label: "Биржи", icon: PlugZap },
  { href: "/signals", label: "Сигналы", icon: Radio },
  { href: "/settings", label: "Настройки", icon: Settings },
  { href: "/help", label: "Помощь", icon: HelpCircle },
];

export function BottomNav() {
  const pathname = usePathname();

  return (
    <nav className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-[#0b1018]/95 backdrop-blur-xl">
      <div className="safe-bottom mx-auto flex w-full max-w-[980px] items-stretch gap-0.5 overflow-x-auto px-1.5 pt-1.5 no-scrollbar">
        {tabs.map((tab) => {
          const active =
            tab.href === "/" ? pathname === "/" : pathname.startsWith(tab.href);
          const Icon = tab.icon;
          return (
            <Link
              key={tab.href}
              href={tab.href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "relative flex min-w-[62px] flex-1 flex-col items-center justify-center gap-1 rounded-xl px-1.5 py-2 text-[10px] font-medium transition-colors",
                active
                  ? "bg-accent/10 text-accent"
                  : "text-muted hover:bg-white/[0.04] hover:text-slate-200",
              )}
            >
              <Icon size={19} strokeWidth={active ? 2.3 : 1.8} />
              <span className="truncate">{tab.label}</span>
              {active ? (
                <span className="absolute -top-1.5 h-0.5 w-6 rounded-full bg-accent" />
              ) : null}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
