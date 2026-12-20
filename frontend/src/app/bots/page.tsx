"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Bot as BotIcon, Pencil, Play, Plus, RefreshCw, Square, Trash2, Wand2 } from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import type { AutoSelectCount, Bot, BotMode, ExchangeAccount, Strategy } from "@/lib/types";
import { formatDate, statusLabel } from "@/lib/utils";
import { Badge, StatusBadge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardHeader } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { Modal } from "@/components/ui/Modal";
import { Notice } from "@/components/ui/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { SelectField, TextField } from "@/components/ui/Form";
import { SymbolPicker } from "@/components/SymbolPicker";
import { AutoSelectComposition } from "@/components/AutoSelectComposition";

/**
 * The knobs a bot actually trades with, read from its strategy row. Shown on
 * the bot card so the user does not have to remember which strategy carries
 * which strength window or whether the BTC filters are on.
 */
function StrategyFacts({ strategy }: { strategy: Strategy | undefined }) {
  const a = strategy?.params?.indicators?.adaptive;
  if (!a) return null;
  const btcOff = a.btcGate === false;
  const styleNames: Record<string, string> = { trend: "Тренд", momentum: "Импульс", flat: "Флэт", avoid: "Не торговать" };
  const items: Array<{ text: string; tone?: "warn" | "ok" }> = [
    { text: `сила к BTC: ${a.rsDays} дн.` },
    { text: `трейлинг ${a.atrMult}×ATR` },
    { text: `стоп ${a.initialStopMult}×ATR` },
  ];
  if (strategy?.kind === "profile") items.unshift({ text: "профиль по стилю монеты", tone: "ok" });
  if (strategy?.kind === "style") items.unshift({ text: `стиль: ${styleNames[strategy.params.style ?? ""] ?? "—"}`, tone: "ok" });
  if (a.coinMomentumDays > 0) items.push({ text: `монета в плюсе за ${a.coinMomentumDays} дн.` });
  if (a.regimeDays > 0) {
    items.push(
      btcOff
        ? { text: "фильтры BTC выкл (эксперимент)", tone: "warn" }
        : { text: `режим BTC ${a.regimeDays} дн. ±${a.regimeBullPct}%`, tone: "ok" },
    );
  }
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {items.map((item) => (
        <span
          key={item.text}
          className={
            item.tone === "warn"
              ? "rounded border border-amber-400/30 bg-amber-400/10 px-1.5 py-0.5 text-[10px] text-amber-300"
              : item.tone === "ok"
                ? "rounded border border-emerald-400/25 bg-emerald-400/10 px-1.5 py-0.5 text-[10px] text-emerald-300"
                : "rounded border border-line bg-white/[0.03] px-1.5 py-0.5 text-[10px] text-muted"
          }
        >
          {item.text}
        </span>
      ))}
    </div>
  );
}

interface BotForm {
  name: string;
  mode: BotMode;
  exchangeAccountId: string;
  strategyId: string;
  /** The daily review re-picks the coins; when off, `symbols` is the fixed list. */
  autoSelect: boolean;
  autoSelectCount: AutoSelectCount;
  autoSelectDisjoint: boolean;
  strengthWindow: 7 | 15 | 30;
  symbols: string[];
}

const emptyForm: BotForm = {
  name: "",
  mode: "ai",
  exchangeAccountId: "",
  strategyId: "",
  autoSelect: true,
  autoSelectCount: 20,
  autoSelectDisjoint: true,
  strengthWindow: 15,
  symbols: [],
};

const MODE_LABELS: Record<string, string> = {
  ai: "ИИ + индикаторы",
  signal: "По сигналам",
  copy: "Копирование",
};

export default function BotsPage() {
  const [bots, setBots] = useState<Bot[]>([]);
  const [exchanges, setExchanges] = useState<ExchangeAccount[]>([]);
  const [strategies, setStrategies] = useState<Strategy[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  /** Bot being edited; null = the modal creates a new one. */
  const [editing, setEditing] = useState<Bot | null>(null);
  const [form, setForm] = useState<BotForm>(emptyForm);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  // Rejected strategies sit in drafts: a new bot cannot pick one, and bots that
  // already reference one are flagged in the table.
  const activeStrategies = useMemo(() => strategies.filter((s) => Boolean(s.is_active)), [strategies]);
  const draftStrategyIds = useMemo(() => new Set(strategies.filter((s) => !s.is_active).map((s) => s.id)), [strategies]);
  const strategyById = useMemo(() => new Map(strategies.map((s) => [s.id, s])), [strategies]);
  const [notice, setNotice] = useState<{ tone: "success" | "danger" | "warning"; text: string } | null>(null);

  async function load() {
    setLoading(true);
    try {
      const [botRows, exchangeRows, strategyRows] = await Promise.all([
        api.listBots(),
        api.listExchanges(),
        api.listStrategies(),
      ]);
      setBots(botRows.map((bot) => ({
        ...bot,
        symbols: Array.isArray(bot.symbols) ? bot.symbols : [],
        auto_select_result: bot.auto_select_result
          ? {
              ...bot.auto_select_result,
              symbols: Array.isArray(bot.auto_select_result.symbols) ? bot.auto_select_result.symbols : [],
              added: Array.isArray(bot.auto_select_result.added) ? bot.auto_select_result.added : [],
              removed: Array.isArray(bot.auto_select_result.removed) ? bot.auto_select_result.removed : [],
              held: Array.isArray(bot.auto_select_result.held) ? bot.auto_select_result.held : [],
              composition: Array.isArray(bot.auto_select_result.composition) ? bot.auto_select_result.composition : [],
            }
          : null,
      })));
      setExchanges(exchangeRows);
      setStrategies(strategyRows);
      if (exchangeRows.length) {
        setForm((current) =>
          current.exchangeAccountId ? current : { ...current, exchangeAccountId: String(exchangeRows[0].id) },
        );
      }
      if (strategyRows.length) {
        setForm((current) =>
          current.strategyId ? current : { ...current, strategyId: String(strategyRows[0].id) },
        );
      }
    } catch (error) {
      setNotice({ tone: "danger", text: `Не удалось загрузить данные: ${errorMessage(error)}` });
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  function openCreate() {
    setEditing(null);
    setForm((current) => ({
      ...emptyForm,
      exchangeAccountId: current.exchangeAccountId || (exchanges[0] ? String(exchanges[0].id) : ""),
      strategyId: current.strategyId || (activeStrategies[0] ? String(activeStrategies[0].id) : ""),
    }));
    setFormError("");
    setModalOpen(true);
  }

  function openEdit(bot: Bot) {
    const storedWindow = Number((bot.config as any)?.strengthWindow);
    setEditing(bot);
    setForm({
      name: bot.name,
      mode: bot.mode,
      exchangeAccountId: String(bot.exchange_account_id),
      strategyId: bot.strategy_id ? String(bot.strategy_id) : "",
      autoSelect: Boolean(bot.auto_select),
      autoSelectCount: bot.auto_select_count === 10 ? 10 : 20,
      autoSelectDisjoint: Boolean(bot.auto_select_disjoint),
      strengthWindow: storedWindow === 7 ? 7 : storedWindow === 30 ? 30 : 15,
      symbols: bot.symbols ?? [],
    });
    setFormError("");
    setModalOpen(true);
  }

  // The venue of the selected account drives which pair list the picker shows.
  const selectedExchange = useMemo(
    () => exchanges.find((exchange) => String(exchange.id) === form.exchangeAccountId)?.exchange ?? "bybit",
    [exchanges, form.exchangeAccountId],
  );

  async function submitBot(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const selectedStrategy = form.strategyId ? strategies.find((s) => String(s.id) === form.strategyId) : undefined;
    const botName = selectedStrategy?.name ?? form.name.trim();
    if (!botName) {
      setFormError("Укажите название бота");
      return;
    }
    if (!form.exchangeAccountId) {
      setFormError("Сначала подключите биржу на странице «Биржи»");
      return;
    }
    if (!form.autoSelect && !form.symbols.length) {
      setFormError("Выберите хотя бы одну монету или включите автоподбор");
      return;
    }
    setFormError("");
    setSaving(true);
    try {
      const payload = {
        name: botName,
        mode: form.mode,
        exchange_account_id: Number(form.exchangeAccountId),
        symbols: form.autoSelect ? [] : form.symbols,
        strategy_id: form.strategyId ? Number(form.strategyId) : null,
        auto_select: form.autoSelect,
        auto_select_count: form.autoSelectCount,
        auto_select_disjoint: form.autoSelectDisjoint,
      };
      const saved = editing
        ? await api.updateBot(editing.id, payload)
        : await api.createBot(payload);
      setBots((current) =>
        editing
          ? current.map((item) => (item.id === saved.id ? { ...item, ...saved } : item))
          : [saved, ...current],
      );
      setModalOpen(false);
      setEditing(null);
      const dropped = saved.dropped_symbols ?? [];
      const verb = editing ? "обновлён" : "создан";
      const picked = saved.auto_select_result;
      const notes: string[] = [];
      if (dropped.length) notes.push(`убраны монеты, которых нет на бирже: ${dropped.join(", ")}`);
      if (saved.autoselect_error) notes.push(saved.autoselect_error);
      else if (picked) {
        notes.push(
          picked.added.length || picked.removed.length
            ? `автоподбор: +${picked.added.length} / −${picked.removed.length}, состав ${picked.symbols.length} монет`
            : `автоподбор: ${picked.note ?? "состав не изменился"}, ${picked.symbols.length} монет`,
        );
      }
      setNotice({
        tone: dropped.length || saved.autoselect_error ? "warning" : "success",
        text: `Бот «${saved.name}» ${verb}${notes.length ? ` — ${notes.join("; ")}` : ""}.${editing ? "" : " Нажми «Запустить»."}`,
      });
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  /** Re-pick the bot's coins now (same rules as the daily review). */
  async function reviewNow(bot: Bot) {
    setBusyId(bot.id);
    setNotice(null);
    try {
      const result = await api.botAutoSelect(bot.id);
      setBots((current) =>
        current.map((item) =>
          item.id === bot.id
            ? { ...item, symbols: result.symbols, auto_select_at: result.at, auto_select_result: result }
            : item,
        ),
      );
      setNotice({
        tone: "success",
        text:
          result.added.length || result.removed.length
            ? `Автоподбор «${bot.name}»: добавлено ${result.added.map((c) => c.symbol).join(", ") || "—"}; убрано ${
                result.removed.map((c) => c.symbol).join(", ") || "—"
              }. Состав: ${result.symbols.length} монет.`
            : `Автоподбор «${bot.name}»: ${result.note ?? "состав не изменился"}. Состав: ${result.symbols.length} монет.`,
      });
    } catch (error) {
      setNotice({ tone: "danger", text: `Автоподбор не выполнен: ${errorMessage(error)}` });
    } finally {
      setBusyId(null);
    }
  }

  async function toggle(bot: Bot) {
    setBusyId(bot.id);
    setNotice(null);
    try {
      if (bot.status === "running") {
        await api.stopBot(bot.id);
        setBots((current) =>
          current.map((item) => (item.id === bot.id ? { ...item, status: "stopped" } : item)),
        );
        setNotice({ tone: "success", text: `Бот «${bot.name}» остановлен.` });
      } else {
        await api.startBot(bot.id);
        setBots((current) =>
          current.map((item) => (item.id === bot.id ? { ...item, status: "running", last_error: null } : item)),
        );
        setNotice({
          tone: "success",
          text: `Бот «${bot.name}» запущен. Первый цикл уже выполняется.`,
        });
      }
    } catch (error) {
      setNotice({ tone: "danger", text: `Не удалось переключить бота: ${errorMessage(error)}` });
      await load();
    } finally {
      setBusyId(null);
    }
  }

  async function remove(bot: Bot) {
    if (!window.confirm(`Удалить бота «${bot.name}»?\n\nИстория его сделок сохранится, открытые позиции останутся в портфеле.`)) return;
    setBusyId(bot.id);
    try {
      await api.deleteBot(bot.id);
      setBots((current) => current.filter((item) => item.id !== bot.id));
      setNotice({ tone: "success", text: "Бот удалён." });
    } catch (error) {
      setNotice({ tone: "danger", text: errorMessage(error) });
    } finally {
      setBusyId(null);
    }
  }

  async function runCycle() {
    try {
      const result = await api.runEngine();
      setNotice({
        tone: result.errors.length ? "warning" : "success",
        text: `Цикл: ботов ${result.bots}, символов ${result.scanned}, сигналов ${result.signals}, сделок ${result.trades}${
          result.errors.length ? `. Ошибки: ${result.errors.join("; ")}` : ""
        }`,
      });
      await load();
    } catch (error) {
      setNotice({ tone: "danger", text: errorMessage(error) });
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Автоматизация"
        title="Торговые боты"
        description="Бот берёт стратегию, индикаторы и риск-лимиты, сканирует рынок по расписанию и торгует только спот."
        actions={
          <>
            <Button variant="secondary" icon={<RefreshCw size={16} />} onClick={() => void runCycle()}>
              Прогнать цикл
            </Button>
            <Button variant="primary" icon={<Plus size={16} />} onClick={openCreate}>
              Создать бота
            </Button>
          </>
        }
      />

      {notice ? (
        <Notice tone={notice.tone}>
          <span className="flex items-center justify-between gap-4">
            {notice.text}
            <button type="button" onClick={() => setNotice(null)} className="opacity-60 hover:opacity-100">
              Скрыть
            </button>
          </span>
        </Notice>
      ) : null}

      <Card>
        <CardHeader
          title="Мои боты"
          description={`${bots.length} ботов, запущено: ${bots.filter((bot) => bot.status === "running").length}`}
          icon={<BotIcon size={16} />}
        />
        {loading ? (
          <p className="px-5 py-6 text-xs text-muted">Загрузка…</p>
        ) : bots.length === 0 ? (
          <EmptyState
            icon={<BotIcon size={20} />}
            title="Ботов пока нет"
            description={
              strategies.length
                ? "Создай бота, выбери биржу и стратегию — и запусти."
                : "Старые стратегии удалены как нерабочие. Новые боты появятся, когда будет готова стратегия, прошедшая проверку на истории."
            }
            action={
              strategies.length ? (
                <Button size="sm" variant="primary" onClick={openCreate}>
                  Создать бота
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-left text-xs">
              <thead className="bg-panel-2/50 text-[10px] uppercase tracking-wider text-muted">
                <tr>
                  <th className="px-5 py-3 font-medium">Бот</th>
                  <th className="px-5 py-3 font-medium">Стратегия</th>
                  <th className="px-5 py-3 font-medium">Режим</th>
                  <th className="px-5 py-3 font-medium">Биржа</th>
                  <th className="px-5 py-3 font-medium">Монеты</th>
                  <th className="px-5 py-3 font-medium">Статус</th>
                  <th className="px-5 py-3 font-medium">Последний цикл</th>
                  <th className="px-5 py-3 text-right font-medium">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/70">
                {bots.map((bot) => (
                  <tr key={bot.id} className="transition-colors hover:bg-white/[0.02]">
                    <td className="px-5 py-3.5">
                      <p className="font-medium text-slate-100">{bot.name}</p>
                      <p className="mt-0.5 text-[11px] text-muted">
                        ID #{bot.id}
                        {bot.last_error ? ` · ошибка: ${bot.last_error.slice(0, 60)}` : ""}
                      </p>
                    </td>
                    <td className="px-5 py-3.5">
                      <Badge tone="info">{MODE_LABELS[bot.mode] ?? bot.mode}</Badge>
                    </td>
                    <td className="px-5 py-3.5">
                      <p className="flex items-center gap-2 text-slate-200">
                        {bot.strategy_name || "свой конфиг"}
                        {bot.strategy_id && draftStrategyIds.has(bot.strategy_id) ? <Badge tone="warning">черновик</Badge> : null}
                      </p>
                      <p className="mt-0.5 text-[11px] text-muted">1h вход · 4h направление</p>
                      <StrategyFacts strategy={bot.strategy_id ? strategyById.get(bot.strategy_id) : undefined} />
                    </td>
                    <td className="px-5 py-3.5 text-slate-300">
                      {bot.exchange_name || `#${bot.exchange_account_id}`}
                    </td>
                    <td className="px-5 py-3.5 text-muted">
                      {bot.auto_select ? (
                        <div>
                          <button
                            type="button"
                            onClick={() => openEdit(bot)}
                            className="inline-flex items-center gap-1 text-slate-200 transition-colors hover:text-accent"
                            title={bot.symbols?.length ? `Состав: ${bot.symbols.join(", ")}` : "Состав ещё не подобран"}
                          >
                            <Wand2 size={11} className="text-accent" />
                            Авто · {bot.symbols?.length ?? 0} монет
                          </button>
                          <p className="mt-0.5 text-[11px]">
                            {bot.auto_select_at ? `пересмотр ${formatDate(bot.auto_select_at)}` : "пересмотра ещё не было"}
                            {bot.auto_select_result && (bot.auto_select_result.added.length || bot.auto_select_result.removed.length)
                              ? ` · +${bot.auto_select_result.added.length} / −${bot.auto_select_result.removed.length}`
                              : ""}
                          </p>
                        </div>
                      ) : (
                        <span title={bot.symbols?.join(", ") || ""}>
                          {bot.symbols?.length
                            ? bot.symbols.length <= 6
                              ? bot.symbols.join(", ")
                              : `${bot.symbols.slice(0, 6).join(", ")} +${bot.symbols.length - 6}`
                            : "из стратегии"}
                        </span>
                      )}
                    </td>
                    <td className="px-5 py-3.5">
                      <StatusBadge status={bot.status} />
                    </td>
                    <td className="whitespace-nowrap px-5 py-3.5 text-muted">
                      {bot.last_run ? formatDate(bot.last_run) : "—"}
                    </td>
                    <td className="px-5 py-3.5">
                      <div className="flex items-center justify-end gap-2">
                        {bot.auto_select ? (
                          <button
                            type="button"
                            disabled={busyId === bot.id}
                            onClick={() => void reviewNow(bot)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-[11px] text-slate-200 transition-colors hover:border-accent/40 hover:text-accent disabled:opacity-40"
                            title="Пересмотреть состав монет сейчас (те же правила, что в ежедневном пересмотре)"
                          >
                            <RefreshCw size={12} className={busyId === bot.id ? "animate-spin" : ""} />
                            Пересмотреть
                          </button>
                        ) : null}
                        <button
                          type="button"
                          disabled={busyId === bot.id}
                          onClick={() => openEdit(bot)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-[11px] text-slate-200 transition-colors hover:border-accent/40 hover:text-accent disabled:opacity-40"
                          title="Изменить название, монеты, стратегию и биржу"
                        >
                          <Pencil size={12} />
                          Изменить
                        </button>
                        <button
                          type="button"
                          disabled={busyId === bot.id}
                          onClick={() => void toggle(bot)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1.5 text-[11px] text-slate-200 transition-colors hover:border-accent/40 hover:text-accent disabled:opacity-40"
                        >
                          {bot.status === "running" ? <Square size={12} /> : <Play size={12} />}
                          {bot.status === "running" ? "Стоп" : "Запустить"}
                        </button>
                        <button
                          type="button"
                          disabled={busyId === bot.id}
                          aria-label="Удалить бота"
                          onClick={() => void remove(bot)}
                          className="rounded-lg border border-line p-1.5 text-muted transition-colors hover:border-red-400/40 hover:text-red-300 disabled:opacity-40"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Notice tone="info">
        Бот торгует только спот и соблюдает лимиты стратегии. Реальные ордера возможны лишь при
        режиме «Реальная торговля» в стратегии и выключенном <code className="mx-1 rounded bg-white/10 px-1">DRY_RUN</code>
        на сервере.
      </Notice>

      <Modal
        open={modalOpen}
        onClose={() => {
          setModalOpen(false);
          setEditing(null);
        }}
        title={editing ? `Изменить бота «${editing.name}»` : "Создать бота"}
        description={
          editing
            ? "Название, режим, биржа, стратегия и набор монет. При автоподборе состав пересматривается раз в день; без него — сними галочку с монеты, чтобы исключить её из торговли. Изменения применятся со следующего цикла."
            : "Выбери биржу и стратегию. Монеты бот подберёт сам (автоподбор) — или задай их вручную."
        }
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setModalOpen(false);
                setEditing(null);
              }}
            >
              Отмена
            </Button>
            <Button variant="primary" type="submit" form="bot-form" loading={saving}>
              {editing ? "Сохранить" : "Создать"}
            </Button>
          </>
        }
      >
        <form id="bot-form" onSubmit={(event) => void submitBot(event)} className="space-y-4">
          <TextField
            label="Название бота"
            placeholder="Совпадает с выбранной стратегией"
            value={form.strategyId ? (activeStrategies.find((s) => String(s.id) === form.strategyId)?.name ?? form.name) : form.name}
            onChange={(event) => setForm({ ...form, name: event.target.value })}
            readOnly={Boolean(form.strategyId)}
          />
          <SelectField
            label="Режим"
            value={form.mode}
            onChange={(event) => setForm({ ...form, mode: event.target.value as BotMode })}
            options={[
              { value: "ai", label: "ИИ + индикаторы (рекомендуется)" },
              { value: "signal", label: "Только по входящим сигналам" },
            ]}
          />
          <SelectField
            label="Биржевой аккаунт"
            value={form.exchangeAccountId}
            onChange={(event) => setForm({ ...form, exchangeAccountId: event.target.value })}
            options={
              exchanges.length
                ? exchanges.map((exchange) => ({
                    value: String(exchange.id),
                    label: `${exchange.name} · ${exchange.exchange}${exchange.is_testnet ? " (testnet)" : ""}`,
                  }))
                : [{ value: "", label: "Нет аккаунтов — добавь на странице «Биржи»" }]
            }
          />
          <SelectField
            label="Стратегия"
            value={form.strategyId}
            onChange={(event) => setForm({ ...form, strategyId: event.target.value })}
            options={
              strategies.length
                ? (activeStrategies.length || form.strategyId
                    ? [
                        ...activeStrategies.map((strategy) => ({
                          value: String(strategy.id),
                          label: strategy.name,
                        })),
                        // Editing a bot that still points at a draft: keep the option so the form stays valid.
                        ...(form.strategyId && draftStrategyIds.has(Number(form.strategyId))
                          ? strategies
                              .filter((s) => String(s.id) === form.strategyId)
                              .map((s) => ({ value: String(s.id), label: `${s.name} · черновик (бот не торгует)` }))
                          : []),
                      ]
                    : [{ value: "", label: "Нет активных стратегий — верните одну из черновиков на странице «Бэктест»" }])
                : [{ value: "", label: "Стратегий нет — новые боты появятся, когда будет рабочая стратегия" }]
            }
            hint={
              strategies.find((s) => String(s.id) === form.strategyId)?.description ||
              "Все стратегии работают на связке 1h (вход) + 4h (направление). Настройки менять не нужно."
            }
          />
          <div className="space-y-2">
            <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-line bg-[#0b111b] px-3 py-2.5">
              <input
                type="checkbox"
                checked={form.autoSelect}
                onChange={(event) => setForm({ ...form, autoSelect: event.target.checked })}
                className="mt-0.5 h-4 w-4 accent-[#22c55e]"
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
                  <Wand2 size={13} className="text-accent" />
                  Автоподбор монет
                </span>
                <span className="mt-0.5 block text-[11px] leading-relaxed text-muted">
                  Раз в день (после закрытия дневной свечи) бот сам выбирает самые сильные к BTC монеты из ликвидных пар
                  биржи. Слабые убираются, монеты с открытой позицией удерживаются до следующего пересмотра. О замене
                  придёт сообщение в Telegram.
                </span>
              </span>
            </label>
            {form.autoSelect ? (
              <>
                <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-line bg-[#0b111b] px-3 py-2.5">
                  <input
                    type="checkbox"
                    checked={form.autoSelectDisjoint}
                    onChange={(event) => setForm({ ...form, autoSelectDisjoint: event.target.checked })}
                    className="mt-0.5 h-4 w-4 accent-[#22c55e]"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs font-semibold text-slate-100">Непересекающийся список</span>
                    <span className="mt-0.5 block text-[11px] leading-relaxed text-muted">
                      Не брать монеты, которые уже есть у других работающих ботов. Итоговые списки ботов не пересекаются.
                    </span>
                  </span>
                </label>
                <SelectField
                  label="Сколько монет держать"
                  value={String(form.autoSelectCount)}
                  onChange={(event) => setForm({ ...form, autoSelectCount: Number(event.target.value) === 10 ? 10 : 20 })}
                  options={[
                    { value: "20", label: "20 монет (рекомендуется)" },
                    { value: "10", label: "10 монет" },
                  ]}
                  hint="Окно силы берётся из стратегии (7 / 15 / 30 дней). Первый подбор — при сохранении, далее ежедневно в 00:05 UTC."
                />
                <AutoSelectComposition
                  bot={editing}
                  onReviewed={(result) => {
                    if (!editing) return;
                    const patch = { symbols: result.symbols, auto_select_at: result.at, auto_select_result: result };
                    setEditing({ ...editing, ...patch });
                    setBots((current) => current.map((item) => (item.id === editing.id ? { ...item, ...patch } : item)));
                  }}
                />
              </>
            ) : (
              <SymbolPicker
                value={form.symbols}
                onChange={(symbols) => setForm({ ...form, symbols })}
                exchange={selectedExchange}
                active={modalOpen}
              />
            )}
          </div>
          {editing && selectedExchange !== (exchanges.find((e) => e.id === editing.exchange_account_id)?.exchange ?? "") ? (
            <Notice tone="warning">
              Биржа изменена — список монет будет проверен по парам новой биржи при сохранении.
            </Notice>
          ) : null}
          {formError ? <Notice tone="danger">{formError}</Notice> : null}
        </form>
      </Modal>
    </div>
  );
}
