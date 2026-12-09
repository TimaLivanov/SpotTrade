#!/usr/bin/env bash
set -euo pipefail

# Переходим в папку проекта
cd "$(dirname "$0")"

echo "1. Проверяем доступ к Cloudflare через прокси..."
curl -sS -m 10 -x http://127.0.0.1:8900 -o /dev/null -w "HTTP Status: %{http_code}\n" https://api.cloudflare.com/

echo "2. Запускаем деплой на Cloudflare Workers..."
HTTPS_PROXY=http://127.0.0.1:8900 HTTP_PROXY=http://127.0.0.1:8900 ALL_PROXY=http://127.0.0.1:8900 npx wrangler deploy

echo "Готово!"
