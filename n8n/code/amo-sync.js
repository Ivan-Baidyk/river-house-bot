// River House: синхронизация решения MAX-бота с amoCRM.
// Вызывается вебхуком из outbox бота (событие fixation.decided).
// Настройки можно задать через переменные окружения n8n (AMO_*, BOT_*),
// иначе заполните значения ниже вручную.

const ENV = (typeof $env !== 'undefined' && $env) ? $env : {};
const CFG = {
  amoBaseUrl: (ENV.AMO_BASE_URL || 'https://riverhouse.amocrm.ru').replace(/\/$/, ''),
  amoToken: ENV.AMO_TOKEN || 'REPLACE_AMO_TOKEN',
  pipelineId: Number(ENV.AMO_PIPELINE_ID || 0),
  stageFixationId: Number(ENV.AMO_STAGE_FIXATION_ID || 0),
  stageApprovedId: Number(ENV.AMO_STAGE_APPROVED_ID || 0),
  stageRejectedId: Number(ENV.AMO_STAGE_REJECTED_ID || 0),
  mppUserId: Number(ENV.AMO_MPP_USER_ID || 0),
  ropUserId: Number(ENV.AMO_ROP_USER_ID || 0),
  botBaseUrl: (ENV.BOT_BASE_URL || 'https://max-bot.river-house.ru').replace(/\/$/, ''),
  botToken: ENV.BOT_INTERNAL_TOKEN || 'REPLACE_BOT_INTERNAL_TOKEN',
  n8nToken: ENV.BOT_N8N_TOKEN || '',
  fields: {
    agentFlag: 1087039, // Агент (флаг)
    agency: 1087041, // Агентство (текст)
    fixStart: 1087063, // Фиксация (начало) (дата)
    fixEnd: 1087057, // Фиксация (конец) (дата)
    agentLink: 1087061, // Закреплен (связь) (ссылка на карточку агента)
  },
  // Поля сделки заполняются, только если они созданы в amoCRM и указаны их ID.
  dealFields: {
    requestId: Number(ENV.AMO_DEAL_FIELD_REQUEST_ID || 0),
    agentFio: Number(ENV.AMO_DEAL_FIELD_AGENT_FIO || 0),
    agentPhone: Number(ENV.AMO_DEAL_FIELD_AGENT_PHONE || 0),
    agency: Number(ENV.AMO_DEAL_FIELD_AGENCY || 0),
    legalEntity: Number(ENV.AMO_DEAL_FIELD_LEGAL_ENTITY || 0),
    fixStart: Number(ENV.AMO_DEAL_FIELD_FIX_START || 0),
    fixEnd: Number(ENV.AMO_DEAL_FIELD_FIX_END || 0),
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

async function amo(method, path, body) {
  const opts = {
    method,
    url: CFG.amoBaseUrl + '/api/v4' + path,
    headers: {
      Authorization: 'Bearer ' + CFG.amoToken,
      'Content-Type': 'application/json',
    },
    json: true,
    timeout: 30000,
  };
  if (body !== undefined) opts.body = body;
  return await http(opts);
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

async function openLeads(contactId) {
  try {
    const r = await amo('GET', `/contacts/${contactId}?with=leads`);
    const leads = (r && r._embedded && r._embedded.leads) || [];
    return leads.filter((l) => ![142, 143].includes(Number(l.status_id)));
  } catch (e) {
    return [];
  }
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
  if (cf.length) body.custom_fields_values = cf;

  const res = await amo('POST', '/leads', [body]);
  const lead = res && res._embedded && res._embedded.leads && res._embedded.leads[0];
  if (!lead || !lead.id) throw new Error('lead create failed: ' + JSON.stringify(res).slice(0, 500));
  return lead;
}

async function addNote(entityType, entityId, text) {
  await amo('POST', '/notes', [{
    entity_id: Number(entityId),
    entity_type: entityType,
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
    const leads = await openLeads(clientContact.id);

    if (leads.length > 0) {
      // У клиента уже есть активная сделка (например, прямой канал) — не создаём дубль.
      const text = `Попытка фиксации от агента ${agent.fio || ''} (${agentPhone}) по клиенту ${d.client_name || ''} (${d.client_phone || ''}) при наличии активной сделки. Требуется проверка РОП. Заявка ${d.request_id}.`;
      await addNote('contacts', clientContact.id, text);
      await createTask('contacts', clientContact.id, CFG.ropUserId || CFG.mppUserId, text);
      result.conflict = 'active_lead_exists';
      result.lead_ids = leads.map((l) => l.id);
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
        `Фиксация: ${d.fixation_starts_on || ''} — ${d.fixation_expires_on || ''}\n` +
        `Канал: партнёрский (бот MAX), заявка ${d.request_id}`);
      if (CFG.mppUserId) {
        await createTask('leads', deal.id, CFG.mppUserId,
          `Проверить фиксацию клиента ${d.client_name || ''} (агент ${agent.fio || ''}, ${agent.phone || ''}).`);
      }
    }
  } else {
    // SAME_AGENT / OTHER_AGENT / OP_LOCKED / MANUAL_REVIEW / CRM_ERROR:
    // сделку не создаём, фиксацию не меняем, пишем историю в карточку клиента.
    const list = await searchContacts(clientPhone);
    const clientContact = pickByPhone(list, clientPhone);
    if (clientContact) {
      const text = `Попытка фиксации клиента агентом ${agent.fio || ''} (${agentPhone}), заявка ${d.request_id}. Решение: ${d.decision}.`;
      await addNote('contacts', clientContact.id, text);
      if (['MANUAL_REVIEW', 'OTHER_AGENT', 'OP_LOCKED'].includes(d.decision)) {
        await createTask('contacts', clientContact.id, CFG.ropUserId || CFG.mppUserId, text);
      }
      result.contact_id = clientContact.id;
    }
  }
} catch (err) {
  result.ok = false;
  result.error = String(err && err.message ? err.message : err);
}

return [{ json: result }];
