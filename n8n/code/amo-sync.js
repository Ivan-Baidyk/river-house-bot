// River House: синхронизация решения MAX-бота с amoCRM.
// Вызывается вебхуком из outbox бота (событие fixation.decided).
// ВАЖНО: это Code-нода n8n. Переменные окружения в ней недоступны
// (N8N_BLOCK_ENV_ACCESS_IN_NODE). Все настройки задаются в CFG ниже.

const CFG = {
  amoBaseUrl: 'https://riverhouse.amocrm.ru',
  amoProxyUrl: 'https://n8n.nitservice.ru/webhook/riverhouse-amo-proxy',
  amoProxyToken: 'REPLACE_PROXY_TOKEN',
  pipelineId: 11664682, // тестовая воронка «Партнеры Тест»
  stageFixationId: 91245522, // этап «Фиксация от АН»
  stageApprovedId: 91245530, // этап «Работа агента с клиентом» (одобрено)
  stageRejectedId: 91245562, // этап «Фиксация отклонена»
  mppUserId: 8895762, // ответственный МПП (уточнить у заказчика)
  ropUserId: 8895762, // РОП (уточнить у заказчика)
  sourceId: 17403118, // источник «API»
  botBaseUrl: 'https://max-bot.river-house.ru',
  botToken: 'REPLACE_BOT_INTERNAL_TOKEN',
  n8nToken: '',
  fields: {
    agentFlag: 1087039, // Агент (флаг)
    agency: 1087041, // Агентство (текст)
    fixStart: 1087063, // Фиксация (начало) (дата)
    fixEnd: 1087057, // Фиксация (конец) (дата)
    agentLink: 1087061, // Закреплен (связь) (ссылка на карточку агента)
  },
  // Поля сделки заполняются, только если они созданы в amoCRM и указаны их ID.
  dealFields: {
    requestId: 0,
    agentFio: 0,
    agentPhone: 0,
    agency: 0,
    legalEntity: 0,
    fixStart: 0,
    fixEnd: 0,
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

function dateUnix(s) {
  if (!s) return null;
  const t = Date.parse(String(s) + 'T00:00:00+03:00');
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

function fval(obj, id) {
  const f = (obj && obj.custom_fields_values || []).find((x) => Number(x.field_id) === Number(id));
  return f && f.values && f.values.length ? f.values[0].value : undefined;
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

// Все вызовы amoCRM идут через n8n-воркфлоу «amoCRM API proxy»
// (OAuth2-креденшел amoCRM хранится только в n8n, токен в код не попадает).
async function amo(method, path, body) {
  return await http({
    method: 'POST',
    url: CFG.amoProxyUrl,
    headers: {
      'Content-Type': 'application/json',
      'X-Proxy-Token': CFG.amoProxyToken,
    },
    json: true,
    timeout: 30000,
    body: { method, path, body },
  });
}

async function searchContacts(query) {
  const res = await amo('GET', `/contacts?query=${encodeURIComponent(query)}&with=custom_fields&limit=50`);
  return (res && res._embedded && res._embedded.contacts) || [];
}

function pickByPhone(list, phone) {
  const n = normPhone(phone);
  return list.find((c) => phonesOf(c).some((p) => p === n)) || null;
}

function contactLink(c) {
  return `${CFG.amoBaseUrl}/contacts/detail/${c.id}`;
}

async function ensureAgent(agent) {
  const phone = normPhone(agent.phone);
  if (!phone) throw new Error('agent.phone is required');
  const list = await searchContacts(phone);
  let c = pickByPhone(list, phone);
  const agency = agent.is_private ? 'Частный агент' : (agent.agency || '');
  const fields = [
    { field_id: CFG.fields.agentFlag, values: [{ value: true }] },
    { field_id: CFG.fields.agency, values: [{ value: agency }] },
  ];
  if (c) {
    await amo('PATCH', `/contacts/${c.id}`, { custom_fields_values: fields });
    return c;
  }
  const res = await amo('POST', '/contacts', [{
    name: agent.fio || ('Агент ' + phone),
    custom_fields_values: [
      { field_code: 'PHONE', values: [{ value: phone, enum_code: 'WORK' }] },
      ...fields,
    ],
  }]);
  const created = res && res._embedded && res._embedded.contacts && res._embedded.contacts[0];
  if (!created || !created.id) throw new Error('agent contact create failed: ' + JSON.stringify(res).slice(0, 500));
  return created;
}

async function ensureClient(clientName, phone) {
  const list = await searchContacts(phone);
  let c = pickByPhone(list, phone);
  if (c) return c;
  const res = await amo('POST', '/contacts', [{
    name: clientName || 'Клиент MAX',
    custom_fields_values: [
      { field_code: 'PHONE', values: [{ value: phone, enum_code: 'WORK' }] },
    ],
  }]);
  const created = res && res._embedded && res._embedded.contacts && res._embedded.contacts[0];
  if (!created || !created.id) throw new Error('client contact create failed: ' + JSON.stringify(res).slice(0, 500));
  return created;
}

async function findLeadByRequest(requestId) {
  if (!requestId) return null;
  try {
    const res = await amo('GET', `/leads?query=${encodeURIComponent('req:' + requestId)}&limit=20`);
    const leads = (res && res._embedded && res._embedded.leads) || [];
    return leads.find((l) => String(l.name || '').includes('req:' + requestId)) || null;
  } catch (e) {
    return null;
  }
}

async function openLeads(contactId) {
  // "Активная" сделка — любая, кроме 142 (успешно) и 143 (закрыто и не реализовано),
  // независимо от воронки. У клиента по правилу должна быть только одна активная сделка.
  const c = await amo('GET', `/contacts/${contactId}?with=leads`);
  const linked = (c && c._embedded && c._embedded.leads) || [];
  const active = [];
  for (const l of linked) {
    const lead = await amo('GET', `/leads/${l.id}`);
    if ([142, 143].includes(Number(lead.status_id))) continue;
    active.push(lead);
  }
  return active;
}

async function patchFixation(contactId, data, agentLink) {
  const fields = [
    { field_id: CFG.fields.fixStart, values: [{ value: dateUnix(data.fixation_starts_on) }] },
    { field_id: CFG.fields.fixEnd, values: [{ value: dateUnix(data.fixation_expires_on) }] },
    { field_id: CFG.fields.agentLink, values: [{ value: agentLink }] },
  ].filter((f) => f.values[0].value !== null && f.values[0].value !== undefined);
  if (fields.length) await amo('PATCH', `/contacts/${contactId}`, { custom_fields_values: fields });
}

async function createDeal(client, event) {
  const d = event.data || {};
  if (!CFG.pipelineId || !CFG.stageFixationId) {
    throw new Error('CFG: AMO_PIPELINE_ID и AMO_STAGE_FIXATION_ID не заполнены');
  }
  const cf = [];
  const add = (id, value) => {
    if (id && value !== undefined && value !== null && value !== '') cf.push({ field_id: id, values: [{ value }] });
  };
  add(CFG.dealFields.requestId, d.request_id);
  add(CFG.dealFields.agentFio, event.agent && event.agent.fio);
  add(CFG.dealFields.agentPhone, event.agent && event.agent.phone);
  add(CFG.dealFields.agency, event.agent && (event.agent.agency || (event.agent.is_private ? 'Частный агент' : '')));
  add(CFG.dealFields.legalEntity, event.agent && event.agent.legal_entity);
  add(CFG.dealFields.fixStart, dateUnix(d.fixation_starts_on));
  add(CFG.dealFields.fixEnd, dateUnix(d.fixation_expires_on));

  const body = {
    name: `Фиксация от АН: ${d.client_name || ''} — ${(event.agent && event.agent.fio) || ''} (req:${d.request_id})`,
    pipeline_id: CFG.pipelineId,
    status_id: CFG.stageFixationId,
    _embedded: { contacts: [{ id: Number(client.id) }] },
  };
  if (CFG.mppUserId) body.responsible_user_id = CFG.mppUserId;
  if (CFG.sourceId) body.source_id = CFG.sourceId;
  if (cf.length) body.custom_fields_values = cf;

  const res = await amo('POST', '/leads', [body]);
  const lead = res && res._embedded && res._embedded.leads && res._embedded.leads[0];
  if (!lead || !lead.id) throw new Error('lead create failed: ' + JSON.stringify(res).slice(0, 500));
  return lead;
}

async function addNote(entityType, entityId, text) {
  // amoCRM API v4: POST /api/v4/{entity_type}/notes
  await amo('POST', `/${entityType}/notes`, [{
    entity_id: Number(entityId),
    note_type: 'common',
    params: { text: String(text).slice(0, 6000) },
  }]);
}

async function createTask(entityType, entityId, userId, text) {
  if (!userId) return;
  await amo('POST', '/tasks', [{
    entity_id: Number(entityId),
    entity_type: entityType,
    responsible_user_id: userId,
    text: String(text).slice(0, 1000),
    complete_till: Math.floor(Date.now() / 1000) + 86400,
  }]);
}

let payload = $json.body || $json;
if (typeof payload === 'string') {
  try { payload = JSON.parse(payload); } catch (e) { payload = {}; }
}
const headers = $json.headers || {};
if (CFG.n8nToken && headers['x-internal-token'] !== CFG.n8nToken) {
  return [{ json: { skipped: true, reason: 'bad token' } }];
}
const event = payload || {};
if (event.event_type !== 'fixation.decided') {
  return [{ json: { skipped: true, event_type: event.event_type || null } }];
}

const d = event.data || {};
const agent = event.agent || {};
const clientPhone = normPhone(d.client_phone);
const agentPhone = normPhone(agent.phone);
const result = { ok: true, decision: d.decision, request_id: d.request_id };

try {
  if (!clientPhone || !agentPhone) throw new Error('client_phone/agent phone is required');

  if (['NEW_CLIENT', 'NEW_FIXATION'].includes(d.decision)) {
    const agentContact = await ensureAgent(agent);
    const clientContact = await ensureClient(d.client_name, clientPhone);
    const agentLink = contactLink(agentContact);
    const existingDeal = await findLeadByRequest(d.request_id);
    if (existingDeal) {
      // Повторная доставка события после сбоя: сделку уже создали ранее.
      await patchFixation(clientContact.id, d, agentLink);
      result.lead_id = existingDeal.id;
      result.contact_id = clientContact.id;
      result.agent_contact_id = agentContact.id;
      result.duplicate = true;
      return [{ json: result }];
    }
    const leads = await openLeads(clientContact.id);

    if (leads.length > 0) {
      // У клиента уже есть активная сделка (любой этап, кроме 142/143);
      // вторую не создаём, но фиксацию записываем в существующую карточку.
      await patchFixation(clientContact.id, d, agentLink);
      const text = `Фиксация клиента ${d.client_name || ''} (${d.client_phone || ''}) агентом ${agent.fio || ''} (${agentPhone}) записана в существующую карточку. У клиента есть активная сделка, новая сделка не создаётся. Заявка ${d.request_id}.`;
      for (const lead of leads) await addNote('leads', lead.id, text);
      await createTask('leads', leads[0].id, CFG.ropUserId || CFG.mppUserId, text);
      result.conflict = 'active_lead_exists';
      result.lead_ids = leads.map((l) => l.id);
      result.contact_id = clientContact.id;
      result.agent_contact_id = agentContact.id;
    } else {
      await patchFixation(clientContact.id, d, agentLink);
      const deal = await createDeal(clientContact, event);
      result.lead_id = deal.id;
      result.contact_id = clientContact.id;
      result.agent_contact_id = agentContact.id;
      await addNote('leads', deal.id,
        `Клиент: ${d.client_name || ''}\nТелефон клиента: ${d.client_phone || ''}\n` +
        `Агент: ${agent.fio || ''}\nТелефон агента: ${agent.phone || ''}\n` +
        `Агентство: ${agent.agency || (agent.is_private ? 'Частный агент' : '')}\n` +
        `Подана: ${d.submitted_at || ''}\n` +
        `Фиксация: ${d.fixation_starts_on || ''} — ${d.fixation_expires_on || ''}\n` +
        `Канал: партнёрский (бот MAX), заявка ${d.request_id}`);
      if (CFG.mppUserId) {
        await createTask('leads', deal.id, CFG.mppUserId,
          `Проверить фиксацию клиента ${d.client_name || ''} (агент ${agent.fio || ''}, ${agent.phone || ''}).`);
      }
    }
  } else if (d.decision === 'MANUAL_REVIEW') {
    // Спорная ситуация: создаём сделку на этапе «Фиксация от АН» для решения РОП.
    // После перевода сделки в «Работа агента с клиентом» (одобрено) или
    // «Фиксация отклонена» воркфлоу 02 передаст решение боту.
    const agentContact = await ensureAgent(agent);
    const clientContact = await ensureClient(d.client_name, clientPhone);
    const existingDeal = await findLeadByRequest(d.request_id);
    if (existingDeal) {
      result.lead_id = existingDeal.id;
      result.contact_id = clientContact.id;
      result.agent_contact_id = agentContact.id;
      result.duplicate = true;
      return [{ json: result }];
    }
    const leads = await openLeads(clientContact.id);
    const text = `Спорная ситуация: попытка фиксации клиента ${d.client_name || ''} (${d.client_phone || ''}) агентом ${agent.fio || ''} (${agentPhone}), заявка ${d.request_id}. Нужно решение РОП: «Работа агента с клиентом» — одобрить, «Фиксация отклонена» — отклонить.`;
    if (leads.length > 0) {
      await addNote('leads', leads[0].id, text);
      await createTask('leads', leads[0].id, CFG.ropUserId || CFG.mppUserId, text);
      result.lead_id = leads[0].id;
      result.existing_lead = true;
    } else {
      const ev = { ...event, data: { ...d, fixation_starts_on: null, fixation_expires_on: null } };
      const deal = await createDeal(clientContact, ev);
      result.lead_id = deal.id;
      await addNote('leads', deal.id, text);
      await createTask('leads', deal.id, CFG.ropUserId || CFG.mppUserId, text);
    }
    result.contact_id = clientContact.id;
    result.agent_contact_id = agentContact.id;
  } else {
    // SAME_AGENT / OTHER_AGENT / OP_LOCKED / CRM_ERROR:
    // сделку не создаём, фиксацию не меняем, пишем историю в карточку клиента.
    const list = await searchContacts(clientPhone);
    const clientContact = pickByPhone(list, clientPhone);
    if (clientContact) {
      const text = `Попытка фиксации клиента агентом ${agent.fio || ''} (${agentPhone}), заявка ${d.request_id}. Решение: ${d.decision}.`;
      await addNote('contacts', clientContact.id, text);
      if (['OTHER_AGENT', 'OP_LOCKED'].includes(d.decision)) {
        await createTask('contacts', clientContact.id, CFG.ropUserId || CFG.mppUserId, text);
      }
      result.contact_id = clientContact.id;
    }
  }
} catch (err) {
  // Пробрасываем ошибку: n8n вернёт 5xx, и бот повторит доставку из outbox.
  throw new Error(String(err && err.message ? err.message : err));
}

return [{ json: result }];
