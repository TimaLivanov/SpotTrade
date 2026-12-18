"use client";

import { useEffect, useState } from "react";
import {
  BellRing,
  Bot,
  CheckCircle2,
  FlaskConical,
  HelpCircle,
  RefreshCw,
  Send,
  Server,
  Settings,
  ShieldCheck,
  TriangleAlert,
  Zap,
} from "lucide-react";
import { api, errorMessage, getApiBaseUrl } from "@/lib/api";
import { HelpSections } from "@/components/HelpSections";
import type { NotifyKind, NotifyKindState, Overview, TelegramStatus, TradingMode, TradingModeState } from "@/lib/types";
import { cn, formatDate } from "@/lib/utils";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardHeader } from "@/components/ui/Card";
import { Notice } from "@/components/ui/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { Switch } from "@/components/ui/Switch";

type NoticeState = { tone: "success" | "warning" | "danger" | "info"; text: string } | null;

export default function SettingsPage() {
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [overview, setOverview] = useState<Overview | null>(null);
  const [telegram, setTelegram] = useState<TelegramStatus | null>(null);
  const [telegramError, setTelegramError] = useState("");
  const [tradingMode, setTradingMode] = useState<TradingModeState | null>(null);
  const [modeBusy, setModeBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [testing, setTesting] = useState(false);
  const [notifyKinds, setNotifyKinds] = useState<NotifyKindState[]>([]);
  const [notifyBusy, setNotifyBusy] = useState<NotifyKind | null>(null);
  const [notice, setNotice] = useState<NoticeState>(null);

  const tradingEnabled = settings.trading_enabled !== "0";
  const dryRun = tradingMode ? tradingMode.effective === "demo" : settings.dry_run === "1";
  const apiHost = getApiBaseUrl().replace(/^https?:\/\//, "").split("/")[0];

  async function load() {
    setLoading(true);
    try {
      const [settingsResult, overviewResult, telegramResult, modeResult, notifyResult] =
        await Promise.allSettled([
          api.getSettings(),
          api.overview(),
          api.telegramStatus(),
          api.tradingMode(),
          api.notifySettings(),
        ]);

      if (settingsResult.status === "fulfilled") setSettings(settingsResult.value);
      if (overviewResult.status === "fulfilled") setOverview(overviewResult.value);
      if (modeResult.status === "fulfilled") setTradingMode(modeResult.value);
      if (notifyResult.status === "fulfilled") setNotifyKinds(notifyResult.value.kinds);

      if (telegramResult.status === "fulfilled") {
        setTelegram(telegramResult.value);
        setTelegramError("");
      } else {
        setTelegram(null);
        setTelegramError(errorMessage(telegramResult.reason));
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function toggleNotify(kind: NotifyKind, enabled: boolean) {
    setNotifyKinds((current) => current.map((k) => (k.kind === kind ? { ...k, enabled } : k)));
    setNotifyBusy(kind);
    try {
      await api.setNotify(kind, enabled);
    } catch (error) {
      setNotifyKinds((current) => current.map((k) => (k.kind === kind ? { ...k, enabled: !enabled } : k)));
      setNotice({ tone: "danger", text: errorMessage(error) });
    } finally {
      setNotifyBusy(null);
    }
  }

  async function toggleTrading(value: boolean) {
    setSettings((current) => ({ ...current, trading_enabled: value ? "1" : "0" }));
    try {
      await api.setSettings({ trading_enabled: value ? "1" : "0" });
      setNotice({
        tone: value ? "success" : "warning",
        text: value
          ? "Торговля включена. Боты снова смогут открывать сделки."
          : "Kill switch: торговля выключена, новые сделки открываться не будут.",
      });
    } catch (error) {
      setSettings((current) => ({ ...current, trading_enabled: value ? "0" : "1" }));
      setNotice({ tone: "danger", text: errorMessage(error) });
    }
  }

  async function switchMode(next: TradingMode) {
    if (next === tradingMode?.mode) return;
    if (next === "live") {
      const confirmed = window.confirm(
        "Включить реальную торговлю?\n\nОрдера будут уходить на биржу с реальными деньгами. " +
          "В стратегии тоже должен быть выбран режим «Реальная торговля».",
      );
      if (!confirmed) return;
    }
    setModeBusy(true);
    setNotice(null);
    try {
      const state = await api.setTradingMode(next);
      setTradingMode(state);
      setNotice({
        tone: next === "live" ? "warning" : "success",
        text:
          next === "live"
            ? "Включён режим реальной торговли. Проверьте, что стратегия тоже в режиме «Реальная торговля»."
            : "Включён демо-режим. Ордера на биржу не отправляются.",
      });
    } catch (error) {
      setNotice({ tone: "danger", text: errorMessage(error) });
    } finally {
      setModeBusy(false);
    }
  }

  async function testTelegram() {
    setTesting(true);
    setNotice(null);
    try {
      const result = await api.telegramTest();
      setNotice({
        tone: result.ok ? "success" : "danger",
        text: result.ok
          ? `Тестовое сообщение отправлено в чат ${result.chat_id}.`
          : `Telegram не доставил сообщение в чат ${result.chat_id}: ${result.error || "неизвестная ошибка"}. Откройте бота и нажмите /start, затем повторите.`,
      });
    } catch (error) {
      setNotice({ tone: "danger", text: errorMessage(error) });
    } finally {
      setTesting(false);
    }
  }

  const botUsername = telegram?.bot?.username ? `@${telegram.bot.username}` : "неизвестен";
  const webhookOk = Boolean(telegram?.webhook?.url);
  const chatBound = Boolean(telegram?.admin_chat_id);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Система"
        title="Настройки"
        description="Состояние движка, защита от случайной торговли и привязка Telegram-бота."
        actions={
          <Button variant="secondary" icon={<RefreshCw size={16} />} onClick={() => void load()}>
            Обновить
          </Button>
        }
      />

      {notice ? (
        <Notice tone={notice.tone}>
          <span className="flex items-center justify-between gap-4">
            {notice.text}
            <button type="button" onClick={() => setNotice(null)} className="shrink-0 opacity-60 hover:opacity-100">
              Скрыть
            </button>
          </span>
        </Notice>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card className="p-5">
          <p className="text-[11px] uppercase tracking-wider text-muted">Торговля</p>
          <p className={cn("mt-2 text-lg font-semibold", tradingEnabled ? "text-emerald-300" : "text-red-300")}>
            {tradingEnabled ? "Включена" : "Выключена"}
          </p>
          <p className="mt-1 text-[11px] text-muted">Глобальный kill switch</p>
        </Card>
        <Card className="p-5">
          <p className="text-[11px] uppercase tracking-wider text-muted">Режим ордеров</p>
          <p className={cn("mt-2 text-lg font-semibold", dryRun ? "text-amber-300" : "text-red-300")}>
            {dryRun ? "Демо" : "Реальный"}
          </p>
          <p className="mt-1 text-[11px] text-muted">
            {tradingMode?.env_forced ? "DRY_RUN принудительно" : "выбрано в настройках"}
          </p>
        </Card>
        <Card className="p-5">
          <p className="text-[11px] uppercase tracking-wider text-muted">Боты</p>
          <p className="mt-2 text-lg font-semibold text-white">
            {overview ? `${overview.bots.running} / ${overview.bots.total}` : "—"}
          </p>
          <p className="mt-1 text-[11px] text-muted">запущено / всего</p>
        </Card>
        <Card className="p-5">
          <p className="text-[11px] uppercase tracking-wider text-muted">Telegram</p>
          <p className={cn("mt-2 text-lg font-semibold", chatBound ? "text-emerald-300" : "text-amber-300")}>
            {chatBound ? "Привязан" : "Не привязан"}
          </p>
          <p className="mt-1 text-[11px] text-muted">{botUsername}</p>
        </Card>
      </div>

      <Card>
        <CardHeader
          title="Режим торговли"
          description="Один переключатель для всех ботов: виртуальные деньги или реальные ордера."
          icon={<Zap size={16} />}
        />
        <div className="space-y-3 px-5 py-5">
          <div className="grid gap-3 sm:grid-cols-2">
            <button
              type="button"
              disabled={modeBusy}
              onClick={() => void switchMode("demo")}
              className={cn(
                "rounded-xl border p-4 text-left transition-colors disabled:opacity-60",
                tradingMode?.mode === "demo"
                  ? "border-amber-400/50 bg-amber-400/10"
                  : "border-line bg-panel-2/40 hover:border-amber-400/30",
              )}
            >
              <div className="flex items-center gap-2.5">
                <span
                  className={cn(
                    "flex h-9 w-9 items-center justify-center rounded-lg border",
                    tradingMode?.mode === "demo"
                      ? "border-amber-400/40 bg-amber-400/15 text-amber-300"
                      : "border-line bg-panel-2 text-muted",
                  )}
                >
                  <FlaskConical size={17} />
                </span>
                <div>
                  <p className="text-sm font-semibold text-slate-100">Демо-режим</p>
                  <p className="text-[11px] text-muted">Виртуальные деньги, ордера не уходят</p>
                </div>
              </div>
              <p className="mt-3 text-[11px] leading-relaxed text-muted">
                Сделки записываются в журнал, PnL считается виртуально. Стартовый баланс задаётся
                в стратегии (по умолчанию 1000 USDT). Риска для реальных средств нет.
              </p>
            </button>

            <button
              type="button"
              disabled={modeBusy || Boolean(tradingMode?.env_forced)}
              onClick={() => void switchMode("live")}
              className={cn(
                "rounded-xl border p-4 text-left transition-colors disabled:opacity-60",
                tradingMode?.mode === "live"
                  ? "border-red-400/50 bg-red-400/10"
                  : "border-line bg-panel-2/40 hover:border-red-400/30",
              )}
            >
              <div className="flex items-center gap-2.5">
                <span
                  className={cn(
                    "flex h-9 w-9 items-center justify-center rounded-lg border",
                    tradingMode?.mode === "live"
                      ? "border-red-400/40 bg-red-400/15 text-red-300"
                      : "border-line bg-panel-2 text-muted",
                  )}
                >
                  <Zap size={17} />
                </span>
                <div>
                  <p className="text-sm font-semibold text-slate-100">Реальная торговля</p>
                  <p className="text-[11px] text-muted">Настоящие ордера на бирже</p>
                </div>
              </div>
              <p className="mt-3 text-[11px] leading-relaxed text-muted">
                Требуются рабочие API-ключи, положительный баланс USDT и режим «Реальная торговля»
                в самой стратегии. Включайте только после проверки в демо.
              </p>
            </button>
          </div>

          {tradingMode?.env_forced ? (
            <Notice tone="warning">
              На сервере включён предохранитель <code className="rounded bg-white/10 px-1">DRY_RUN=true</code>.
              Пока он включён, даже режим «Реальная торговля» работает как демо. Чтобы кнопка
              заработала, выставите <code className="rounded bg-white/10 px-1">DRY_RUN=false</code> и
              перезапустите Worker.
            </Notice>
          ) : tradingMode?.mode === "live" ? (
            <Notice tone="danger">
              Включён реальный режим. Боты с режимом «Реальная торговля» могут отправлять ордера
              на биржу. Убедитесь, что сумма риска на сделку и дневной лимит убытка настроены верно.
            </Notice>
          ) : (
            <Notice tone="info">
              Сейчас демо-режим. Реальные ордера не отправляются. Переключиться можно в любой
              момент, но для реальной сделки стратегия тоже должна быть в режиме «Реальная торговля».
            </Notice>
          )}
        </div>
      </Card>

      <div className="grid gap-5 xl:grid-cols-2">
        <Card>
          <CardHeader
            title="Торговый движок"
            description="Глобальные предохранители. Действуют на всех ботов."
            icon={<Settings size={16} />}
          />
          <div className="space-y-3 px-5 py-5">
            <div className="flex items-center justify-between gap-4 rounded-xl border border-line bg-panel-2/60 px-3.5 py-3">
              <div>
                <p className="text-xs font-medium text-slate-200">Торговля включена</p>
                <p className="mt-0.5 text-[11px] text-muted">
                  Выключи, чтобы срочно остановить открытие новых сделок.
                </p>
              </div>
              <Switch checked={tradingEnabled} onChange={(value) => void toggleTrading(value)} label="Торговля" />
            </div>

            <div className="rounded-xl border border-line bg-panel-2/40 px-3.5 py-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-xs font-medium text-slate-200">DRY_RUN на сервере</p>
                  <p className="mt-0.5 text-[11px] text-muted">
                    Аппаратный предохранитель поверх кнопки режима.
                  </p>
                </div>
                <Badge tone={tradingMode?.env_forced ? "warning" : "success"} dot>
                  {tradingMode?.env_forced ? "включён" : "снят"}
                </Badge>
              </div>
              {tradingMode?.env_forced ? (
                <p className="mt-3 flex items-start gap-2 text-[11px] leading-relaxed text-amber-200/90">
                  <TriangleAlert size={14} className="mt-0.5 shrink-0" />
                  Пока <code className="rounded bg-white/10 px-1">DRY_RUN=true</code>, все сделки
                  виртуальные. Переключатель режима выше не сможет включить реальные ордера.
                </p>
              ) : (
                <p className="mt-3 flex items-start gap-2 text-[11px] leading-relaxed text-emerald-200/90">
                  <ShieldCheck size={14} className="mt-0.5 shrink-0" />
                  Предохранитель снят. Итоговый режим выбирается кнопками «Демо» / «Реальная
                  торговля» выше и режимом в стратегии.
                </p>
              )}
            </div>

            <div className="rounded-xl border border-line bg-panel-2/40 px-3.5 py-3 text-[11px] text-muted">
              <p className="flex items-center gap-2 text-slate-300">
                <Server size={14} className="text-accent" />
                API: <span className="font-mono text-[10px]">{apiHost}</span>
              </p>
              <p className="mt-2 flex items-center gap-2 text-slate-300">
                <Bot size={14} className="text-accent" />
                ИИ: Groq · модель настраивается на сервере
              </p>
            </div>
          </div>
        </Card>

        <Card>
          <CardHeader
            title="Telegram-бот"
            description="Уведомления о сигналах, сделках и ошибках."
            icon={<BellRing size={16} />}
            action={
              <Button
                variant="secondary"
                size="sm"
                icon={<Send size={14} />}
                loading={testing}
                disabled={!chatBound}
                onClick={() => void testTelegram()}
              >
                Тест
              </Button>
            }
          />
          <div className="space-y-3 px-5 py-5">
            {telegramError ? (
              <Notice tone="danger">Не удалось получить статус Telegram: {telegramError}</Notice>
            ) : loading ? (
              <p className="text-xs text-muted">Загрузка…</p>
            ) : (
              <>
                <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-panel-2/40 px-3.5 py-3">
                  <div>
                    <p className="text-xs font-medium text-slate-200">Бот</p>
                    <p className="mt-0.5 text-[11px] text-muted">{botUsername}</p>
                  </div>
                  <Badge tone={telegram?.bot ? "success" : "danger"} dot>
                    {telegram?.bot ? "найден" : "нет связи"}
                  </Badge>
                </div>

                <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-panel-2/40 px-3.5 py-3">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-slate-200">Webhook</p>
                    <p className="mt-0.5 truncate text-[11px] text-muted" title={telegram?.webhook?.url || ""}>
                      {telegram?.webhook?.url || "не установлен"}
                    </p>
                  </div>
                  <Badge tone={webhookOk ? "success" : "warning"} dot>
                    {webhookOk ? "активен" : "нет"}
                  </Badge>
                </div>

                <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-panel-2/40 px-3.5 py-3">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-slate-200">Чат для уведомлений</p>
                    <p className="mt-0.5 text-[11px] text-muted">
                      {telegram?.admin_chat_id ? `ID ${telegram.admin_chat_id}` : "ещё не привязан"}
                    </p>
                  </div>
                  <Badge tone={chatBound ? "success" : "warning"} dot>
                    {chatBound ? "привязан" : "ожидает"}
                  </Badge>
                </div>

                {telegram?.webhook?.pending_update_count ? (
                  <p className="text-[11px] text-amber-200/90">
                    В очереди webhook: {telegram.webhook.pending_update_count} обновлений.
                    {telegram.webhook.last_error_message ? ` Последняя ошибка: ${telegram.webhook.last_error_message}` : ""}
                  </p>
                ) : null}

                {!chatBound ? (
                  <Notice tone="info">
                    <span className="flex items-start gap-2">
                      <CheckCircle2 size={15} className="mt-0.5 shrink-0" />
                      <span>
                        Открой <b>{botUsername}</b> в Telegram и отправь команду <b>/start</b> — этот чат
                        автоматически станет получателем уведомлений. Затем нажми «Тест».
                      </span>
                    </span>
                  </Notice>
                ) : (
                  <p className="text-[11px] text-muted">
                    Уведомления о сигналах, сделках, стопах и ошибках приходят в привязанный чат.
                    {telegram?.webhook?.last_error_date
                      ? ` Последняя ошибка webhook: ${formatDate(
                          new Date(telegram.webhook.last_error_date * 1000).toISOString(),
                        )}.`
                      : ""}
                  </p>
                )}
              </>
            )}
          </div>
        </Card>

        <Card>
          <CardHeader
            title="Уведомления"
            description="Какие сообщения присылать в Telegram. Каждая сделка — одна карточка с ценой, количеством, стопом и тейком."
            icon={<BellRing size={16} />}
          />
          <div className="space-y-2 px-5 py-5">
            {loading && notifyKinds.length === 0 ? (
              <p className="text-xs text-muted">Загрузка…</p>
            ) : notifyKinds.length === 0 ? (
              <Notice tone="warning">Не удалось загрузить настройки уведомлений.</Notice>
            ) : (
              notifyKinds.map((item) => (
                <div
                  key={item.kind}
                  className="flex items-center justify-between gap-4 rounded-xl border border-line bg-panel-2/60 px-3.5 py-3"
                >
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-slate-200">{item.title}</p>
                    <p className="mt-0.5 text-[11px] text-muted">{item.description}</p>
                  </div>
                  <Switch
                    checked={item.enabled}
                    disabled={notifyBusy === item.kind}
                    onChange={(value) => void toggleNotify(item.kind, value)}
                    label={item.title}
                  />
                </div>
              ))
            )}
          </div>
        </Card>
      </div>

      <Notice tone="info">
        Ключи бирж хранятся в зашифрованном виде. Не давай API-ключам право вывода средств — для
        спотовой торговли достаточно прав Spot Trading и Read.
      </Notice>

      <Card>
        <CardHeader
          title="Справка"
          description="Как работает терминал: разделы, демо-режим, боты, безопасность"
          icon={<HelpCircle size={16} />}
        />
        <div className="px-5 pb-5">
          <HelpSections />
        </div>
      </Card>
    </div>
  );
}
