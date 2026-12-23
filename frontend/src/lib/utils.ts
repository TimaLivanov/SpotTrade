export function cn(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

export function formatUsd(value: number, fractionDigits = 2): string {
  return `${new Intl.NumberFormat("ru-RU", {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(value)} USDT`;
}

export function formatPrice(value: number): string {
  const digits = value >= 100 ? 2 : value >= 1 ? 4 : 6;
  return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: digits }).format(value);
}

export function formatCompact(value: number): string {
  return new Intl.NumberFormat("ru-RU", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);
}

export function formatAmount(value: number): string {
  return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 6 }).format(value);
}

const MoscowDate = (options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("ru-RU", { ...options, timeZone: "Europe/Moscow" });

export function formatDate(value: string): string {
  const date = new Date(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
  if (Number.isNaN(date.getTime())) return "—";
  return MoscowDate({
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

export function formatDay(value: string): string {
  const date = new Date(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
  if (Number.isNaN(date.getTime())) return "—";
  return MoscowDate({
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);
}

const STATUS_LABELS: Record<string, string> = {
  running: "работает",
  stopped: "остановлен",
  active: "активен",
  inactive: "неактивен",
  connected: "подключено",
  filled: "исполнено",
  closed: "закрыто",
  open: "открыто",
  pending: "в ожидании",
  executed: "исполнено",
  approved: "одобрено",
  rejected: "отклонено",
  signal_only: "только сигнал",
  manual: "вручную",
  error: "ошибка",
  failed: "сбой",
  new: "новый",
  buy: "покупка",
  sell: "продажа",
  hold: "удержание",
  live: "реальный",
  dry: "демо",
  testnet: "тестнет",
};

export function statusLabel(value: string): string {
  return STATUS_LABELS[value.toLowerCase()] ?? value;
}

export function titleCase(value: string): string {
  return value
    .replace(/[_-]/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

export function initials(value: string): string {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}
