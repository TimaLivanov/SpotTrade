import type { Env } from "./types";

export async function getSetting(db: D1Database, key: string, fallback = ""): Promise<string> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? fallback;
}

export async function setSetting(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP",
    )
    .bind(key, value)
    .run();
}

export async function logEvent(
  env: Env,
  level: "info" | "warning" | "error",
  message: string,
  botId?: number | null,
): Promise<void> {
  try {
    await env.DB.prepare("INSERT INTO events (bot_id, level, message) VALUES (?, ?, ?)")
      .bind(botId ?? null, level, message.slice(0, 2000))
      .run();
  } catch {
    // never fail the caller because of logging
  }
}

export async function tradingEnabled(env: Env): Promise<boolean> {
  const value = await getSetting(env.DB, "trading_enabled", "1");
  return value !== "0";
}

export type TradingMode = "demo" | "live";

export interface TradingModeState {
  mode: TradingMode;
  effective: TradingMode;
  env_forced: boolean;
}

/**
 * The mode chosen in the UI is stored in D1. The DRY_RUN environment variable
 * is a hard safety override: while it is not "false", the effective mode is demo.
 */
export async function getTradingMode(env: Env): Promise<TradingModeState> {
  const stored = await getSetting(env.DB, "execution_mode", "demo");
  const mode: TradingMode = stored === "live" ? "live" : "demo";
  const envForced = env.DRY_RUN !== "false";
  return {
    mode,
    effective: envForced ? "demo" : mode,
    env_forced: envForced,
  };
}

export async function adminChatId(env: Env): Promise<string> {
  return getSetting(env.DB, "admin_chat_id", "");
}
