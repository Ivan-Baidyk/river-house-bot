import { randomUUID } from 'node:crypto';
import { cfg, logError, logInfo, logWarn } from './config.js';
import { one, q } from './db.js';
import * as M from './messages.js';
import * as K from './keyboards.js';
import { max, sendLong, getRegulationsToken } from './max.js';
import {
  normalizePhone,
  validateAgency,
  validateFio,
  validatePersonName,
} from './validate.js';
import { getContent } from './seed.js';
import { submitFixation } from './fixation.js';

const cancelKb = () => K.inlineKeyboard([[{ type: 'callback', text: 'Отмена', payload: 'fix:cancel' }]]);

function chatOf(u) {
  if (u.update_type === 'message_created' || u.update_type === 'message_callback' || u.update_type === 'message_edited') {
    return u.message?.recipient?.chat_id ?? null;
  }
  return u.chat_id ?? null;
}

function userOf(u) {
  return u.callback?.user || u.message?.sender || u.user || null;
}

function textOf(u) {
  return (u.message?.body?.text || '').trim();
}

function phoneFromAttachments(message) {
  for (const a of message?.body?.attachments || []) {
    if (a.type !== 'contact') continue;
    if (a.payload?.vcf_phone) return a.payload.vcf_phone;
    const match = String(a.payload?.vcf_info || '').match(/TEL[^:]*:([+\d][\d\s\-()]{5,})/i);
    if (match) return match[1];
  }
  return null;
}

async function getSession(chatId) {
  const s = await one('select * from bot.dialog_sessions where chat_id = $1', [chatId]);
  if (!s) return null;
  if (new Date(s.expires_at).getTime() < Date.now()) return null;
  return s;
}

async function resetSession(chatId, userId, state = 'IDLE') {
  await q(
    `insert into bot.dialog_sessions (chat_id, max_user_id, state, draft, expires_at)
     values ($1, $2, $3, '{}'::jsonb, now() + interval '30 minutes')
     on conflict (chat_id) do update
       set state = excluded.state, draft = '{}'::jsonb, max_user_id = excluded.max_user_id,
           expires_at = excluded.expires_at, updated_at = now()`,
    [chatId, userId, state],
  );
}

async function setState(chatId, userId, state, patch = {}) {
  await q(
    `insert into bot.dialog_sessions (chat_id, max_user_id, state, draft, expires_at)
     values ($1, $2, $3, $4::jsonb, now() + interval '30 minutes')
     on conflict (chat_id) do update
       set state = excluded.state,
           draft = bot.dialog_sessions.draft || excluded.draft,
           max_user_id = excluded.max_user_id,
           expires_at = excluded.expires_at,
           updated_at = now()`,
    [chatId, userId, state, JSON.stringify(patch)],
  );
}

async function getAgent(userId) {
  return one('select * from bot.agents where max_user_id = $1', [userId]);
}

async function upsertAgent(userId, d) {
  return one(
    `insert into bot.agents (max_user_id, fio, phone_e164, agency_name, is_private)
     values ($1, $2, $3, $4, $5)
     on conflict (max_user_id) do update
       set fio = excluded.fio, phone_e164 = excluded.phone_e164,
           agency_name = excluded.agency_name, is_private = excluded.is_private, updated_at = now()
     returning *`,
    [userId, d.fio, d.phone, d.isPrivate ? null : (d.agency || null), Boolean(d.isPrivate)],
  );
}

async function hasConsent(userId) {
  const row = await one(
    `select id from bot.consents where max_user_id = $1 and doc_code = 'personal_data' limit 1`,
    [userId],
  );
  return Boolean(row);
}

async function sendWelcome(chatId) {
  await sendLong({ chatId, text: M.WELCOME, attachments: K.mainMenu(cfg.managerMaxUrl) });
}

async function sendRegulations(chatId) {
  const block = await getContent('terms');
  const text = block ? `${block.title}\n\n${block.body_md}` : 'Условия сотрудничества';
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const token = await getRegulationsToken();
      await sendLong({
        chatId,
        text,
        attachments: [
          { type: 'file', payload: { token } },
          ...K.backToMenu(),
        ],
      });
      return;
    } catch (err) {
      const body = err && err.body;
      const notReady = (body && (body.code === 'attachment.not.ready' || String(body.message || '').includes('not.processed')))
        || String(err).includes('attachment.not.ready');
      if (notReady && attempt < 5) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
        continue;
      }
      logError('send regulations failed', { chatId, error: String(err) });
      await sendLong({
        chatId,
        text: `${text}\n\nНе удалось приложить PDF-файл, попробуйте ещё раз чуть позже.`,
        attachments: K.backToMenu(),
      });
      return;
    }
  }
}

async function sendContent(chatId, code) {
  if (code === 'terms') {
    await sendRegulations(chatId);
    return;
  }
  const block = await getContent(code);
  if (!block) {
    await sendLong({ chatId, text: 'Раздел временно недоступен.', attachments: K.backToMenu() });
    return;
  }
  let text = `${block.title}\n\n${block.body_md}`;
  const rows = [];
  if (code === 'presentation' && block.payload?.url) {
    rows.push([{ type: 'link', text: 'Открыть презентацию', url: block.payload.url }]);
  }
  if (code === 'manager_contacts') {
    if (block.payload?.phone) text += `\n\nТелефон: ${block.payload.phone}`;
    if (block.payload?.url) {
      rows.push([{ type: 'link', text: 'Написать менеджеру в MAX', url: block.payload.url }]);
    }
  }
  rows.push([{ type: 'callback', text: '← В меню', payload: 'menu:home' }]);
  await sendLong({ chatId, text, attachments: K.inlineKeyboard(rows) });
}

async function askFio(chatId, userId) {
  await setState(chatId, userId, 'FIX_FIO');
  await sendLong({ chatId, text: M.ASK_FIO, attachments: cancelKb() });
}

async function askPhone(chatId, userId) {
  await setState(chatId, userId, 'FIX_PHONE');
  await sendLong({ chatId, text: M.ASK_PHONE, attachments: cancelKb() });
}

async function askAgency(chatId, userId) {
  await setState(chatId, userId, 'FIX_AGENCY');
  await sendLong({ chatId, text: M.ASK_AGENCY, attachments: K.privateAgencyKb() });
}

async function askClientName(chatId, userId) {
  await setState(chatId, userId, 'FIX_CLIENT_NAME');
  await sendLong({ chatId, text: M.ASK_CLIENT_NAME, attachments: cancelKb() });
}

async function askClientPhone(chatId, userId) {
  await setState(chatId, userId, 'FIX_CLIENT_PHONE');
  await sendLong({ chatId, text: M.ASK_CLIENT_PHONE, attachments: cancelKb() });
}

async function showReview(chatId, userId, draft) {
  const agent = await upsertAgent(userId, draft);
  const rid = draft.rid || randomUUID();
  const next = { ...draft, rid };
  await setState(chatId, userId, 'FIX_REVIEW', next);
  await sendLong({
    chatId,
    text: M.reviewCard(
      { fio: agent.fio, phone: agent.phone_e164, agency: agent.agency_name },
      next,
    ),
    attachments: K.reviewKb(rid),
  });
}

async function continueFlow(chatId, userId, draft) {
  // Черновик живёт в bot.dialog_sessions.draft (jsonb) — сохраняем каждый введённый шаг,
  // иначе при следующем сообщении он читается из БД без последнего значения.
  await setState(chatId, userId, 'FLOW', draft);

  // Профиль агента создаём сразу, как только есть ФИО и телефон:
  // так при повторном обращении бот предложит подтвердить данные, а не спросит заново.
  if (draft.fio && draft.phone) {
    await upsertAgent(userId, draft);
  }

  if (!draft.fio) return askFio(chatId, userId);
  if (!draft.phone) return askPhone(chatId, userId);
  if (!draft.agency && !draft.isPrivate) return askAgency(chatId, userId);
  if (!draft.clientName) return askClientName(chatId, userId);
  if (!draft.clientPhone) return askClientPhone(chatId, userId);
  if (!(await hasConsent(userId))) {
    await setState(chatId, userId, 'CONSENT', draft);
    await sendLong({ chatId, text: M.CONSENT_TEXT, attachments: K.consentKb() });
    return;
  }
  return showReview(chatId, userId, draft);
}

async function startFixation(chatId, userId) {
  const agent = await getAgent(userId);
  if (!agent) {
    await resetSession(chatId, userId, 'FIX_FIO');
    return askFio(chatId, userId);
  }
  const draft = {
    fio: agent.fio,
    phone: agent.phone_e164,
    agency: agent.agency_name || null,
    isPrivate: agent.is_private,
  };
  await resetSession(chatId, userId, 'AGENT_CONFIRM');
  await setState(chatId, userId, 'AGENT_CONFIRM', draft);
  await sendLong({
    chatId,
    text: M.agentCard({ ...draft, phone: agent.phone_e164 }),
    attachments: K.agentConfirmKb(),
  });
}

async function onStart(chatId, userId) {
  await resetSession(chatId, userId, 'IDLE');
  await sendWelcome(chatId);
}

async function onCallback(u) {
  const cb = u.callback;
  const chatId = chatOf(u);
  const user = userOf(u);
  if (!chatId || !user) {
    logWarn('callback without chat/user', { update: u.update_type });
    return;
  }
  const userId = user.user_id;

  // Закрываем «крутилку» у кнопки: тело пустое, без тоста.
  try {
    await max.answerCallback(cb.callback_id, {});
  } catch (err) {
    logWarn('answer callback failed', { error: String(err) });
  }

  const payload = String(cb.payload || '');
  const [ns, action, arg] = payload.split(':');
  const session = await getSession(chatId);
  const draft = session?.draft || {};

  if (ns === 'menu') {
    if (action === 'home') {
      await resetSession(chatId, userId, 'IDLE');
      await sendWelcome(chatId);
    } else {
      await sendContent(chatId, action);
    }
    return;
  }

  if (ns !== 'fix') return;

  if (action === 'cancel') {
    await resetSession(chatId, userId, 'IDLE');
    await sendLong({ chatId, text: M.CANCELED, attachments: K.backToMenu() });
    return;
  }

  if (action === 'start') {
    await startFixation(chatId, userId);
    return;
  }

  if (action === 'confirm') {
    await continueFlow(chatId, userId, draft);
    return;
  }

  if (action === 'edit' && !arg) {
    if (session?.state === 'AGENT_CONFIRM') {
      await askFio(chatId, userId);
    } else {
      await setState(chatId, userId, 'EDIT_PICK', draft);
      await sendLong({
        chatId,
        text: 'Что изменить?',
        attachments: K.editPickKb(['fio', 'phone', 'agency', 'clientName', 'clientPhone']),
      });
    }
    return;
  }

  if (action === 'edit' && arg) {
    const map = {
      fio: ['FIX_FIO', M.ASK_FIO],
      phone: ['FIX_PHONE', M.ASK_PHONE],
      agency: ['FIX_AGENCY', M.ASK_AGENCY],
      clientName: ['FIX_CLIENT_NAME', M.ASK_CLIENT_NAME],
      clientPhone: ['FIX_CLIENT_PHONE', M.ASK_CLIENT_PHONE],
    };
    const target = map[arg];
    if (!target) return;
    await setState(chatId, userId, target[0], draft);
    await sendLong({
      chatId,
      text: target[1],
      attachments: arg === 'agency' ? K.privateAgencyKb() : cancelKb(),
    });
    return;
  }

  if (action === 'review') {
    await showReview(chatId, userId, draft);
    return;
  }

  if (action === 'agency' && arg === 'private') {
    await setState(chatId, userId, 'FIX_AGENCY', { agency: null, isPrivate: true });
    await continueFlow(chatId, userId, { ...draft, agency: null, isPrivate: true });
    return;
  }

  if (action === 'consent') {
    await q(
      `insert into bot.consents (max_user_id, doc_code, doc_version) values ($1, 'personal_data', 'v1')`,
      [userId],
    );
    await showReview(chatId, userId, draft);
    return;
  }

  if (action === 'submit') {
    const rid = arg;
    const state = session?.state;
    // SUBMITTING допускаем: пользователь мог нажать повторно после сбоя — заявка идемпотентна по rid.
    if (!rid || !['FIX_REVIEW', 'SUBMITTING'].includes(state)) {
      await sendLong({ chatId, text: M.SESSION_LOST, attachments: K.backToMenu() });
      return;
    }
    if (!draft.clientName || !draft.clientPhone || !draft.phone || !draft.fio) {
      await continueFlow(chatId, userId, draft);
      return;
    }
    await setState(chatId, userId, 'SUBMITTING', draft);
    try {
      const agent = await upsertAgent(userId, draft);
      const result = await submitFixation({ userId, agent, draft: { ...draft, rid } });
      await resetSession(chatId, userId, 'IDLE');
      await sendLong({ chatId, text: result.text, attachments: K.backToMenu() });
    } catch (err) {
      logError('submit failed', { error: String(err), rid });
      await setState(chatId, userId, 'FIX_REVIEW', draft);
      await sendLong({
        chatId,
        text:
          'Не удалось отправить заявку: техническая ошибка. Данные сохранены — ' +
          'нажмите «Отправить» ещё раз.',
        attachments: K.reviewKb(rid),
      });
    }
    return;
  }

  logInfo('unknown callback payload', { payload });
}

async function onMessage(u) {
  const chatId = chatOf(u);
  const user = userOf(u);
  if (!chatId || !user) return;
  const userId = user.user_id;
  const text = textOf(u);
  const session = await getSession(chatId);

  if (text === '/start' || !session) {
    await onStart(chatId, userId);
    return;
  }

  const draft = session.draft || {};

  switch (session.state) {
    case 'FIX_FIO': {
      const fio = validateFio(text);
      if (!fio) {
        await sendLong({ chatId, text: M.BAD_FIO, attachments: cancelKb() });
        return;
      }
      return continueFlow(chatId, userId, { ...draft, fio });
    }
    case 'FIX_PHONE': {
      const raw = phoneFromAttachments(u.message) || text;
      const phone = normalizePhone(raw);
      if (!phone) {
        await sendLong({ chatId, text: M.BAD_PHONE, attachments: cancelKb() });
        return;
      }
      return continueFlow(chatId, userId, { ...draft, phone });
    }
    case 'FIX_AGENCY': {
      if (draft.isPrivate) return continueFlow(chatId, userId, { ...draft, agency: null, isPrivate: true });
      const agency = validateAgency(text);
      if (!agency) {
        await sendLong({
          chatId,
          text: 'Введите название агентства (до 200 символов) или выберите «Частный агент».',
          attachments: K.privateAgencyKb(),
        });
        return;
      }
      return continueFlow(chatId, userId, { ...draft, agency, isPrivate: false });
    }
    case 'FIX_CLIENT_NAME': {
      const name = validatePersonName(text);
      if (!name) {
        await sendLong({ chatId, text: M.BAD_NAME, attachments: cancelKb() });
        return;
      }
      return continueFlow(chatId, userId, { ...draft, clientName: name });
    }
    case 'FIX_CLIENT_PHONE': {
      const raw = phoneFromAttachments(u.message) || text;
      const phone = normalizePhone(raw);
      if (!phone) {
        await sendLong({ chatId, text: M.BAD_PHONE, attachments: cancelKb() });
        return;
      }
      if (draft.phone && phone === draft.phone) {
        await sendLong({ chatId, text: M.SAME_PHONE, attachments: cancelKb() });
        return;
      }
      return continueFlow(chatId, userId, { ...draft, clientPhone: phone });
    }
    case 'CONSENT':
      return sendLong({ chatId, text: M.CONSENT_TEXT, attachments: K.consentKb() });
    case 'FIX_REVIEW':
      return sendLong({
        chatId,
        text: 'Проверьте данные и нажмите «Отправить», «Изменить» или «Отмена».',
        attachments: K.reviewKb(draft.rid || randomUUID()),
      });
    case 'SUBMITTING':
      return sendLong({ chatId, text: 'Заявка уже обрабатывается…', attachments: K.backToMenu() });
    default:
      await sendWelcome(chatId);
  }
}

export async function handleUpdate(u) {
  switch (u.update_type) {
    case 'bot_started':
      return onStart(chatOf(u), userOf(u)?.user_id);
    case 'message_created':
      return onMessage(u);
    case 'message_callback':
      return onCallback(u);
    case 'bot_added':
      logInfo('bot added to chat', { chatId: chatOf(u) });
      return;
    case 'bot_removed':
      logInfo('bot removed from chat', { chatId: chatOf(u) });
      return;
    default:
      return;
  }
}
