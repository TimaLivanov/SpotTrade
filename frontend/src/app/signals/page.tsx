"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

// Разбор сигналов переехал в «ИИ-аналитик».
export default function SignalsRedirect() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/ai");
  }, [router]);
  return (
    <div className="p-8 text-sm text-muted">
      Раздел «Разбор сигналов» переехал в «ИИ-аналитик». Переносим…
    </div>
  );
}
