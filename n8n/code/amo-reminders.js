// River House: ежедневные напоминания по фиксациям (вход — строки из SQL reminders.sql).
// 1) за 10 дней до окончания фиксации — сообщение агенту через MAX-бот;
// 2) в день окончания — примечание и задача менеджеру (МПП) в amoCRM.

const CFG = {
  amoBaseUrl: 'https://riverhouse.amocrm.ru',
  amoProxyUrl: 'https://n8n.nitservice.ru/webhook/riverhouse-amo-proxy',
  amoProxyToken: 'REPLACE_PROXY_TOKEN',
  mppUserId: 8895762, // ответственный МПП (уточнить у заказчика)
  botBaseUrl: 'https://max-bot.river-house.ru',
  botToken: 'REPLACE_BOT_INTERNAL_TOKEN',
};

const http = this.helpers.httpRequest.bind(this.helpers);

function normPhone(raw) {
  let d = String(raw || '').replace(/[^0-9+]/g, '').replace(/(?!^)\+/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.length === 11 && (d.startsWith('8') || d.startsWith('7'))) return '+7' + d.slice(1);
  if (d.length === 10 && d.startsWith('9')) return '+7' + d;
  return d ? '+' + d : '';
}

function agentIdFromLink(value) {
  if (!value) return null;
  const s = String(value);
  let m = s.match(/\/contacts\/detail\/([0-9]+)/);
  if (m) return m[1];
  m = s.match(/\/contacts\/([0-9]+)(?:\/)?$/);
  if (m) return m[1];
  if (/^[0-9]+$/.test(s)) return s;
  return null;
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

async function amo(method, path, body) {
  return await http({
    method: 'POST',
    url: CFG.amoProxyUrl,
    headers: { 'Content-Type': 'application/json', 'X-Proxy-Token': CFG.amoProxyToken },
    json: true,
    timeout: 30000,
    body: { method, path, body },
  });
}

async function botLookup(phone) {
  try {
    return await http({
      method: 'GET',
      url: CFG.botBaseUrl + '/webhook/max?phone=' + encodeURIComponent(phone),
      headers: {
        'X-Internal-Token': CFG.botToken,
        'X-Internal-Path': '/internal/agent-lookup',
      },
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
      url: CFG.botBaseUrl + '/webhook/max',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Token': CFG.botToken,
        'X-Internal-Path': '/internal/notify',
      },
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
  await amo('POST', '/contacts/notes', [{
    entity_id: Number(contactId),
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

const results = [];
for (const item of $input.all()) {
  const j = item.json || {};
  if (!j.action || !j.contact_id) continue;
  const res = { contact_id: j.contact_id, action: j.action, fix_end: j.fix_end };

  try {
    if (j.action === 'reminder_10d') {
      const agentId = agentIdFromLink(j.agent_link);
      if (!agentId) {
        res.error = 'agent link not found';
        results.push(res);
        continue;
      }
      const agent = await amo('GET', `/contacts/${agentId}?with=custom_fields`);
      const agentPhone = phonesOf(agent)[0] || '';
      const found = agentPhone ? await botLookup(agentPhone) : null;
      if (!found || !found.max_user_id) {
        res.error = `agent ${agentPhone || agentId} not found in bot`;
        results.push(res);
        continue;
      }
      const text = `Напоминаем: через 10 дней (${j.fix_end}) заканчивается фиксация клиента ${j.name || ''}${j.client_phone ? ' (' + j.client_phone + ')' : ''}.`;
      res.sent = await botNotify(found.max_user_id, text);
    }

    if (j.action === 'expired') {
      const text = `Фиксация клиента ${j.name || ''}${j.client_phone ? ' (' + j.client_phone + ')' : ''} истекла ${j.fix_end}. Проверьте дальнейшую работу с клиентом.`;
      await addNote(j.contact_id, text);
      await createTask(j.contact_id, text);
      res.processed = true;
    }
  } catch (e) {
    res.error = String(e.message || e);
  }
  results.push(res);
}

return [{ json: { processed: results.length, results } }];
