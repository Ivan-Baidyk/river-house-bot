// River House: ежедневные напоминания по фиксациям.
// 1) за 10 дней до окончания фиксации — сообщение агенту через MAX-бот;
// 2) в день окончания — примечание в карточке и задача менеджеру (МПП/РОП) в amoCRM.
// Поля контакта: Фиксация (начало) 1087063, Фиксация (конец) 1087057,
// Закреплен (связь) 1087061 (ссылка на карточку агента).

const ENV = (typeof $env !== 'undefined' && $env) ? $env : {};
const CFG = {
  amoBaseUrl: (ENV.AMO_BASE_URL || 'https://riverhouse.amocrm.ru').replace(/\/$/, ''),
  amoToken: ENV.AMO_TOKEN || 'REPLACE_AMO_TOKEN',
  mppUserId: Number(ENV.AMO_MPP_USER_ID || 0),
  botBaseUrl: (ENV.BOT_BASE_URL || 'https://max-bot.river-house.ru').replace(/\/$/, ''),
  botToken: ENV.BOT_INTERNAL_TOKEN || 'REPLACE_BOT_INTERNAL_TOKEN',
  fields: {
    fixStart: 1087063,
    fixEnd: 1087057,
    agentLink: 1087061,
  },
};

const http = this.helpers.httpRequest.bind(this.helpers);

function normPhone(raw) {
  let d = String(raw || '').replace(/[^\d+]/g, '').replace(/(?!^)\+/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.length === 11 && (d.startsWith('8') || d.startsWith('7'))) return '+7' + d.slice(1);
  if (d.length === 10 && d.startsWith('9')) return '+7' + d;
  return d ? '+' + d : '';
}

function fieldValue(obj, id) {
  const f = (obj.custom_fields_values || []).find((x) => Number(x.field_id) === Number(id));
  return f && f.values && f.values.length ? f.values[0].value : undefined;
}

function toYmd(v) {
  if (v === null || v === undefined || v === '') return null;
  let ms;
  if (typeof v === 'number') {
    ms = v * 1000;
  } else {
    const s = String(v).trim();
    if (/^\d+$/.test(s)) ms = Number(s) * (s.length > 10 ? 1 : 1000);
    else {
      const t = Date.parse(s);
      if (!Number.isFinite(t)) return null;
      ms = t;
    }
  }
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date(ms));
}

function addDays(ymd, n) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function phonesOf(c) {
  const out = [];
  for (const f of c.custom_fields_values || []) {
    if (f.field_code === 'PHONE' || /телефон/i.test(f.field_name || '') || f.field_type === 'phone') {
      for (const v of f.values || []) if (v.value) out.push(normPhone(v.value));
    }
  }
  return out;
}

function agentIdFromLink(value) {
  if (!value) return null;
  const s = String(value);
  let m = s.match(/\/contacts\/detail\/(\d+)/);
  if (m) return m[1];
  m = s.match(/\/contacts\/(\d+)(?:\/)?$/);
  if (m) return m[1];
  if (/^\d+$/.test(s)) return s;
  return null;
}

async function amo(method, path, body) {
  const opts = {
    method,
    url: CFG.amoBaseUrl + '/api/v4' + path,
    headers: { Authorization: 'Bearer ' + CFG.amoToken, 'Content-Type': 'application/json' },
    json: true,
    timeout: 30000,
  };
  if (body !== undefined) opts.body = body;
  return await http(opts);
}

async function botLookup(phone) {
  try {
    return await http({
      method: 'GET',
      url: CFG.botBaseUrl + '/internal/agent-lookup?phone=' + encodeURIComponent(phone),
      headers: { 'X-Internal-Token': CFG.botToken },
      json: true,
      timeout: 20000,
    });
  } catch (e) {
    return null;
  }
}

async function botNotify(maxUserId, text) {
  if (!maxUserId) return false;
  try {
    await http({
      method: 'POST',
      url: CFG.botBaseUrl + '/internal/notify',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Token': CFG.botToken },
      json: true,
      timeout: 20000,
      body: { max_user_id: maxUserId, text },
    });
    return true;
  } catch (e) {
    return false;
  }
}

async function addNote(contactId, text) {
  await amo('POST', '/notes', [{
    entity_id: Number(contactId),
    entity_type: 'contacts',
    note_type: 'common',
    params: { text: String(text).slice(0, 6000) },
  }]);
}

async function createTask(contactId, text) {
  if (!CFG.mppUserId) return;
  await amo('POST', '/tasks', [{
    entity_id: Number(contactId),
    entity_type: 'contacts',
    responsible_user_id: CFG.mppUserId,
    text: String(text).slice(0, 1000),
    complete_till: Math.floor(Date.now() / 1000) + 86400,
  }]);
}

const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date());
const reminderDate = addDays(today, 10);

// Забираем все контакты с кастомными полями (пагинация).
const contacts = [];
let page = 1;
for (;;) {
  const res = await amo('GET', `/contacts?with=custom_fields&limit=250&page=${page}`);
  const list = (res && res._embedded && res._embedded.contacts) || [];
  contacts.push(...list);
  const pages = res && res._page_count ? Number(res._page_count) : 1;
  if (!list.length || page >= pages || page > 200) break;
  page++;
}

const summary = { today, reminderDate, scanned: contacts.length, reminders: 0, expired: 0, errors: [] };

for (const c of contacts) {
  const end = toYmd(fieldValue(c, CFG.fields.fixEnd));
  if (!end) continue;

  try {
    if (end === reminderDate) {
      const link = fieldValue(c, CFG.fields.agentLink);
      const agentId = agentIdFromLink(link);
      if (!agentId) {
        summary.errors.push(`contact ${c.id}: agent link not found`);
        continue;
      }
      const agent = await amo('GET', `/contacts/${agentId}?with=custom_fields`);
      const agentPhones = phonesOf(agent);
      const agentPhone = agentPhones[0] || '';
      const found = agentPhone ? await botLookup(agentPhone) : null;
      if (!found || !found.max_user_id) {
        summary.errors.push(`contact ${c.id}: agent ${agentPhone || agentId} not found in bot`);
        continue;
      }
      const clientPhone = phonesOf(c)[0] || '';
      const text = `Напоминаем: через 10 дней (${end}) заканчивается фиксация клиента ${c.name || ''}${clientPhone ? ' (' + clientPhone + ')' : ''}.`;
      const sent = await botNotify(found.max_user_id, text);
      if (sent) summary.reminders++;
      else summary.errors.push(`contact ${c.id}: notify failed`);
    }

    if (end === today) {
      const agentLink = fieldValue(c, CFG.fields.agentLink);
      const text = `Фиксация клиента ${c.name || ''}${phonesOf(c)[0] ? ' (' + phonesOf(c)[0] + ')' : ''} истекла ${end}. Проверьте дальнейшую работу с клиентом.`;
      await addNote(c.id, text);
      await createTask(c.id, text);
      summary.expired++;
    }
  } catch (e) {
    summary.errors.push(`contact ${c.id}: ${String(e.message || e)}`);
  }
}

return [{ json: summary }];
