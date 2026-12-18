"use client";

import { useEffect, useState, type FormEvent } from "react";
import { KeyRound, LockKeyhole, Plus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { api, errorMessage } from "@/lib/api";
import type { ExchangeAccount } from "@/lib/types";
import { formatDate, formatUsd, statusLabel } from "@/lib/utils";
import { Badge, StatusBadge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardHeader } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { Modal } from "@/components/ui/Modal";
import { Notice } from "@/components/ui/Notice";
import { PageHeader } from "@/components/ui/PageHeader";
import { SelectField, TextField } from "@/components/ui/Form";
import { Switch } from "@/components/ui/Switch";

interface ExchangeForm {
  name: string;
  exchange: string;
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  isTestnet: boolean;
}

const emptyForm: ExchangeForm = {
  name: "",
  exchange: "bybit",
  apiKey: "",
  apiSecret: "",
  passphrase: "",
  isTestnet: false,
};

const venues = [
  { value: "bybit", label: "Bybit" },
  { value: "binance", label: "Binance" },
  { value: "okx", label: "OKX" },
  { value: "mexc", label: "MEXC" },
];

type NoticeState = { tone: "success" | "warning" | "danger" | "info"; text: string } | null;

export default function ExchangesPage() {
  const [accounts, setAccounts] = useState<ExchangeAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<ExchangeForm>(emptyForm);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<NoticeState>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  async function load() {
    setLoading(true);
    try {
      setAccounts(await api.listExchanges());
    } catch (error) {
      setNotice({ tone: "danger", text: `Не удалось загрузить аккаунты: ${errorMessage(error)}` });
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function createAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form.name.trim() || !form.apiKey.trim() || !form.apiSecret.trim()) {
      setFormError("Заполните название, API-ключ и секрет.");
      return;
    }

    setFormError("");
    setSaving(true);
    try {
      const created = await api.createExchange({
        name: form.name.trim(),
        exchange: form.exchange,
        api_key: form.apiKey.trim(),
        api_secret: form.apiSecret.trim(),
        is_testnet: form.isTestnet,
        ...(form.passphrase.trim() ? { passphrase: form.passphrase.trim() } : {}),
      });
      setAccounts((current) => [created, ...current]);
      setForm(emptyForm);
      setModalOpen(false);
      if (created.verified) {
        setNotice({
          tone: "success",
          text: `«${created.name}» подключён и проверен. Баланс: ${formatUsd(Number(created.balance_quote || 0))}.`,
        });
      } else {
        setNotice({
          tone: "warning",
          text: `«${created.name}» сохранён, но биржа не подтвердила ключи: ${created.warning || "неизвестная ошибка"}. Проверь права ключа (Spot, Read/Write), режим testnet и IP-ограничения.`,
        });
      }
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  async function checkBalance(account: ExchangeAccount) {
    setBusyId(account.id);
    try {
      const result = await api.exchangeBalance(account.id);
      setAccounts((current) =>
        current.map((item) =>
          item.id === account.id
            ? { ...item, balance_quote: result.balance, last_error: null, last_check: new Date().toISOString() }
            : item,
        ),
      );
      setNotice({ tone: "success", text: `Баланс «${account.name}»: ${formatUsd(result.balance)}.` });
    } catch (error) {
      setNotice({ tone: "danger", text: `Проверка не удалась: ${errorMessage(error)}` });
      await load();
    } finally {
      setBusyId(null);
    }
  }

  async function removeAccount(account: ExchangeAccount) {
    if (!window.confirm(`Отключить «${account.name}»? Боты, использующие его, перестанут торговать.`)) return;
    setBusyId(account.id);
    try {
      await api.deleteExchange(account.id);
      setAccounts((current) => current.filter((item) => item.id !== account.id));
      setNotice({ tone: "success", text: `«${account.name}» отключён.` });
    } catch (error) {
      setNotice({ tone: "danger", text: `Не удалось отключить: ${errorMessage(error)}` });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Подключения"
        title="Биржевые аккаунты"
        description="API-ключи для спотовой торговли. Ключи шифруются на сервере и никогда не показываются целиком."
        actions={
          <>
            <Button variant="secondary" icon={<RefreshCw size={16} />} onClick={() => void load()}>
              Обновить
            </Button>
            <Button variant="primary" icon={<Plus size={16} />} onClick={() => setModalOpen(true)}>
              Подключить биржу
            </Button>
          </>
        }
      />

      <Notice tone="info">
        <span className="flex items-start gap-2">
          <ShieldCheck size={15} className="mt-0.5 shrink-0" />
          Создавай ключи с правами <b>Spot Trading</b> и <b>Read</b>, без вывода средств. Для демо
          используй отдельный testnet-аккаунт биржи.
        </span>
      </Notice>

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

      <Card>
        <CardHeader
          title="Подключённые биржи"
          description={`${accounts.length} аккаунт(ов)`}
          icon={<KeyRound size={16} />}
        />
        {loading ? (
          <p className="px-5 py-6 text-xs text-muted">Загрузка…</p>
        ) : accounts.length === 0 ? (
          <EmptyState
            icon={<LockKeyhole size={20} />}
            title="Бирж пока нет"
            description="Подключи аккаунт, чтобы боты могли торговать."
            action={
              <Button size="sm" variant="primary" onClick={() => setModalOpen(true)}>
                Подключить биржу
              </Button>
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-left text-xs">
              <thead className="bg-panel-2/50 text-[10px] uppercase tracking-wider text-muted">
                <tr>
                  <th className="px-5 py-3 font-medium">Аккаунт</th>
                  <th className="px-5 py-3 font-medium">Биржа</th>
                  <th className="px-5 py-3 font-medium">Режим</th>
                  <th className="px-5 py-3 font-medium">Ключ</th>
                  <th className="px-5 py-3 font-medium">Баланс</th>
                  <th className="px-5 py-3 font-medium">Статус</th>
                  <th className="px-5 py-3 text-right font-medium">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/70">
                {accounts.map((account) => (
                  <tr key={account.id} className="transition-colors hover:bg-white/[0.02]">
                    <td className="px-5 py-3.5">
                      <div className="flex items-center gap-3">
                        <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-panel-2 text-[11px] font-semibold uppercase text-accent">
                          {account.exchange.slice(0, 2)}
                        </span>
                        <div>
                          <p className="font-medium text-slate-100">{account.name}</p>
                          <p className="mt-0.5 text-[11px] text-muted">
                            #{account.id} · {formatDate(account.created_at)}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td className="px-5 py-3.5 text-slate-300">{account.exchange}</td>
                    <td className="px-5 py-3.5">
                      <Badge tone={account.is_testnet ? "warning" : "success"}>
                        {account.is_testnet ? "Тестнет" : "Реальный"}
                      </Badge>
                    </td>
                    <td className="px-5 py-3.5 font-mono text-[11px] text-muted">
                      {account.api_key_hint || "—"}
                    </td>
                    <td className="px-5 py-3.5 text-slate-300">
                      {account.balance_quote === null || account.balance_quote === undefined
                        ? "—"
                        : formatUsd(Number(account.balance_quote))}
                    </td>
                    <td className="px-5 py-3.5">
                      <div className="flex flex-col gap-1">
                        <StatusBadge status={account.last_error ? "error" : "active"} />
                        {account.last_error ? (
                          <span className="max-w-[180px] truncate text-[10px] text-red-300" title={account.last_error}>
                            {account.last_error}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-5 py-3.5">
                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          disabled={busyId === account.id}
                          onClick={() => void checkBalance(account)}
                          className="rounded-lg border border-line px-2.5 py-1.5 text-[11px] text-slate-200 transition-colors hover:border-accent/40 hover:text-accent disabled:opacity-40"
                        >
                          Проверить
                        </button>
                        <button
                          type="button"
                          title="Отключить"
                          aria-label="Отключить аккаунт"
                          disabled={busyId === account.id}
                          onClick={() => void removeAccount(account)}
                          className="rounded-lg border border-line p-2 text-muted transition-colors hover:border-red-400/40 hover:text-red-300 disabled:opacity-40"
                        >
                          <Trash2 size={14} />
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

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Подключить биржу"
        description="Ключи проверяются сразу после сохранения."
        footer={
          <>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              Отмена
            </Button>
            <Button variant="primary" type="submit" form="create-exchange-form" loading={saving}>
              Подключить
            </Button>
          </>
        }
      >
        <form id="create-exchange-form" onSubmit={(event) => void createAccount(event)} className="space-y-4">
          <TextField
            label="Название аккаунта"
            placeholder="Например: Bybit основной"
            value={form.name}
            onChange={(event) => setForm({ ...form, name: event.target.value })}
          />
          <SelectField
            label="Биржа"
            value={form.exchange}
            onChange={(event) => setForm({ ...form, exchange: event.target.value })}
            options={venues}
          />
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <TextField
              label="API-ключ"
              autoComplete="off"
              placeholder="Вставь API key"
              value={form.apiKey}
              onChange={(event) => setForm({ ...form, apiKey: event.target.value })}
            />
            <TextField
              label="API-секрет"
              type="password"
              autoComplete="new-password"
              placeholder="Вставь API secret"
              value={form.apiSecret}
              onChange={(event) => setForm({ ...form, apiSecret: event.target.value })}
            />
          </div>
          <TextField
            label="Passphrase (для OKX)"
            type="password"
            autoComplete="new-password"
            placeholder="Нужен только для OKX"
            value={form.passphrase}
            onChange={(event) => setForm({ ...form, passphrase: event.target.value })}
          />
          <div className="flex items-center justify-between rounded-xl border border-line bg-panel-2/60 px-3.5 py-3">
            <div>
              <p className="text-xs font-medium text-slate-200">Тестнет (demo)</p>
              <p className="mt-0.5 text-[11px] text-muted">
                Включи, если ключи созданы на testnet-сайте биржи.
              </p>
            </div>
            <Switch
              checked={form.isTestnet}
              onChange={(checked) => setForm({ ...form, isTestnet: checked })}
              label="Тестнет"
            />
          </div>
          <Notice tone="info">
            Ключи с основного сайта Bybit/Binance/OKX работают только в режиме «Реальный». Ключи с
            testnet-сайта — только в режиме «Тестнет».
          </Notice>
          {formError ? <Notice tone="danger">{formError}</Notice> : null}
        </form>
      </Modal>
    </div>
  );
}
