import type { ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Info, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";

type NoticeTone = "success" | "warning" | "danger" | "info";

const styles: Record<NoticeTone, { wrap: string; icon: ReactNode }> = {
  success: {
    wrap: "border-emerald-400/25 bg-emerald-400/10 text-emerald-200",
    icon: <CheckCircle2 size={16} />,
  },
  warning: {
    wrap: "border-amber-400/25 bg-amber-400/10 text-amber-200",
    icon: <AlertTriangle size={16} />,
  },
  danger: {
    wrap: "border-red-400/25 bg-red-400/10 text-red-200",
    icon: <XCircle size={16} />,
  },
  info: {
    wrap: "border-blue-400/25 bg-blue-400/10 text-blue-200",
    icon: <Info size={16} />,
  },
};

export function Notice({
  tone = "info",
  children,
  className,
}: {
  tone?: NoticeTone;
  children: ReactNode;
  className?: string;
}) {
  const style = styles[tone];
  return (
    <div
      className={cn(
        "flex items-start gap-2.5 rounded-xl border px-3.5 py-3 text-xs leading-relaxed",
        style.wrap,
        className,
      )}
    >
      <span className="mt-0.5 shrink-0">{style.icon}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
