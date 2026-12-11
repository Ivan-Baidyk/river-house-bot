# Интеграция с n8n

Бот отправляет события в `N8N_WEBHOOK_URL` через outbox (ретраи до 10 попыток, экспоненциальная задержка). Если URL не задан, события копятся в `bot.outbox` со статусом `pending`.

## События

### `fixation.requested`

Пришло в момент отправки анкеты, до проверки.

```json
{
  "event_id": "fixation.requested:6f1c5e0a-...",
  "event_type": "fixation.requested",
  "occurred_at": "2026-12-11T09:15:00.000Z",
  "agent": {
    "max_user_id": 185797853,
    "fio": "Байдык Иван Владимирович",
    "phone": "+79149793433"
  },
  "data": {
    "request_id": "6f1c5e0a-...",
    "client_name": "Иван",
    "client_phone": "+79149665870"
  }
}
```

### `fixation.decided`

После обработки, с результатом.

```json
{
  "event_id": "fixation.decided:6f1c5e0a-...",
  "event_type": "fixation.decided",
  "occurred_at": "2026-12-11T09:15:01.000Z",
  "agent": { "max_user_id": 185797853, "fio": "...", "phone": "..." },
  "data": {
    "request_id": "6f1c5e0a-...",
    "decision": "NEW_FIXATION",
    "client_name": "Иван",
    "client_phone": "+79149665870",
    "fixation_starts_on": "2026-12-11",
    "fixation_expires_on": "2027-01-25"
  }
}
```

Коды `decision`: `NEW_CLIENT`, `NEW_FIXATION`, `SAME_AGENT`, `OTHER_AGENT`, `OP_LOCKED`, `MANUAL_REVIEW`, `CRM_ERROR`.

## В n8n

1. Создайте **Webhook**-ноду: метод `POST`, путь произвольный, `Respond: Immediately`.
2. Если нужна авторизация — включите Header Auth и передайте тот же секрет в `N8N_TOKEN` в `.env`.
3. Дальше — Switch по `{{ $json.event_type }}`: запись в CRM, уведомление менеджеру, отчёт.

## Обратные вызовы из n8n

| Метод | Путь | Назначение |
|---|---|---|
| `POST` | `/internal/notify` | отправить сообщение агенту: `{"max_user_id": 123, "text": "..."}` |
| `GET` | `/internal/stats` | сводка за 24 часа для дайджеста |

Заголовок: `X-Internal-Token: <INTERNAL_TOKEN из .env>`.

## Идемпотентность

`event_id` уникален. В n8n храните обработанные `event_id` (Postgres/Redis), чтобы повторная доставка не создавала дубль.

## Проверка

```bash
docker compose exec -T db psql -U bot -d bot \
  -c "select id, dedupe_key, status, attempts, last_error from bot.outbox order by id desc limit 10;"
```

`status = sent` — доставлено, `pending` — ждёт ретрая, `failed` — исчерпаны попытки.
