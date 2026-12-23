import {
  Activity,
  Bot,
  BrainCircuit,
  History,
  Layers,
  PlugZap,
  Settings,
  TrendingUp,
  Wallet,
  type LucideIcon,
} from "lucide-react";

export interface NavItem {
  href: string;
  label: string;
  shortLabel?: string;
  icon: LucideIcon;
}

/** Single source of truth for section navigation (desktop sidebar + mobile nav + more sheet). */
export const NAV_ITEMS: NavItem[] = [
  { href: "/", label: "Обзор", icon: Activity },
  { href: "/bots", label: "Боты", icon: Bot },
  { href: "/strategies", label: "Стратегии", icon: Layers },
  { href: "/backtest", label: "Бэктест", icon: History },
  { href: "/portfolio", label: "Портфель", icon: Wallet },
  { href: "/charts", label: "Графики", icon: TrendingUp },
  { href: "/ai", label: "ИИ-аналитик", shortLabel: "ИИ", icon: BrainCircuit },
  { href: "/exchanges", label: "Биржи", icon: PlugZap },
  { href: "/settings", label: "Настройки", icon: Settings },
];

/** Five primary tabs always visible in the mobile bottom bar. */
export const MOBILE_PRIMARY_HREFS = ["/", "/bots", "/strategies", "/portfolio", "/ai"];

export const PRIMARY_NAV_ITEMS = MOBILE_PRIMARY_HREFS
  .map((href) => NAV_ITEMS.find((item) => item.href === href))
  .filter((item): item is NavItem => Boolean(item));

export const SECONDARY_NAV_ITEMS = NAV_ITEMS.filter(
  (item) => !MOBILE_PRIMARY_HREFS.includes(item.href),
);

export function isNavActive(pathname: string, href: string): boolean {
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
}
