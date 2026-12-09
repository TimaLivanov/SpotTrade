import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import Script from "next/script";
import { AppShell } from "@/components/AppShell";
import "./globals.css";

export const metadata: Metadata = {
  title: "Vertex — спот-терминал",
  description:
    "Боты, биржи, стратегии и ИИ-анализ в одном спотовом терминале. Без плеча и фьючерсов.",
};

// viewport-fit=cover makes env(safe-area-inset-*) real on iPhones; scaling is
// locked so a pinch inside a chart never zooms the whole Mini App.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  themeColor: "#080b12",
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="ru">
      <body className="font-sans">
        {/* Telegram Mini App bridge: must exist before the app boots so
            disableVerticalSwipes() is applied before the first touch. */}
        <Script src="https://telegram.org/js/telegram-web-app.js" strategy="beforeInteractive" />
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
