"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

// Справка переехала в «Настройки».
export default function HelpRedirect() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/settings");
  }, [router]);
  return (
    <div className="p-8 text-sm text-muted">
      Раздел «Помощь» переехал в «Настройки». Переносим…
    </div>
  );
}
