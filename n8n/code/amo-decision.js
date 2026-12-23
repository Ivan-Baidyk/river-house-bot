// River House: решение сотрудника в amoCRM (смена этапа сделки) -> MAX-бот.
// amoCRM вызывает этот вебхук при изменении сделки.
// Бот получает POST /internal/amo/decision и отправляет агенту итоговый ответ.

const ENV = (typeof $env !== 'undefined' && $env) ? $env : {};
const CFG = {
  amoBaseUrl: (ENV.AMO_BASE_URL || 'https://riverhouse.amocrm.ru').replace(/\/$/, ''),
  amoToken: ENV.AMO_TOKEN || 'REPLACE_AMO_TOKEN',
  stageApprovedId: Number(ENV.AMO_STAGE_APPROVED_ID || 0),
  stageRejectedId: Number(ENV.AMO_STAGE_REJECTED_ID || 0),
  botBaseUrl: (ENV.BOT_BASE_URL || 'https://max-bot.river-house.ru').replace(/\/$/, ''),
  botToken: ENV.BOT_INTERNAL_TOKEN || 'REPLACE_BOT_INTERNAL_TOKEN',
  requestIdField: Number(ENV.AMO_DEAL_FIELD_REQUEST_ID || 0),
};

const http = this.helpers.httpRequest.bind(this.helpers);

async function amo(method, path) {
  return await http({
    method,
    url: CFG.amoBaseUrl + '/api/v4' + path,
    headers: { Authorization: 'Bearer ' + CFG.amoToken, 'Content-Type': 'application/json' },
    json: true,
    timeout: 30000,
  });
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

  let requestId = null;
  if (CFG.requestIdField) {
    const f = (lead.custom_fields_values || []).find((x) => Number(x.field_id) === CFG.requestIdField);
    requestId = f && f.values && f.values[0] ? f.values[0].value : null;
  }
  if (!requestId) {
    const m = String(lead.name || '').match(/req:([0-9a-fA-F-]{36})/);
    if (m) requestId = m[1];
  }
  if (!requestId) {
    results.push({ lead_id: leadId, skipped: 'request_id not found in deal' });
    continue;
  }

  try {
    const r = await http({
      method: 'POST',
      url: CFG.botBaseUrl + '/internal/amo/decision',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Token': CFG.botToken },
      json: true,
      timeout: 30000,
      body: {
        request_id: requestId,
        decision,
        comment: `Решение по сделке amoCRM #${leadId}`,
      },
    });
    results.push({ lead_id: leadId, request_id: requestId, decision, bot: r });
  } catch (e) {
    results.push({ lead_id: leadId, request_id: requestId, error: 'bot call: ' + String(e.message || e) });
  }
}

return [{ json: { processed: results.length, results } }];
