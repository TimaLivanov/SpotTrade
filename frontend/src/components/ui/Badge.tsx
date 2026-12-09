import type { ReactNode } from "react";
import { cn, statusLabel } from "@/lib/utils";

export type Tone = "success" | "danger" | "warning" | "info" | "neutral";

const tones: Record<Tone, string> = {
  success: "border-emerald-400/25 bg-emerald-400/10 text-emerald-300",
  danger: "border-red-400/25 bg-red-400/10 text-red-300",
  warning: "border-amber-400/25 bg-amber-400/10 text-amber-300",
  info: "border-blue-400/25 bg-blue-400/10 text-blue-300",
  neutral: "border-line bg-white/5 text-muted",
};

interface BadgeProps {
  children: ReactNode;
  tone?: Tone;
  className?: string;
  dot?: boolean;
}

export function Badge({ children, tone = "neutral", className, dot = false }: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium leading-none",
        tones[tone],
        className,
      )}
    >
      {dot ? <span className="h-1.5 w-1.5 rounded-full bg-current" /> : null}
      {children}
    </span>
  );
}

const statusTones: Record<string, Tone> = {
  running: "success",
  active: "success",
  connected: "success",
  healthy: "success",
  ok: "success",
  filled: "success",
  closed: "success",
  success: "success",
  executed: "success",
  approved: "info",
  stopped: "neutral",
  signal_only: "neutral",
  pending: "warning",
  open: "warning",
  error: "danger",
  failed: "danger",
  rejected: "danger",
  offline: "danger",
  cancelled: "danger",
};

export function StatusBadge({ status, className }: { status: string; className?: string }) {
  const key = status.toLowerCase();
  return (
    <Badge tone={statusTones[key] ?? "neutral"} dot className={className}>
      {statusLabel(status)}
    </Badge>
  );
}
