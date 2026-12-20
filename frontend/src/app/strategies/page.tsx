"use client";

import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeftRight,
  History,
  Layers,
  RefreshCw,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react";
import { api, ApiError, errorMessage } from "@/lib/api";
import type {
  Position,
  Strategy,
  StrategyImprovement,
  StrategySwitch,
  StrategyVersion,
} from "@/lib/types";
import { formatAmount, formatDate, formatPrice } from "@/lib/utils";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardHeader } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { Modal } from "@/components/ui/Modal";
import { Notice } from "@/components/ui/Notice";
import { PageHeader } from "@/components/ui/PageHeader";

const SOURCE_LABELS: Record<StrategyVersion["source"], string> = {
  create: "создана",
  manual: "ручная правка",
  ai_suggestion: "предложение ИИ",
  optimizer: "оптимизатор",
  rollback: "откат",
  reset: "сброс",
  clone: "копия",
};

const IMPROVEMENT_LABELS: Record<string, string> = {
  running: "идёт разбор",
  proposed: "ждёт решения",
  switched: "переключено",
  reverted: "возвращено",
  rejected: "отклонено",
  superseded: "заменено новым",
  no_changes: "без изменений",
  failed: "ошибка",
};

function fmtValue(value: unknown): string {
  if (typeof value === "boolean") return value ? "да" : "нет";
  if (value === null || value === undefined) return "—";
  return String(value);
}

function isAdaptiveKind(strategy: Strategy): boolean {
  return ["adaptive", "profile", "style"].includes(strategy.kind ?? "");
}

const STYLE_NAMES: Record<string, string> = {
  trend: "Тренд",
  momentum: "Импульс",
  flat: "Флэт",
  avoid: "Не торговать",
};

function strategySummary(strategy: Strategy): string {
  const p = strategy.params;
  if (isAdaptiveKind(strategy)) {
    const a = p.indicators?.adaptive;
    if (!a) return strategy.kind === "profile" ? "Профили монет" : "AdaptiveTrend";
    const prefix = strategy.kind === "profile"
      ? "профиль монеты · "
      : strategy.kind === "style"
        ? `стиль ${STYLE_NAMES[p.style ?? ""] ?? p.style ?? "—"} · `
        : "";
    return prefix + [
      `момент ${a.lookback} бар · порог ${a.entryThreshold}%`,
      `стоп ${a.initialStopMult}×ATR · трейлинг ${a.atrMult}×ATR`,
      a.btcGate === false ? "фильтры BTC выкл" : `BTC-фильтр вкл`,
    ].join(" · ");
  }
  const ema = p.indicators?.ema;
  const rsi = p.indicators?.rsi;
  const atr = p.indicators?.atr;
  return [
    ema ? `EMA ${ema.fast}/${ema.slow}` : null,
    rsi ? `RSI ${rsi.buyMin}–${rsi.buyMax}` : null,
    atr ? `стоп ${atr.slMult}×ATR · тейк ${atr.tpMult}×ATR` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

export default function StrategiesPage() {
  const [strategies, setStrategies] = useState<Strategy[]>([]);
  const [improvements, setImprovements] = useState<StrategyImprovement[]>([]);
  const [switches, setSwitches] = useState<StrategySwitch[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ tone: "success" | "danger" | "info"; text: string } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // A strategy switch/rollback is refused while the bot still holds open
  // positions. Instead of a dead-end error, list those positions and offer to
  // close them all at the market and apply the switch right away.
  const [blocking, setBlocking] = useState<{
    kind: "switch" | "rollback";
    id: number;
    botName: string;
    target: string;
    positions: Position[];
  } | null>(null);
  const [closingBlocking, setClosingBlocking] = useState(false);

  // --- Versions dialog state ---
  const [versionsTarget, setVersionsTarget] = useState<Strategy | null>(null);
  const [versions, setVersions] = useState<StrategyVersion[]>([]);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [rollbackId, setRollbackId] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [strategyRows, improvementRows] = await Promise.all([
        api.listStrategies(),
        api.listImprovements(),
      ]);
      setStrategies(strategyRows);
      setImprovements(improvementRows.improvements);
      setSwitches(improvementRows.switches);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function openVersions(strategy: Strategy) {
    setVersionsTarget(strategy);
    setVersions([]);
    setVersionsLoading(true);
    try {
      const response = await api.strategyVersions(strategy.id);
      setVersions(response.versions);
    } catch (cause) {
      setNotice({ tone: "danger", text: errorMessage(cause) });
      setVersionsTarget(null);
    } finally {
      setVersionsLoading(false);
    }
  }

  async function rollback(strategy: Strategy, version: StrategyVersion) {
    if (!window.confirm(`Откатить «${strategy.name}» к версии от ${formatDate(version.created_at)}? Текущее состояние тоже сохранится в истории.`)) {
      return;
    }
    setRollbackId(version.id);
    setNotice(null);
    try {
      const result = await api.rollbackStrategy(strategy.id, { version_id: version.id });
      const updatedParams = result.params;
      setStrategies((rows) =>
        rows.map((row) => (row.id === strategy.id ? { ...row, params: updatedParams } : row)),
      );
      setVersionsTarget((current) => (current ? { ...current, params: updatedParams } : current));
      const response = await api.strategyVersions(strategy.id);
      setVersions(response.versions);
      setNotice({ tone: "success", text: `Стратегия «${strategy.name}» откачена: ${result.note}.` });
    } catch (cause) {
      setNotice({ tone: "danger", text: errorMessage(cause) });
    } finally {
      setRollbackId(null);
    }
  }

  async function refreshImprovements() {
    const response = await api.listImprovements();
    setImprovements(response.improvements);
    setSwitches(response.switches);
  }

  async function applySwitch(item: StrategyImprovement) {
    if (
      !window.confirm(
        `Переключить бота «${item.bot_name || item.bot_id}» на «${item.clone_strategy_name || "улучшенную стратегию"}»? Прежняя стратегия сохранится, вернуть её можно одной кнопкой.`,
      )
    ) {
      return;
    }
    await performSwitch(item.id);
  }

  async function performSwitch(itemId: number) {
    setBusyKey(`improve-switch-${itemId}`);
    setNotice(null);
    try {
      const result = await api.switchImprovement(itemId);
      await refreshImprovements();
      setNotice({
        tone: "success",
        text: `Бот «${result.switch.bot_name || result.switch.bot_id}» переключён на «${result.switch.to_strategy_name || result.switch.to_strategy_id}». Прежняя стратегия сохранена.`,
      });
    } catch (cause) {
      setNotice({ tone: "danger", text: errorMessage(cause) });
    } finally {
      setBusyKey(null);
    }
  }

  /** Open positions that currently block switching this bot. */
  async function blockingPositions(botId: number): Promise<Position[]> {
    const positions = await api.listPositions();
    return positions.filter((p) => p.bot_id === botId && p.status === "open" && Number(p.amount) > 0);
  }

  async function switchImprovement(item: StrategyImprovement) {
    if (item.open_positions > 0) {
      setBusyKey(`improve-check-${item.id}`);
      setNotice(null);
      try {
        const positions = await blockingPositions(item.bot_id);
        if (positions.length > 0) {
          setBlocking({
            kind: "switch",
            id: item.id,
            botName: item.bot_name || `Бот #${item.bot_id}`,
            target: item.clone_strategy_name || "улучшенная стратегия",
            positions,
          });
          return;
        }
        // The counter is stale: positions were closed since the page loaded.
        await refreshImprovements();
      } catch (cause) {
        setNotice({ tone: "danger", text: errorMessage(cause) });
        return;
      } finally {
        setBusyKey(null);
      }
    }
    await applySwitch(item);
  }

  async function performRollback(switchId: number) {
    setBusyKey(`switch-rollback-${switchId}`);
    setNotice(null);
    try {
      const result = await api.rollbackSwitch(switchId);
      await refreshImprovements();
      setNotice({
        tone: "success",
        text: `Бот «${result.switch.bot_name || result.switch.bot_id}» возвращён на «${result.switch.to_strategy_name || result.switch.to_strategy_id}».`,
      });
    } catch (cause) {
      setNotice({ tone: "danger", text: errorMessage(cause) });
    } finally {
      setBusyKey(null);
    }
  }

  async function rejectImprovement(item: StrategyImprovement) {
    if (!window.confirm(`Отклонить автоулучшение для бота «${item.bot_name || item.bot_id}»?`)) return;
    setBusyKey(`improve-reject-${item.id}`);
    setNotice(null);
    try {
      await api.rejectImprovement(item.id);
      await refreshImprovements();
      setNotice({ tone: "info", text: "Предложение отклонено. Оригинальная стратегия не изменилась." });
    } catch (cause) {
      setNotice({ tone: "danger", text: errorMessage(cause) });
    } finally {
      setBusyKey(null);
    }
  }

  async function applyRollback(item: StrategySwitch) {
    if (
      !window.confirm(
        `Вернуть бота «${item.bot_name || item.bot_id}» на прежнюю стратегию «${item.from_strategy_name || item.from_strategy_id}»?`,
      )
    ) {
      return;
    }
    await performRollback(item.id);
  }

  async function rollbackSwitch(item: StrategySwitch) {
    if (item.open_positions > 0) {
      setBusyKey(`switch-check-${item.id}`);
      setNotice(null);
      try {
        const positions = await blockingPositions(item.bot_id);
        if (positions.length > 0) {
          setBlocking({
            kind: "rollback",
            id: item.id,
            botName: item.bot_name || `Бот #${item.bot_id}`,
            target: item.from_strategy_name || `стратегия #${item.from_strategy_id ?? "—"}`,
            positions,
          });
          return;
        }
        await refreshImprovements();
      } catch (cause) {
        setNotice({ tone: "danger", text: errorMessage(cause) });
        return;
      } finally {
        setBusyKey(null);
      }
    }
    await applyRollback(item);
  }

  /** Close every blocking position at the market, then apply the action. */
  async function closeBlockingAndApply() {
    if (!blocking) return;
    const action = blocking;
    setClosingBlocking(true);
    setNotice(null);
    try {
      const failed: string[] = [];
      for (const position of action.positions) {
        try {
          await api.closePosition(position.id);
        } catch (cause) {
          // Already closed elsewhere (e.g. by the engine's own stop/target):
          // that position no longer blocks the switch.
          if (cause instanceof ApiError && cause.status === 404) continue;
          failed.push(`${position.symbol}: ${errorMessage(cause)}`);
        }
      }
      if (failed.length > 0) {
        throw new Error(`Не удалось закрыть часть позиций — ${failed.join("; ")}`);
      }
      setBlocking(null);
      await refreshImprovements();
      if (action.kind === "switch") {
        await performSwitch(action.id);
      } else {
        await performRollback(action.id);
      }
    } catch (cause) {
      setNotice({ tone: "danger", text: errorMessage(cause) });
      // Reload so the list reflects positions that did close.
      await refreshImprovements().catch(() => undefined);
    } finally {
      setClosingBlocking(false);
    }
  }

  const pendingImprovements = improvements.filter((item) => item.status === "proposed");
  const historyImprovements = improvements.filter((item) => item.status !== "proposed" && item.status !== "running");

  return (
    <div>
      <PageHeader
        eyebrow="Стратегии"
        title="Стратегии и версии"
        description="ИИ сам разбирает результаты, создаёт улучшенную копию стратегии и предлагает переключить бота. Вы только подтверждаете переключение или возвращаете прежнюю стратегию, если что-то пошло не так."
      />

      {notice ? (
        <div className="mb-4">
          <Notice tone={notice.tone}>{notice.text}</Notice>
        </div>
      ) : null}
      {error ? (
        <div className="mb-4">
          <Notice tone="danger">{error}</Notice>
        </div>
      ) : null}

      {pendingImprovements.length > 0 ? (
        <Card className="mb-4">
          <CardHeader
            icon={<Sparkles size={16} />}
            title={`Автоулучшения ждут решения · ${pendingImprovements.length}`}
            description="Бот закрыл достаточно сделок для автопрогона: ИИ предложил изменения, они применены к копии стратегии. Оригинал не изменён — бот переключится только после подтверждения."
            action={
              <Button
                size="sm"
                variant="ghost"
                icon={<RefreshCw size={14} />}
                onClick={() => void refreshImprovements()}
              >
                Обновить
              </Button>
            }
          />
          <div className="space-y-3 px-5 py-4">
            {pendingImprovements.map((item) => (
              <div key={item.id} className="rounded-xl border border-line bg-panel-2/40 px-4 py-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-slate-100">
                        {item.bot_name || `Бот #${item.bot_id}`}
                      </span>
                      <Badge tone="info">предложение #{item.id}</Badge>
                      <span className="text-[11px] text-muted">{formatDate(item.created_at)}</span>
                    </div>
                    <p className="mt-1 text-xs text-slate-300">
                      {item.source_strategy_name || `Стратегия #${item.source_strategy_id}`} →{" "}
                      <span className="font-medium text-slate-100">
                        {item.clone_strategy_name || "улучшенная копия"}
                      </span>
                    </p>
                    <p className="mt-1 text-[11px] text-muted">
                      Закрыто с прошлого разбора: {item.closed_since}, убыточных: {item.losses_since}
                    </p>
                    {item.summary ? <p className="mt-2 text-xs text-slate-300">{item.summary}</p> : null}
                    {item.changes.length ? (
                      <ul className="mt-2 space-y-1 text-[11px] text-muted">
                        {item.changes.map((change) => (
                          <li key={change.path}>
                            <span className="text-slate-300">{change.label}:</span> {fmtValue(change.from)} →{" "}
                            <span className="text-slate-100">{fmtValue(change.to)}</span>
                            {change.reason ? ` — ${change.reason}` : ""}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    {item.open_positions > 0 ? (
                      <p className="mt-2 text-[11px] text-amber-300">
                        Открыто позиций: {item.open_positions} — они мешают переключению. Нажмите «Переключить бота», чтобы увидеть список и закрыть их.
                      </p>
                    ) : (
                      <p className="mt-2 text-[11px] text-muted">
                        Открытых позиций нет. Переключение произойдёт только по кнопке.
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="primary"
                      icon={<ArrowLeftRight size={14} />}
                      loading={busyKey === `improve-switch-${item.id}` || busyKey === `improve-check-${item.id}`}
                      onClick={() => void switchImprovement(item)}
                    >
                      Переключить бота
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<X size={14} />}
                      loading={busyKey === `improve-reject-${item.id}`}
                      onClick={() => void rejectImprovement(item)}
                    >
                      Отклонить
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      {switches.length > 0 ? (
        <Card className="mb-4">
          <CardHeader
            icon={<ArrowLeftRight size={16} />}
            title="История переключений стратегий"
            description="Каждое переключение на автоулучшение записывается вместе с прежней стратегией. Пока переключение не отменено и позиций нет, его можно вернуть одной кнопкой."
          />
          <div className="space-y-2 px-5 py-4">
            {switches.slice(0, 12).map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-line bg-panel-2/30 px-4 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-slate-100">
                      {item.bot_name || `Бот #${item.bot_id}`}
                    </span>
                    <Badge tone={item.reverted_at ? "warning" : item.can_rollback ? "success" : "neutral"}>
                      {item.reverted_at
                        ? "возвращено"
                        : item.source === "rollback"
                          ? "возврат"
                          : "активно"}
                    </Badge>
                    <span className="text-[11px] text-muted">{formatDate(item.created_at)}</span>
                  </div>
                  <p className="mt-1 text-xs text-slate-300">
                    {item.from_strategy_name || `#${item.from_strategy_id ?? "—"}`} →{" "}
                    {item.to_strategy_name || `#${item.to_strategy_id}`}
                  </p>
                  {item.open_positions > 0 && item.can_rollback ? (
                    <p className="mt-1 text-[11px] text-amber-300">
                      Открыто позиций: {item.open_positions} — они мешают возврату. Нажмите «Вернуть прежнюю стратегию», чтобы увидеть список и закрыть их.
                    </p>
                  ) : null}
                </div>
                {item.can_rollback ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<RotateCcw size={13} />}
                    loading={busyKey === `switch-rollback-${item.id}` || busyKey === `switch-check-${item.id}`}
                    onClick={() => void rollbackSwitch(item)}
                  >
                    Вернуть прежнюю стратегию
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      {historyImprovements.length > 0 ? (
        <Card className="mb-4">
          <CardHeader
            icon={<Sparkles size={16} />}
            title="Журнал автоулучшений"
            description="Последние автоматические разборы: без изменений, отклонённые, ошибочные и возвращённые."
          />
          <div className="space-y-2 px-5 py-4">
            {historyImprovements.slice(0, 8).map((item) => (
              <div key={item.id} className="rounded-xl border border-line bg-panel-2/30 px-4 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-slate-100">
                    {item.bot_name || `Бот #${item.bot_id}`}
                  </span>
                  <Badge
                    tone={
                      item.status === "failed"
                        ? "danger"
                        : item.status === "switched"
                          ? "success"
                          : item.status === "rejected" || item.status === "reverted"
                            ? "warning"
                            : "neutral"
                    }
                  >
                    {IMPROVEMENT_LABELS[item.status] ?? item.status}
                  </Badge>
                  <span className="text-[11px] text-muted">{formatDate(item.resolved_at || item.created_at)}</span>
                </div>
                <p className="mt-1 text-[11px] text-muted">
                  {item.source_strategy_name || `#${item.source_strategy_id}`}
                  {item.clone_strategy_name ? ` → ${item.clone_strategy_name}` : ""}
                  {item.note ? ` · ${item.note}` : ""}
                </p>
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      {loading ? (
        <Card>
          <div className="px-5 py-8 text-sm text-muted">Загружаю стратегии…</div>
        </Card>
      ) : strategies.length === 0 ? (
        <EmptyState
          icon={<Layers size={22} />}
          title="Стратегий пока нет"
          description="Создайте стратегию на странице «Бэктест» или через API — здесь появятся её версии и кнопки управления."
        />
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {strategies.map((strategy) => (
            <Card key={strategy.id}>
              <CardHeader
                icon={<Layers size={16} />}
                title={strategy.name}
                description={
                  strategy.description ||
                  (strategy.kind === "adaptive"
                    ? "AdaptiveTrend"
                    : strategy.kind === "profile"
                      ? "Профили монет (B)"
                      : strategy.kind === "style"
                        ? `Стиль: ${STYLE_NAMES[strategy.params.style ?? ""] ?? "—"}`
                        : "Classic")
                }
                action={
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={isAdaptiveKind(strategy) ? "info" : "neutral"}>
                      {strategy.kind === "profile"
                        ? "Профили"
                        : strategy.kind === "style"
                          ? "Стиль"
                          : strategy.kind === "adaptive"
                            ? "Adaptive"
                            : "Classic"}
                    </Badge>
                    {strategy.is_active ? <Badge tone="success">активна</Badge> : <Badge tone="warning">черновик</Badge>}
                  </div>
                }
              />
              <div className="space-y-3 px-5 py-4">
                <p className="text-xs text-muted">{strategySummary(strategy)}</p>
                {strategy.updated_at ? (
                  <p className="text-[11px] text-muted">Обновлена: {formatDate(strategy.updated_at)}</p>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<History size={14} />}
                    onClick={() => void openVersions(strategy)}
                  >
                    История версий
                  </Button>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}

      {/* --- Version history modal --- */}
      <Modal
        open={versionsTarget !== null}
        onClose={() => setVersionsTarget(null)}
        title={versionsTarget ? `История версий · ${versionsTarget.name}` : "История версий"}
        description="Каждое сохранение и применение предложения ИИ — отдельная версия. Откат тоже сохраняет текущее состояние, так что вернуться назад можно всегда."
        width="max-w-2xl"
      >
        {versionsLoading ? (
          <p className="text-sm text-muted">Загружаю историю…</p>
        ) : versions.length === 0 ? (
          <p className="text-sm text-muted">Версий пока нет.</p>
        ) : (
          <div className="space-y-3">
            {versions.map((version, index) => (
              <div key={version.id} className="rounded-xl border border-line bg-panel-2/40 px-4 py-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-slate-100">#{version.id}</span>
                      <Badge tone={index === 0 ? "success" : "neutral"}>
                        {index === 0 ? "текущая" : SOURCE_LABELS[version.source] ?? version.source}
                      </Badge>
                      <span className="text-[11px] text-muted">{formatDate(version.created_at)}</span>
                    </div>
                    {version.note ? <p className="mt-1.5 text-xs text-slate-300">{version.note}</p> : null}
                  </div>
                  {index > 0 && versionsTarget ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<RotateCcw size={13} />}
                      loading={rollbackId === version.id}
                      onClick={() => void rollback(versionsTarget, version)}
                    >
                      Откатить
                    </Button>
                  ) : null}
                </div>
                {version.changes.length ? (
                  <ul className="mt-2 space-y-1 text-[11px] text-muted">
                    {version.changes.map((change) => (
                      <li key={change.path}>
                        <span className="text-slate-300">{change.label}:</span> {fmtValue(change.from)} → {fmtValue(change.to)}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-2 text-[11px] text-muted">Исходное состояние без изменений.</p>
                )}
              </div>
            ))}
          </div>
        )}
      </Modal>
      {/* --- Open positions blocking a strategy switch/rollback --- */}
      <Modal
        open={blocking !== null}
        onClose={() => {
          if (!closingBlocking) setBlocking(null);
        }}
        title={blocking ? `Открытые позиции мешают ${blocking.kind === "switch" ? "переключению" : "возврату"} стратегии` : "Открытые позиции"}
        description={
          blocking
            ? `Бот «${blocking.botName}» держит ${blocking.positions.length} позиц. Текущая стратегия управляет ими. Чтобы применить «${blocking.target}», их нужно закрыть по рынку.`
            : undefined
        }
        width="max-w-2xl"
        footer={
          blocking ? (
            <>
              <Button variant="secondary" disabled={closingBlocking} onClick={() => setBlocking(null)}>
                Отмена
              </Button>
              <Button
                variant="danger"
                loading={closingBlocking}
                onClick={() => void closeBlockingAndApply()}
              >
                Закрыть все по рынку и {blocking.kind === "switch" ? "переключить" : "вернуть стратегию"}
              </Button>
            </>
          ) : null
        }
      >
        {blocking ? (
          <div className="space-y-3">
            <Notice tone="warning">
              Закрытие идёт по рыночной цене и необратимо: позиции закроются с текущим результатом (PnL, комиссии), после чего стратегия сменится. Если закрывать не хотите — нажмите «Отмена», предложение останется ждать.
            </Notice>
            <div className="overflow-hidden rounded-xl border border-line">
              <table className="w-full text-left text-xs">
                <thead className="bg-panel-2/60 text-[11px] uppercase tracking-wide text-muted">
                  <tr>
                    <th className="px-3 py-2">Монета</th>
                    <th className="px-3 py-2 text-right">Количество</th>
                    <th className="px-3 py-2 text-right">Вход</th>
                    <th className="px-3 py-2 text-right">Стоп / Тейк</th>
                    <th className="px-3 py-2 text-right">Открыта</th>
                  </tr>
                </thead>
                <tbody>
                  {blocking.positions.map((position) => (
                    <tr key={position.id} className="border-t border-line">
                      <td className="px-3 py-2 font-medium text-slate-100">{position.symbol}</td>
                      <td className="px-3 py-2 text-right">{formatAmount(position.amount)}</td>
                      <td className="px-3 py-2 text-right">{formatPrice(position.avg_price)}</td>
                      <td className="px-3 py-2 text-right text-muted">
                        {position.stop_loss ? formatPrice(position.stop_loss) : "—"} /{" "}
                        {position.take_profit ? formatPrice(position.take_profit) : "—"}
                      </td>
                      <td className="px-3 py-2 text-right text-muted">
                        {position.opened_at ? formatDate(position.opened_at) : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
