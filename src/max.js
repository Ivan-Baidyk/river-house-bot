import fs from 'node:fs/promises';
import { cfg, logError, logWarn } from './config.js';

const RPS = 25;                 // лимит платформы 30 rps, держим запас
let tokens = RPS;
let lastRefill = Date.now();

async function takeToken() {
  for (;;) {
    const now = Date.now();
    tokens = Math.min(RPS, tokens + ((now - lastRefill) / 1000) * RPS);
    lastRefill = now;
    if (tokens >= 1) { tokens -= 1; return; }
    await new Promise((r) => setTimeout(r, 40));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class MaxApiError extends Error {
  constructor(status, body) {
    super(`MAX API ${status}: ${typeof body === 'string' ? body : JSON.stringify(body)}`);
    this.status = status;
    this.body = body;
  }
}

async function call(path, { method = 'GET', query, body, retries = 3 } = {}) {
  if (!cfg.maxToken) throw new Error('MAX_BOT_TOKEN is not configured');
  const url = new URL(cfg.maxApiBase + path);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }

  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    await takeToken();
    try {
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: cfg.maxToken,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await res.text();
      const parsed = text ? safeJson(text) : null;
      if (res.ok) return parsed;
      if (res.status === 429 || res.status >= 500) {
        lastErr = new MaxApiError(res.status, parsed ?? text);
        logWarn('max api retry', { path, status: res.status, attempt });
        await sleep(300 * attempt);
        continue;
      }
      throw new MaxApiError(res.status, parsed ?? text);
    } catch (err) {
      if (err instanceof MaxApiError) throw err;
      lastErr = err;
      logWarn('max api network error', { path, attempt, error: String(err) });
      await sleep(300 * attempt);
    }
  }
  throw lastErr;
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return text; }
}

async function uploadFile({ buffer, filename, type = 'application/octet-stream' }) {
  const init = await call('/uploads', { method: 'POST', query: { type: 'file' }, retries: 3 });
  if (!init || !init.url) throw new Error('MAX upload url is missing');
  const form = new FormData();
  form.append('data', new Blob([buffer], { type }), filename);
  const res = await fetch(init.url, {
    method: 'POST',
    headers: { Authorization: cfg.maxToken },
    body: form,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  const parsed = text ? safeJson(text) : null;
  if (!res.ok) throw new MaxApiError(res.status, parsed ?? text);
  const token = (parsed && parsed.token) || init.token;
  if (!token) throw new Error('MAX upload token is missing');
  return token;
}

let regulationsToken = null;

export async function getRegulationsToken() {
  if (regulationsToken) return regulationsToken;
  const buffer = await fs.readFile(new URL('../assets/Регламент. Агентское направление.pdf', import.meta.url));
  regulationsToken = await uploadFile({
    buffer,
    filename: 'Регламент. Агентское направление.pdf',
    type: 'application/pdf',
  });
  return regulationsToken;
}

export const max = {
  getMe: () => call('/me'),

  getUserSubscriptions: () => call('/subscriptions'),

  subscribeWebhook: (url, secret, updateTypes) =>
    call('/subscriptions', {
      method: 'POST',
      body: { url, secret, update_types: updateTypes },
    }),

  unsubscribeWebhook: (url) => call('/subscriptions', { method: 'DELETE', query: { url } }),

  sendMessage: ({ chatId, userId, text, format = 'markdown', attachments, notify = true }) =>
    call('/messages', {
      method: 'POST',
      query: { chat_id: chatId, user_id: chatId ? undefined : userId },
      body: { text, format, attachments, notify },
    }),

  editMessage: ({ messageId, text, format = 'markdown', attachments }) =>
    call('/messages', {
      method: 'PUT',
      query: { message_id: messageId },
      body: { text, format, attachments },
    }),

  answerCallback: (callbackId, payload) =>
    call('/answers', {
      method: 'POST',
      query: { callback_id: callbackId },
      body: payload,
    }),

  sendTyping: (chatId) =>
    call(`/chats/${chatId}/actions`, { method: 'POST', body: { action: 'typing_on' } }),
};

/** Текст длиннее 4000 символов режем по абзацам/пробелам, чтобы не рвать слова. */
export function splitText(text, limit = 4000) {
  const chars = Array.from(text ?? '');
  if (chars.length <= limit) return [text];
  const parts = [];
  let rest = chars;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit - 1);
    if (cut < limit / 2) cut = rest.lastIndexOf(' ', limit - 1);
    if (cut < limit / 2) cut = limit;
    parts.push(rest.slice(0, cut).join(''));
    rest = rest.slice(cut);
  }
  parts.push(rest.join(''));
  return parts;
}

export async function sendLong({ chatId, userId, text, format = 'markdown', attachments }) {
  const parts = splitText(text);
  for (let i = 0; i < parts.length; i += 1) {
    const isLast = i === parts.length - 1;
    await max.sendMessage({
      chatId,
      userId,
      text: parts[i],
      format,
      attachments: isLast ? attachments : undefined,
    });
  }
}

export async function sendSafe(args) {
  try {
    return await sendLong(args);
  } catch (err) {
    logError('send failed', { error: String(err), chatId: args.chatId });
    throw err;
  }
}
