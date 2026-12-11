# Партнёрский бот ЖК River House в MAX

Чат-бот для мессенджера MAX: агент подаёт заявку на фиксацию клиента, бот проверяет её по правилам (45 календарных дней, закрепление за ОП, чужие фиксации) и отвечает результатом. Все обращения, фиксации и история хранятся в PostgreSQL, события уходят в n8n.

Разворачивается одной командой, зависимости и корневые сертификаты Минцифры ставятся автоматически.

```bash
curl -fsSL https://raw.githubusercontent.com/Ivan-Baidyk/river-house-bot/main/install.sh | sudo bash
```

Установщик спросит токен бота MAX, домен и webhook n8n, поднимет Docker, выпустит TLS и подпишет бота на вебхук.

---

## Что умеет

- **Главное меню из 6 кнопок**: фиксация клиента, условия сотрудничества, комиссия, акции, презентация, связь с менеджером.
- **Анкета из 5 шагов** с валидацией, нормализацией телефонов в E.164, кнопками «Изменить» и «Отмена».
- **Память диалога в PostgreSQL**: после каждого шага значения сохраняются, при повторном обращении профиль агента предлагается для подтверждения.
- **Матрица решений**: новый клиент, повторная заявка, чужой агент, закрепление за ОП, истёкшая фиксация, спорная ситуация, сбой CRM.
- **Защита от двойной фиксации**: идемпотентный ключ заявки, advisory-lock по телефону, уникальный индекс «одна активная фиксация на клиента».
- **События в n8n**: `fixation.requested` и `fixation.decided` через outbox с ретраями.
- **Контент без релиза**: регламент, ставки, акции, PDF и контакты меняются через `POST /admin/api/content` с версионированием.

## Установка

### Требования

- Ubuntu 22.04/24.04 (или другой Linux с Docker), root.
- Публичный IPv4, открытые порты 80 и 443 (или внешний reverse proxy).
- Домен или поддомен, A-запись на IP сервера.
- Бот создан в [business.max.ru](https://business.max.ru/self) и прошёл модерацию — только после этого выдаётся рабочий токен.

### Одна команда

```bash
curl -fsSL https://raw.githubusercontent.com/Ivan-Baidyk/river-house-bot/main/install.sh | sudo bash
```

Скрипт:

1. Проверит и при необходимости поставит Docker и Compose.
2. Скачает проект в `/opt/river-house-bot`.
3. Спросит: токен бота MAX, домен, webhook n8n, способ публикации (встроенный Caddy или свой reverse proxy).
4. Скачает корневые сертификаты Минцифры и соберёт `certs/ca-bundle.pem` — без них MAX API отдаёт `x509: certificate signed by unknown authority`.
5. Сгенерирует `.env` с паролями и секретами (права 600).
6. Соберёт образы, поднимет Postgres и бота, дождётся `/healthz`.
7. Подпишет бота на вебхук MAX.

### Из клонированного репозитория

```bash
git clone https://github.com/Ivan-Baidyk/river-house-bot.git
cd river-house-bot
sudo bash install.sh
```

### Неинтерактивно

```bash
sudo MAX_BOT_TOKEN=... PUBLIC_URL=https://bot.example.ru N8N_WEBHOOK_URL=https://n8n.example.ru/webhook/... NONINTERACTIVE=1 bash install.sh
```

## После установки

| Что | Где |
|---|---|
| Healthcheck | `https://<домен>/healthz` |
| Вебхук MAX | `https://<домен>/webhook/max` |
| Админ-API контента | `https://<домен>/admin/api/content` (Basic Auth, логин `admin`) |
| Внутренний API для n8n | `https://<домен>/internal/notify`, `/internal/stats` (заголовок `X-Internal-Token`) |
| Секреты | `/opt/river-house-bot/.env` |

Пароль администратора печатается в конце установки, посмотреть позже:

```bash
grep '^ADMIN_PASSWORD=' /opt/river-house-bot/.env
```

Откройте бота в MAX и нажмите «Начать» — придёт приветствие с меню.

## Обслуживание

```bash
cd /opt/river-house-bot

docker compose ps                 # статус
docker compose logs -f bot        # логи
docker compose exec bot node src/cli.js me          # кто я
docker compose exec bot node src/cli.js subscriptions
docker compose exec bot node src/cli.js subscribe   # переподписать вебхук
docker compose exec bot node src/cli.js menu <user_id>

bash install.sh                   # обновление: пересборка и перезапуск, .env сохраняется
docker compose down               # остановка
```

Бэкап базы:

```bash
docker compose exec -T db pg_dump -U bot bot | gzip > backup-$(date +%F).sql.gz
```

## Переменные окружения

Полный список — в [`.env.example`](.env.example). Основное:

| Переменная | Назначение |
|---|---|
| `MAX_BOT_TOKEN` | токен бота MAX |
| `PUBLIC_URL` | публичный адрес, на него подписывается вебхук |
| `MAX_WEBHOOK_SECRET` | проверка заголовка `X-Max-Bot-Api-Secret` |
| `N8N_WEBHOOK_URL` | куда отправлять события (можно пусто) |
| `N8N_TOKEN` | Header Auth для n8n, если включён |
| `CRM_MODE` | `local` — фиксации только в PostgreSQL, `amo` — через amoCRM |
| `FIXATION_DAYS` / `OP_TOUCH_DAYS` | 45 и 14 по умолчанию |
| `BOT_BIND` | адрес публикации порта, по умолчанию `127.0.0.1:8080` |

## Архитектура

```
MAX Bot API ──HTTPS──► Caddy (443, TLS) ──► bot:8080
                                              │
                        ┌─────────────────────┼──────────────────┐
                        ▼                     ▼                  ▼
                   PostgreSQL            MAX API            n8n webhook
                   заявки, фиксации,     отправка           события
                   диалоги, outbox       сообщений
```

- Входящий апдейт сохраняется в `inbound_updates` (дедупликация), HTTP отвечает `200` сразу, обработка — в воркере.
- Исходящие сообщения и события n8n идут через `outbox` с ретраями.
- Бизнес-правила — чистая функция `src/decide.js`, покрыта тестами: `npm test`.

## Документация

- [docs/DEPLOY.md](docs/DEPLOY.md) — установка, TLS, reverse proxy, обновление, бэкапы.
- [docs/N8N.md](docs/N8N.md) — контракт событий и примеры воркфлоу.
- [docs/CONTENT.md](docs/CONTENT.md) — обновление регламента, ставок, акций и PDF.
- [docs/AMOCRM.md](docs/AMOCRM.md) — интеграция с amoCRM (схема полей и статус).

## Ограничения

- Порт вебхука — только 443, сертификат должен быть от доверенного УЦ: самоподписанные и HTTP MAX отклоняет.
- Тексты сообщений — до 4000 символов, без таблиц и списков (markdown MAX их не рендерит).
- `CRM_MODE=amo` пока не реализован: фиксации пишутся в PostgreSQL. Схема полей описана в `docs/AMOCRM.md`.

## Лицензия

MIT — см. [LICENSE](LICENSE).
