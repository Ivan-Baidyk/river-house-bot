# Развёртывание

## 1. Подготовка

- Сервер: 2 vCPU, 4 ГБ RAM, 40+ ГБ SSD, Ubuntu 22.04/24.04.
- Домен или поддомен, A-запись на IP сервера (TTL 300). Проверка: `nslookup bot.example.ru`.
- Бот создан в [business.max.ru](https://business.max.ru/self) и прошёл модерацию.
- Порты 80 и 443 открыты (для Caddy), исходящий HTTPS к `platform-api2.max.ru` разрешён.

Проверка, что домен уже смотрит на сервер:

```bash
getent hosts bot.example.ru
```

## 2. Установка

```bash
curl -fsSL https://raw.githubusercontent.com/Ivan-Baidyk/river-house-bot/main/install.sh | sudo bash
```

Установщик спросит:

| Вопрос | Что ввести |
|---|---|
| Токен бота MAX | из кабинета business.max.ru |
| Домен | `bot.example.ru` без `https://` |
| Webhook n8n | можно пропустить (Enter) |
| Способ публикации | 1 — Caddy, 2 — существующий reverse proxy |

Сертификаты Минцифры скачиваются с `gu-st.ru` и складываются в `certs/ca-bundle.pem`. Если домен `gu-st.ru` недоступен, скачайте файлы вручную:

```bash
cd /opt/river-house-bot
curl -fsSL -o certs/russian_trusted_root_ca.pem https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt
curl -fsSL -o certs/russian_trusted_sub_ca.pem  https://gu-st.ru/content/lending/russian_trusted_sub_ca_pem.crt
cat certs/russian_trusted_root_ca.pem > certs/ca-bundle.pem
echo >> certs/ca-bundle.pem
cat certs/russian_trusted_sub_ca.pem >> certs/ca-bundle.pem
bash install.sh
```

## 3. Проверка

```bash
curl -s https://bot.example.ru/healthz
# {"status":"ok","db":"ok","max_token":true,...}

curl -s -H "Authorization: $MAX_BOT_TOKEN" https://platform-api2.max.ru/me
```

Внутри контейнера TLS тоже должен работать:

```bash
docker compose exec bot node -e "fetch('https://platform-api2.max.ru/me').then(r=>console.log(r.status))"
# 401 — нормально: значит TLS прошёл, токен не передан
```

## 4. Reverse proxy снаружи

Если 80/443 уже заняты (Nginx Proxy Manager, Traefik, nginx):

- установка с выбором режима 2 (бот слушает `127.0.0.1:8080`);
- в прокси укажите upstream `http://127.0.0.1:8080`;
- TLS-сертификат выпускает прокси;
- заголовки `Host`, `X-Forwarded-For`, `X-Forwarded-Proto` пробрасывайте как обычно.

## 5. Обновление

```bash
cd /opt/river-house-bot
git pull            # если ставили из клона
bash install.sh     # пересоберёт образ и перезапустит, .env сохранится
```

## 6. Бэкапы

```bash
# дамп базы
docker compose exec -T db pg_dump -U bot bot | gzip > /root/backup-$(date +%F).sql.gz

# восстановление
gunzip -c backup-2026-12-11.sql.gz | docker compose exec -T db psql -U bot -d bot
```

Снапшот всего сервера у провайдера — предпочтительный вариант.

## 7. Диагностика

| Симптом | Причина | Решение |
|---|---|---|
| `x509: certificate signed by unknown authority` | нет CA Минцифры | проверить `certs/ca-bundle.pem` и `NODE_EXTRA_CA_CERTS` |
| Вебхук не приходит | нет 200 за 30 с, не 443, невалидный TLS | `curl -i https://bot.example.ru/webhook/max`, логи Caddy |
| Через 8 часов апдейты пропали | MAX отписал после неудачных доставок | `docker compose exec bot node src/cli.js subscribe` |
| `502` от прокси | бот не запустился | `docker compose logs bot` |
| Порт занят | 80/443 заняты другим сервисом | режим 2 (внешний proxy) |

## 8. Удаление

```bash
cd /opt/river-house-bot
docker compose --profile tls down -v   # -v удалит базу
docker compose exec bot node src/cli.js unsubscribe || true
rm -rf /opt/river-house-bot
```
