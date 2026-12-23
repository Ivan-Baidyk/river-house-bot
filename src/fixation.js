import { randomUUID } from 'node:crypto';
import { cfg, logInfo, logError } from './config.js';
import { one, q, tx } from './db.js';
import { decide } from './decide.js';
import { addDays, formatDateRu, todayMoscow } from './validate.js';
import * as M from './messages.js';

export async function enqueueEvent(event) {
  await q(
    `insert into bot.outbox (kind, dedupe_key, payload)
     values ('n8n_event', $1, $2::jsonb)
     on conflict (dedupe_key) do nothing`,
    [event.event_id, JSON.stringify(event)],
  );
}

async function journal(source, requestId, payload, error) {
  await q(
    `insert into bot.error_journal (source, request_id, payload, error)
     values ($1, $2, $3::jsonb, $4)`,
    [source, requestId, JSON.stringify(payload ?? {}), String(error).slice(0, 2000)],
  ).catch(() => {});
}

export function buildReply(code, data = {}) {
  const until = formatDateRu(data.expiresOn);
  const from = formatDateRu(data.startsOn);
  switch (code) {
    case 'NEW_CLIENT':
      return `Клиент зафиксирован за вами до ${until}.`;
    case 'NEW_FIXATION':
      return `Клиент зафиксирован за вами с ${from} по ${until}.`;
    case 'SAME_AGENT':
      return M.RESULT.SAME_AGENT(until);
    case 'OTHER_AGENT':
      return M.RESULT.OTHER_AGENT();
    case 'OP_LOCKED':
      return M.RESULT.OP_LOCKED();
    case 'MANUAL_REVIEW':
      return M.RESULT.MANUAL_REVIEW();
    case 'CRM_ERROR':
      return M.RESULT.CRM_ERROR();
    default:
      return M.RESULT.MANUAL_REVIEW();
  }
}

/**
 * Основной сценарий: идемпотентная заявка → проверка → запись фиксации → событие в n8n.
 * Возвращает { code, expiresOn, startsOn, text, duplicate }.
 */
export async function submitFixation({ userId, agent, draft }) {
  const rid = draft.rid || randomUUID();

  const inserted = await one(
    `insert into bot.fixation_requests (id, idempotency_key, agent_id, payload, status)
     values ($1::uuid, $1::text, $2, $3::jsonb, 'processing')
     on conflict (idempotency_key) do nothing
     returning id`,
    [rid, agent.id, JSON.stringify(draft)],
  );

  if (!inserted) {
    const existing = await one(
      'select decision_code, decision_payload from bot.fixation_requests where idempotency_key = $1',
      [rid],
    );
    const text = existing?.decision_payload?.text || M.RESULT.ALREADY_SENT();
    return { code: existing?.decision_code || 'DUPLICATE', text, duplicate: true, requestId: rid };
  }

  const today = todayMoscow();
  const expiresOn = addDays(today, cfg.fixationDays);
  const submittedAt = new Date().toISOString();

  await enqueueEvent({
    event_id: `fixation.requested:${rid}`,
    event_type: 'fixation.requested',
    occurred_at: new Date().toISOString(),
    agent: {
      max_user_id: userId,
      fio: agent.fio,
      phone: agent.phone_e164,
      agency: agent.is_private ? null : (agent.agency_name || null),
      is_private: Boolean(agent.is_private),
    },
    data: {
      request_id: rid,
      client_name: draft.clientName,
      client_phone: draft.clientPhone,
      submitted_at: submittedAt,
    },
  });

  let result;
  try {
    result = await decideAndPersist({ agent, draft, rid, today, expiresOn });
  } catch (err) {
    logError('fixation decision failed', { requestId: rid, error: String(err) });
    await journal('worker', rid, { draft }, err);
    await q(
      `update bot.fixation_requests set status = 'crm_error', decision_code = 'CRM_ERROR',
              last_error = $2, attempts = attempts + 1, updated_at = now()
        where id = $1`,
      [rid, String(err).slice(0, 2000)],
    );
    result = { code: 'CRM_ERROR' };
  }

  const text = buildReply(result.code, result);

  await q(
    `update bot.fixation_requests
        set status = $2, decision_code = $3, decision_payload = $4::jsonb,
            updated_at = now(), processed_at = now()
      where id = $1`,
    [
      rid,
      statusFor(result.code),
      result.code,
      JSON.stringify({ text, code: result.code, expiresOn: result.expiresOn, startsOn: result.startsOn }),
    ],
  );

  await enqueueEvent({
    event_id: `fixation.decided:${rid}`,
    event_type: 'fixation.decided',
    occurred_at: new Date().toISOString(),
    agent: {
      max_user_id: userId,
      fio: agent.fio,
      phone: agent.phone_e164,
      agency: agent.is_private ? null : (agent.agency_name || null),
      is_private: Boolean(agent.is_private),
    },
    data: {
      request_id: rid,
      decision: result.code,
      client_name: draft.clientName,
      client_phone: draft.clientPhone,
      submitted_at: submittedAt,
      fixation_starts_on: result.startsOn || null,
      fixation_expires_on: result.expiresOn || null,
    },
  });

  logInfo('fixation decided', { requestId: rid, code: result.code });
  return { ...result, text, duplicate: false, requestId: rid };
}

function statusFor(code) {
  if (code === 'NEW_CLIENT' || code === 'NEW_FIXATION') return 'approved';
  if (code === 'SAME_AGENT' || code === 'OTHER_AGENT' || code === 'OP_LOCKED') return 'rejected';
  if (code === 'CRM_ERROR') return 'crm_error';
  return 'manual_review';
}

async function fetchAmoSnapshot({ clientPhone, agentPhone }) {
  if (!cfg.amoCheckUrl) return null;
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.amoCheckToken) headers['X-Internal-Token'] = cfg.amoCheckToken;
  const res = await fetch(cfg.amoCheckUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ phone: clientPhone, agent_phone: agentPhone }),
    signal: AbortSignal.timeout(cfg.amoCheckTimeoutMs),
  });
  if (!res.ok) throw new Error(`amo check failed: HTTP ${res.status}`);
  const data = await res.json();
  if (!data || data.ok === false) throw new Error('amo check returned error');
  return data;
}

function phoneKey(p) {
  return String(p || '').replace(/\D/g, '').slice(-10);
}

async function decideAndPersist({ agent, draft, rid, today, expiresOn }) {
  const snapshot = await fetchAmoSnapshot({
    clientPhone: draft.clientPhone,
    agentPhone: agent.phone_e164,
  });

  return tx(async (client) => {
    // сериализуем заявки по одному и тому же клиенту
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [draft.clientPhone]);

    const clientRow = await client.query(
      `insert into bot.clients (phone_e164) values ($1)
       on conflict (phone_e164) do update set updated_at = now()
       returning *`,
      [draft.clientPhone],
    );
    const dbClient = clientRow.rows[0];

    await client.query('update bot.clients set name = coalesce($2, name) where id = $1', [
      dbClient.id,
      draft.clientName,
    ]);

    const active = await client.query(
      `select f.agent_id as "agentId", a.phone_e164 as "agentPhone", f.expires_on::text as "expiresOn"
         from bot.fixations f
         join bot.agents a on a.id = f.agent_id
        where f.client_id = $1 and f.status = 'active' and f.expires_on >= $2`,
      [dbClient.id, today],
    );

    // Фиксации из amoCRM (через n8n/amocrm_data) + локальные, ещё не успевшие синхронизироваться.
    const activeFixations = [...active.rows];
    if (snapshot && Array.isArray(snapshot.activeFixations)) {
      for (const f of snapshot.activeFixations) {
        if (!f || !f.expiresOn) continue;
        const dup = activeFixations.some(
          (x) => phoneKey(x.agentPhone) === phoneKey(f.agentPhone) && x.expiresOn === f.expiresOn,
        );
        if (!dup) activeFixations.push(f);
      }
    }

    const decision = decide({
      today,
      agentId: agent.id,
      agentPhone: agent.phone_e164,
      contactExists: snapshot ? Boolean(snapshot.contactExists) : true,
      ownerInSalesGroup: snapshot ? Boolean(snapshot.ownerInSalesGroup) : false,
      lastTouchOn: snapshot ? snapshot.lastTouchOn || null : null,
      hasNextTask: snapshot ? Boolean(snapshot.hasNextTask) : false,
      requiresReview: snapshot ? Boolean(snapshot.requiresReview) : false,
      activeFixations,
      crmFailed: false,
      newExpiresOn: expiresOn,
      opTouchDays: cfg.opTouchDays,
    });

    let startsOn = today;

    if (decision.code === 'NEW_CLIENT' || decision.code === 'NEW_FIXATION') {
      const inserted = await client.query(
        `insert into bot.fixations (client_id, agent_id, request_id, starts_on, expires_on, status)
         values ($1, $2, $3, $4, $5, 'active')
         on conflict (client_id) where status = 'active' do nothing
         returning id, starts_on::text as "startsOn", expires_on::text as "expiresOn"`,
        [dbClient.id, agent.id, rid, today, expiresOn],
      );
      if (inserted.rowCount === 0) {
        // гонка: между чтением и вставкой появилась активная фиксация
        const again = await client.query(
          `select agent_id as "agentId", expires_on::text as "expiresOn"
             from bot.fixations where client_id = $1 and status = 'active' and expires_on >= $2`,
          [dbClient.id, today],
        );
        const foreign = again.rows.find((r) => Number(r.agentId) !== Number(agent.id));
        return foreign
          ? { code: 'OTHER_AGENT' }
          : { code: 'SAME_AGENT', expiresOn: again.rows[0]?.expiresOn };
      }
      startsOn = inserted.rows[0].startsOn;
      decision.startsOn = startsOn;
      decision.expiresOn = inserted.rows[0].expiresOn;
      decision.fixationId = inserted.rows[0].id;
    }

    await client.query(
      `insert into bot.fixation_events (entity, entity_id, event_type, actor, payload)
       values ('request', $1, 'decided', $2, $3::jsonb)`,
      [rid, `max:${agent.max_user_id}`, JSON.stringify({ code: decision.code })],
    );

    return { ...decision, startsOn, expiresOn: decision.expiresOn || expiresOn };
  });
}
