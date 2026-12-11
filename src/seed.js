import { cfg, logInfo } from './config.js';
import { one, q } from './db.js';

export const CONTENT_DEFAULTS = {
  terms: {
    title: 'Условия сотрудничества',
    body:
      'Условия сотрудничества с ЖК River House:\n\n' +
      '1. Клиент считается зафиксированным за агентом на 45 календарных дней с даты подачи заявки.\n' +
      '2. Фиксация распространяется на родственников клиента.\n' +
      '3. Если клиент уже зафиксирован за другим агентом, вы можете получить полную комиссию, ' +
      'если приведёте клиента на показ и будете сопровождать сделку.\n' +
      '4. Если клиент закреплён за отделом продаж, вознаграждение составит 50% установленной агентской комиссии ' +
      'при показе и сопровождении сделки.\n' +
      '5. Срок фиксации не продлевается автоматически.\n\n' +
      'Актуальную версию регламента предоставляет менеджер по работе с партнёрами.',
    payload: {},
  },
  commission: {
    title: 'Размер комиссионного вознаграждения',
    body:
      'Актуальные ставки агентского вознаграждения:\n\n' +
      'Квартиры до 100 м² — 2,5%\n' +
      'Квартиры свыше 100 м² — 4%\n' +
      'Коммерческие помещения — 4%\n' +
      'Паркинг и кладовые — 2,5%\n\n' +
      'База расчёта — чистая стоимость объекта без субсидирования.\n' +
      'Размер и порядок выплаты подтверждает сотрудник; бот выплату не назначает.',
    payload: {},
  },
  promo: {
    title: 'Акции и предложения',
    body:
      'Действующих акций сейчас нет.\n\n' +
      'Как только появятся новые предложения, они появятся в этом разделе. ' +
      'Актуальные условия также можно уточнить у менеджера по работе с партнёрами.',
    payload: {},
  },
  presentation: {
    title: 'Презентация ЖК River House',
    body:
      'Актуальная презентация ЖК River House доступна по ссылке ниже. ' +
      'Файл можно сохранить и передать клиенту.',
    payload: { url: '' },
  },
  manager_contacts: {
    title: 'Связаться с менеджером',
    body: 'Менеджер по работе с партнёрами:',
    payload: { url: cfg.managerMaxUrl, phone: cfg.managerPhone },
  },
};

export async function seedContent() {
  for (const [code, block] of Object.entries(CONTENT_DEFAULTS)) {
    const current = await one(
      'select id from bot.content_blocks where code = $1 and is_current limit 1',
      [code],
    );
    if (current) continue;
    await q(
      `insert into bot.content_blocks (code, version, title, body_md, payload, is_current, published_at, published_by)
       values ($1, 1, $2, $3, $4, true, now(), 'system')
       on conflict (code, version) do nothing`,
      [code, block.title, block.body, block.payload],
    );
    logInfo('content seeded', { code });
  }

  await q(
    `update bot.settings set value = to_jsonb($1::text), updated_at = now() where key = 'manager.max_url'`,
    [cfg.managerMaxUrl],
  ).catch(() => {});
  await q(
    `insert into bot.settings (key, value) values ('manager.max_url', to_jsonb($1::text))
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [cfg.managerMaxUrl],
  ).catch(() => {});
}

export async function getContent(code) {
  const row = await one(
    'select title, body_md, payload from bot.content_blocks where code = $1 and is_current limit 1',
    [code],
  );
  return row;
}

export async function publishContent({ code, title, body, payload }) {
  const version = await one(
    'select coalesce(max(version), 0) + 1 as v from bot.content_blocks where code = $1',
    [code],
  );
  await q('update bot.content_blocks set is_current = false where code = $1 and is_current', [code]);
  const row = await one(
    `insert into bot.content_blocks (code, version, title, body_md, payload, is_current, published_at, published_by)
     values ($1, $2, $3, $4, $5, true, now(), 'admin') returning id, version`,
    [code, version.v, title, body, payload ?? {}],
  );
  return row;
}
