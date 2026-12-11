# Контент и администрирование

Тексты разделов лежат в таблице `bot.content_blocks` с версиями. Бот читает текущую версию с кешем 60 секунд.

## Обновление через API

```bash
curl -u admin:<ADMIN_PASSWORD> \
  -X POST https://bot.example.ru/admin/api/content \
  -H 'Content-Type: application/json' \
  -d '{
    "code": "commission",
    "title": "Размер комиссионного вознаграждения",
    "body": "Квартиры до 100 м² — 2,5%\nКвартиры свыше 100 м² — 4%\n..."
  }'
```

Коды блоков: `terms`, `commission`, `promo`, `presentation`, `manager_contacts`.

Для презентации ссылка кладётся в `payload`:

```bash
curl -u admin:<ADMIN_PASSWORD> \
  -X POST https://bot.example.ru/admin/api/content \
  -H 'Content-Type: application/json' \
  -d '{
    "code": "presentation",
    "title": "Презентация ЖК River House",
    "body": "Актуальная презентация ЖК River House доступна по ссылке ниже.",
    "payload": {"url": "https://example.ru/river-house.pdf"}
  }'
```

Список версий:

```bash
curl -u admin:<ADMIN_PASSWORD> https://bot.example.ru/admin/api/content
```

## Правила оформления

MAX поддерживает только подмножество markdown: заголовки, жирный, курсив, зачёркивание, цитаты, ссылки, инлайн-код. **Списки, таблицы и горизонтальные линии не рендерятся** — пишите абзацами и строками.

Лимит одного сообщения — 4000 символов. Более длинный текст бот разобьёт на несколько сообщений по абзацам.

## Работа с базой напрямую

```bash
docker compose exec -T db psql -U bot -d bot -c \
  "select code, version, is_current, published_at from bot.content_blocks order by code, version desc;"
```

Откат на предыдущую версию:

```sql
update bot.content_blocks set is_current = false where code = 'commission' and is_current;
update bot.content_blocks set is_current = true where code = 'commission' and version = 3;
```
