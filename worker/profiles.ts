/**
 * Per-coin style profiles (variant B) and style bots (variant C).
 *
 * A coin's style is derived from its daily closes — no extra market requests,
 * the daily candles are already fetched by the auto-selection review:
 *
 *   trend    — steady directional move (high efficiency, positive 30d return)
 *   momentum — a sharp burst over the last 7 days, faster than the monthly path
 *   flat     — ranging / drifting with no directional edge
 *   avoid    — falling: no longs while it keeps sliding
 *
 * The styles only select a parameter template for the proven AdaptiveTrend
 * engine (momentum + ATR trailing stop). Entry/exit logic itself is unchanged:
 * `applyStyle` returns a copy of the strategy config with the template merged.
 *
 *   kind "profile" (B): one bot, every coin uses the template of its own style.
 *   kind "style"   (C): a bot with `style` trades only coins of that style and
 *                       applies the same template to every one of them.
 */
import type { AdaptiveConfig, Env, StrategyConfig } from "./types";
import { STYLE_LABELS, STYLES, type CoinStyle } from "./types";

export function isAdaptiveEngine(config: StrategyConfig): boolean {
  return config.kind !== "classic";
}

export function normalizeCoinStyle(value: unknown): CoinStyle | null {
  return typeof value === "string" && (STYLES as readonly string[]).includes(value) ? (value as CoinStyle) : null;
}

interface StylePatch {
  adaptive?: Partial<AdaptiveConfig>;
  entry?: Partial<StrategyConfig["entry"]>;
}

/**
 * Templates are deliberately conservative. They change how sensitive the
 * momentum entry is, how wide the trailing stop sits and which coins pass the
 * relative-strength / own-downtrend filters — not the engine's decision rules.
 */
export const STYLE_PATCHES: Record<CoinStyle, StylePatch> = {
  trend: {
    adaptive: {
      lookback: 30,
      entryThreshold: 1,
      atrMult: 3.5,
      initialStopMult: 1,
      rsDays: 30,
      rsMin: 1.1,
      coinMomentumDays: 7,
      momentumExit: 0,
    },
    entry: { maxChasePct: 5 },
  },
  momentum: {
    adaptive: {
      lookback: 18,
      entryThreshold: 0,
      atrMult: 2.5,
      initialStopMult: 0.75,
      rsDays: 14,
      rsMin: 1,
      coinMomentumDays: 3,
      momentumExit: -10,
    },
    entry: { maxChasePct: 5 },
  },
  flat: {
    adaptive: {
      lookback: 30,
      entryThreshold: 2.5,
      atrMult: 4,
      initialStopMult: 1.25,
      rsDays: 60,
      rsMin: 1.2,
      coinMomentumDays: 14,
      momentumExit: -8,
    },
    entry: { maxChasePct: 3 },
  },
  avoid: { adaptive: {}, entry: {} },
};

export function applyStyle(config: StrategyConfig, style: CoinStyle): StrategyConfig {
  const patch = STYLE_PATCHES[style] ?? STYLE_PATCHES.flat;
  return {
    ...config,
    indicators: {
      ...config.indicators,
      adaptive: { ...config.indicators.adaptive, ...(patch.adaptive ?? {}) },
    },
    entry: { ...config.entry, ...(patch.entry ?? {}) },
  };
}

export interface StyleReading {
  style: CoinStyle;
  reason: string;
  metrics: string;
}

/** Classify one coin from its completed daily closes (oldest first). */
export function classifyCoinStyle(closes: number[]): StyleReading {
  const valid = closes.filter((v) => Number.isFinite(v) && v > 0);
  const n = valid.length - 1;
  if (n < 15) {
    return { style: "flat", reason: "мало дневных данных — базовый стиль", metrics: "" };
  }
  const cur = valid[n];
  const pct = (a: number, b: number) => (b > 0 ? ((a - b) / b) * 100 : 0);
  const r7 = pct(cur, valid[Math.max(0, n - 7)]);
  const has30 = n >= 30;
  const r30 = has30 ? pct(cur, valid[n - 30]) : r7;
  const start = Math.max(1, n - 29);
  let sumAbs = 0;
  let sumR = 0;
  let sumR2 = 0;
  let cnt = 0;
  for (let i = start; i <= n; i += 1) {
    sumAbs += Math.abs(valid[i] - valid[i - 1]);
    const r = valid[i] / valid[i - 1] - 1;
    sumR += r;
    sumR2 += r * r;
    cnt += 1;
  }
  const net = Math.abs(cur - valid[start]);
  const eff = sumAbs > 0 ? net / sumAbs : 0;
  const vol = cnt ? Math.sqrt(Math.max(0, sumR2 / cnt - (sumR / cnt) ** 2)) * 100 : 0;
  const metrics = `7д ${r7.toFixed(1)}%, 30д ${r30.toFixed(1)}%, эффективность ${eff.toFixed(2)}, волат. ${vol.toFixed(1)}%/д`;

  if (has30 && r30 < -12) return { style: "avoid", reason: `падает за 30 дн. (${r30.toFixed(1)}%) — лонги запрещены`, metrics };
  if (r7 < -8) return { style: "avoid", reason: `падает за 7 дн. (${r7.toFixed(1)}%) — лонги запрещены`, metrics };
  if (r7 >= 8 && r7 >= Math.max(4, r30 * 0.6)) {
    return { style: "momentum", reason: `резкий рывок +${r7.toFixed(1)}% за 7 дн.`, metrics };
  }
  if (has30 && eff >= 0.25 && r30 > 5) {
    return { style: "trend", reason: `устойчивый тренд +${r30.toFixed(1)}% за 30 дн. (эффективность ${eff.toFixed(2)})`, metrics };
  }
  return { style: "flat", reason: `боковик/слабый дрейф (${r30.toFixed(1)}% за 30 дн.)`, metrics };
}

export interface CoinProfileRow extends StyleReading {
  symbol: string;
}

export async function loadCoinProfiles(env: Env): Promise<Map<string, CoinProfileRow>> {
  const out = new Map<string, CoinProfileRow>();
  try {
    const { results } = await env.DB.prepare("SELECT symbol, style, reason, metrics FROM coin_profiles").all<{
      symbol: string;
      style: string;
      reason: string | null;
      metrics: string | null;
    }>();
    for (const row of results ?? []) {
      const style = normalizeCoinStyle(row.style);
      if (!style) continue;
      out.set(String(row.symbol), {
        symbol: String(row.symbol),
        style,
        reason: String(row.reason ?? ""),
        metrics: String(row.metrics ?? ""),
      });
    }
  } catch {
    // Table missing on an old DB: behave as if no profiles exist (base config).
  }
  return out;
}

export async function saveCoinProfiles(env: Env, rows: CoinProfileRow[]): Promise<void> {
  if (!rows.length) return;
  try {
    const stmt = env.DB.prepare(
      "INSERT INTO coin_profiles (symbol, style, reason, metrics, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP) " +
        "ON CONFLICT(symbol) DO UPDATE SET style = excluded.style, reason = excluded.reason, metrics = excluded.metrics, updated_at = CURRENT_TIMESTAMP",
    );
    await env.DB.batch(rows.map((r) => stmt.bind(r.symbol, r.style, r.reason.slice(0, 300), r.metrics.slice(0, 300))));
  } catch {
    // Profiles are advisory; a failed write must not break auto-selection.
  }
}

export function styleLabel(style: CoinStyle): string {
  return STYLE_LABELS[style] ?? style;
}
