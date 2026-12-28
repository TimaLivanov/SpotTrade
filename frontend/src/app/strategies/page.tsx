"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** The strategies/improvements tab is hidden; learning runs automatically for the pilot bot. */
export default function StrategiesPage() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/");
  }, [router]);
  return null;
}
