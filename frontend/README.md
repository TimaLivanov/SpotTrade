# Vertex Spot Terminal

A Next.js 15 (App Router) + TypeScript + Tailwind CSS v4 dashboard skeleton for a spot-only crypto trading platform.

## Run locally

```bash
cd frontend
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

Production build:

```bash
npm run build
npm start
```

Type check only:

```bash
npm run typecheck
```

## Environment variables

Create `frontend/.env.local` (optional):

```env
NEXT_PUBLIC_API_URL=http://localhost:8000/api/v1
```

If unset, the default is `http://localhost:8000/api/v1`. The value is inlined into the client bundle at build time, so it must be public-safe (no credentials). No API calls are made during the build.

## Backend contract

The client expects these endpoints (all relative to `NEXT_PUBLIC_API_URL`):

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | `{ status: string }`, shown as a connectivity badge |
| GET | `/exchanges` | List exchange accounts |
| POST | `/exchanges` | Connect an account (`name`, `exchange`, `api_key`, `api_secret`, optional `passphrase`, `is_testnet`) |
| DELETE | `/exchanges/{id}` | Disconnect an account |
| GET | `/bots` | List bots |
| POST | `/bots` | Create a bot (`name`, `mode`, `exchange_account_id`, `symbols`, optional `leader_id` for copy bots and `config`) |
| POST | `/bots/{id}/start` | Start a bot |
| POST | `/bots/{id}/stop` | Stop a bot |
| DELETE | `/bots/{id}` | Delete a bot |
| GET | `/leaders` | List copy leaders (`id`, `name`, `exchange`, `is_active`, `copy_amount_quote`, `max_positions`) |
| GET | `/trades` | List trades |
| GET | `/positions` | List open positions |
| GET | `/strategies` | List built-in strategies |
| POST | `/signals/parse` | Parse `{ text }`; response is `{ raw, parsed }` and the client unwraps `parsed` |

Read requests degrade gracefully: when the API is offline, the UI shows deterministic sample data and a warning instead of crashing. The signal page falls back to a small local regex preview. Strategy activation is intentionally local-only until a persistence endpoint exists.

## Security note

API secrets are submitted only in the add-exchange form (password input), are never stored in browser state after submission, and are never rendered back to the UI.

## Structure

```
src/app/            App Router pages and global theme
src/components/     App shell (sidebar/header) and reusable UI primitives
src/lib/api.ts      Typed fetch wrapper with graceful error handling
src/lib/types.ts    API contract types
src/lib/demo-data.ts Deterministic fallback data for offline use
src/lib/utils.ts    Formatting and class-name helpers
```
