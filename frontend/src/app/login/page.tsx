"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Activity, LockKeyhole, ShieldCheck } from "lucide-react";
import { api, errorMessage, isLoggedIn, setToken } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";

export default function LoginPage() {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (isLoggedIn()) router.replace("/");
  }, [router]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!password.trim() || loading) return;
    setLoading(true);
    setError("");
    try {
      const session = await api.login(password);
      setToken(session.token);
      router.replace("/");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="flex min-h-full items-center justify-center bg-canvas px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-7 flex flex-col items-center text-center">
          <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-accent to-emerald-700 text-[#04120d] shadow-[0_12px_30px_-12px_rgba(55,214,166,0.9)]">
            <Activity size={26} strokeWidth={2.4} />
          </span>
          <h1 className="mt-4 text-xl font-bold tracking-tight text-white">Vertex</h1>
          <p className="mt-1 text-[11px] font-medium uppercase tracking-[0.2em] text-muted">
            Спот-терминал
          </p>
        </div>

        <div className="rounded-2xl border border-line bg-panel p-5 shadow-2xl shadow-black/30">
          <div className="mb-4 flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-accent/30 bg-accent/10 text-accent">
              <LockKeyhole size={17} />
            </span>
            <div>
              <p className="text-sm font-semibold text-white">Вход в терминал</p>
              <p className="text-[11px] text-muted">Доступ только по паролю</p>
            </div>
          </div>

          <form onSubmit={(event) => void submit(event)} className="space-y-4">
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-slate-300">Пароль</span>
              <input
                type="password"
                autoFocus
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="Введите пароль"
                className="h-11 w-full rounded-lg border border-line bg-[#0b111b] px-3 text-sm text-slate-100 outline-none transition-colors placeholder:text-[#5d6a7e] focus:border-accent/70 focus:ring-2 focus:ring-accent/15"
              />
            </label>

            {error ? <Notice tone="danger">{error}</Notice> : null}

            <Button
              type="submit"
              variant="primary"
              className="w-full"
              loading={loading}
              disabled={!password.trim()}
            >
              Войти
            </Button>
          </form>

          <p className="mt-4 flex items-start gap-2 text-[11px] leading-relaxed text-muted">
            <ShieldCheck size={14} className="mt-0.5 shrink-0 text-accent" />
            Пароль задаётся на сервере в секрете <code className="rounded bg-white/10 px-1">AUTH_PASSWORD</code>.
            Сессия хранится в этом браузере 30 дней.
          </p>
        </div>
      </div>
    </div>
  );
}
