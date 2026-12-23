// River House: решение сотрудника в amoCRM (смена этапа сделки) -> MAX-бот.
// amoCRM вызывает этот вебхук при изменении сделки.
// После решения бота воркфлоу сам дописывает поля фиксации на контакт клиента.

const CFG = {
  amoBaseUrl: 'https://riverhouse.amocrm.ru',
  amoProxyUrl: 'https://n8n.nitservice.ru/webhook/riverhouse-amo-proxy',
  amoProxyToken: 'REPLACE_PROXY_TOKEN',
  stageApprovedId: 91245530, // «Работа агента с клиентом» (тестовая воронка)
  stageRejectedId: 91245562, // «Фиксация отклонена» (тестовая воронка)
  botBaseUrl: 'https://max-bot.river-house.ru',
  botToken: 'REPLACE_BOT_INTERNAL_TOKEN',
  fields: { fixStart: 1087063, fixEnd: 1087057, agentLink: 1087061 },
};

const http = this.helpers.httpRequest.bind(this.helpers);

function normPhone(raw) {
  let d = String(raw || '').replace(/[^0-9+]/g, '').replace(/(?!^)\+/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.length === 11 && (d.startsWith('8') || d.startsWith('7'))) return '+7' + d.slice(1);
  if (d.length === 10 && d.startsWith('9')) return '+7' + d;
  return d ? '+' + d : '';
}

function dateUnix(s) {
  if (!s) return null;
  const t = Date.parse(String(s) + 'T00:00:00+03:00');
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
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

function pickByPhone(list, phone) {
  const n = normPhone(phone);
  return list.find((c) => phonesOf(c).some((p) => p === n)) || null;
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

async function searchContacts(query) {
  const res = await amo('GET', `/contacts?query=${encodeURIComponent(query)}&with=custom_fields&limit=50`);
  return (res && res._embedded && res._embedded.contacts) || [];
}

let payload = $json.body || $json;
if (typeof payload === 'string') {
  try { payload = JSON.parse(payload); } catch (e) { payload = {}; }
}
payload = payload || {};

const leads = [];
for (const key of ['status', 'update', 'add']) {
  const arr = payload.leads && payload.leads[key];
  if (Array.isArray(arr)) leads.push(...arr);
}
if (!leads.length) return [{ json: { skipped: true, reason: 'no leads in webhook payload' } }];

const results = [];
for (const item of leads) {
  const leadId = item.id || item.lead_id;
  if (!leadId) continue;

  let decision = null;
  const eventStatus = Number(item.status_id || item.new_status_id || 0);
  if (CFG.stageApprovedId && eventStatus === CFG.stageApprovedId) decision = 'approved';
  if (CFG.stageRejectedId && eventStatus === CFG.stageRejectedId) decision = 'rejected';

  let lead;
  try {
    lead = await amo('GET', `/leads/${leadId}?with=contacts`);
  } catch (e) {
    results.push({ lead_id: leadId, error: 'lead fetch: ' + String(e.message || e) });
    continue;
  }

  if (!decision) {
    if (CFG.stageApprovedId && Number(lead.status_id) === CFG.stageApprovedId) decision = 'approved';
    else if (CFG.stageRejectedId && Number(lead.status_id) === CFG.stageRejectedId) decision = 'rejected';
  }
  if (!decision) {
    results.push({ lead_id: leadId, skipped: 'status is not approved/rejected' });
    continue;
  }

  const m = String(lead.name || '').match(/req:([0-9a-fA-F-]{36})/);
  const requestId = m ? m[1] : null;
  if (!requestId) {
    results.push({ lead_id: leadId, skipped: 'request_id not found in deal name' });
    continue;
  }

  try {
    const bot = await http({
      method: 'POST',
      url: CFG.botBaseUrl + '/webhook/max',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Token': CFG.botToken,
        'X-Internal-Path': '/internal/amo/decision',
      },
      json: true,
      timeout: 30000,
      body: { request_id: requestId, decision, comment: `Решение по сделке amoCRM #${leadId}` },
    });

    if (decision === 'approved' && bot && !bot.already && bot.starts_on && bot.expires_on) {
      const contact = (lead._embedded && lead._embedded.contacts && lead._embedded.contacts[0]) || null;
      const agentPhone = normPhone(bot.agent_phone);
      let agentContact = null;
      if (agentPhone) {
        const list = await searchContacts(agentPhone);
        agentContact = pickByPhone(list, agentPhone);
      }
      if (contact && contact.id && agentContact && agentContact.id) {
        const cf = [
          { field_id: CFG.fields.fixStart, values: [{ value: dateUnix(bot.starts_on) }] },
          { field_id: CFG.fields.fixEnd, values: [{ value: dateUnix(bot.expires_on) }] },
          { field_id: CFG.fields.agentLink, values: [{ value: `${CFG.amoBaseUrl}/contacts/detail/${agentContact.id}` }] },
        ].filter((f) => f.values[0].value !== null && f.values[0].value !== undefined);
        await amo('PATCH', `/contacts/${contact.id}`, { custom_fields_values: cf });
        await amo('POST', '/leads/notes', [{
          entity_id: Number(leadId),
          note_type: 'common',
          params: { text: `Фиксация подтверждена РОП: клиент ${bot.client_name || ''}, агент ${bot.agent_fio || ''} (${bot.agent_phone || ''}), срок ${bot.starts_on} — ${bot.expires_on}. Заявка ${requestId}.` },
        }]);
      } else {
        results.push({ lead_id: leadId, request_id: requestId, warning: 'approved but contact/agent contact not found; fields not updated' });
      }
    } else if (decision === 'rejected') {
      try {
        await amo('POST', '/leads/notes', [{
          entity_id: Number(leadId),
          note_type: 'common',
          params: { text: `Фиксация отклонена РОП. Заявка ${requestId}.` },
        }]);
      } catch (e) { /* примечание не критично */ }
    }

    results.push({ lead_id: leadId, request_id: requestId, decision, bot });
  } catch (e) {
    results.push({ lead_id: leadId, request_id: requestId, error: 'bot call: ' + String(e.message || e) });
  }
}

return [{ json: { processed: results.length, results } }];
