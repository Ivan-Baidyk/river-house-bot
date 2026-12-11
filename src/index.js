import http from 'node:http';
import fs from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { cfg, logError, logInfo, logWarn } from './config.js';
import { pool, q, one, waitForDb } from './db.js';
import { handleUpdate } from './fsm.js';
import { seedContent, publishContent } from './seed.js';

const SCHEMA_PATH = new URL('../sql/001_schema.sql', import.meta.url);

function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function parseJson(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  return JSON.parse(raw);
}

function basicAuth(req) {
  if (!cfg.adminPassword) return false;
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  const user = decoded.slice(0, idx);
  const pass = decoded.slice(idx + 1);
  return safeEqual(user, cfg.adminUser) && safeEqual(pass, cfg.adminPassword);
}

// ---------------------------------------------------------------- webhook MAX

async function handleMaxWebhook(req, res) {
  if (cfg.webhookSecret) {
    const got = req.headers['x-max-bot-api-secret'];
    if (!safeEqual(got, cfg.webhookSecret)) {
      res.writeHead(404).end();
      return;
    }
  }

  let update;
  try {
    update = await parseJson(req);
  } catch (err) {
    json(res, 400, { error: 'bad json' });
    return;
  }

  const key = [
    update.update_type,
    update.timestamp,
    update.message?.body?.mid,
    update.callback?.callback_id,
    update.chat_id,
  ].filter((v) => v !== undefined && v !== null && v !== '').join(':') || `anon:${Date.now()}`;

  try {
    await q(
      `insert into bot.inbound_updates (update_key, update_type, chat_id, payload)
       values ($1, $2, $3, $4::jsonb) on conflict (update_key) do nothing`,
      [key, String(update.update_type || 'unknown'), update.chat_id ?? null, JSON.stringify(update)],
    );
  } catch (err) {
    logError('webhook persist failed', { error: String(err) });
    json(res, 500, { error: 'db' });
    return;
  }

  // MAX ждёт 200 за 30 секунд — отвечаем сразу, обработка в воркере.
  json(res, 200, { ok: true });
  setImmediate(() => tick());
}

// -------------------------------------------------------------- internal API

async function handleInternal(req, res, path) {
  if (!cfg.internalToken || !safeEqual(req.headers['x-internal-token'], cfg.internalToken)) {
    json(res, 401, { error: 'unauthorized' });
    return;
  }

  if (path === '/internal/notify' && req.method === 'POST') {
    const body = await parseJson(req);
    if (!body.text || (!body.chat_id && !body.max_user_id)) {
      json(res, 400, { error: 'text and chat_id|max_user_id are required' });
      return;
    }
    const { sendLong } = await import('./max.js');
    await sendLong({ chatId: body.chat_id, userId: body.max_user_id, text: body.text });
    json(res, 200, { queued: true });
    return;
  }

  if (path === '/internal/stats') {
    const stats = await one(`
      select
        (select count(*) from bot.fixation_requests where created_at > now() - interval '24 hours') as requests_24h,
        (select count(*) from bot.fixation_requests where status = 'manual_review') as manual_review,
        (select count(*) from bot.fixations where status = 'active') as active_fixations,
        (select count(*) from bot.outbox where status = 'pending') as outbox_pending,
        (select count(*) from bot.error_journal where resolved_at is null) as open_errors`);
    json(res, 200, stats);
    return;
  }

  json(res, 404, { error: 'not found' });
}

async function handleAdmin(req, res, path) {
  if (!basicAuth(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="admin"' }).end();
    return;
  }
  if (path === '/admin/api/content' && req.method === 'POST') {
    const body = await parseJson(req);
    if (!body.code || !body.title || !body.body) {
      json(res, 400, { error: 'code, title, body are required' });
      return;
    }
    const row = await publishContent({
      code: body.code,
      title: body.title,
      body: body.body,
      payload: body.payload,
    });
    json(res, 200, { published: true, ...row });
    return;
  }
  if (path === '/admin/api/content' && req.method === 'GET') {
    const rows = await q(
      `select code, version, title, is_current, published_at
         from bot.content_blocks order by code, version desc`,
    );
    json(res, 200, rows.rows);
    return;
  }
  json(res, 404, { error: 'not found' });
}

// ------------------------------------------------------------------- worker

let busy = false;

async function tick() {
  if (busy) return;
  busy = true;
  try {
    const { rows } = await q(
      `update bot.inbound_updates u set processed_at = now()
         from (select update_key from bot.inbound_updates
                where processed_at is null order by received_at limit 5 for update skip locked) s
        where u.update_key = s.update_key
        returning u.update_key, u.payload`,
    );
    for (const row of rows) {
      try {
        await handleUpdate(row.payload);
      } catch (err) {
        logError('update processing failed', { key: row.update_key, error: String(err) });
        await q(
          `insert into bot.error_journal (source, payload, error) values ('worker', $1::jsonb, $2)`,
          [JSON.stringify(row.payload), String(err).slice(0, 2000)],
        ).catch(() => {});
      }
    }
    await drainOutbox();
  } catch (err) {
    logError('worker tick failed', { error: String(err) });
  } finally {
    busy = false;
  }
}

async function drainOutbox() {
  const { rows } = await q(
    `select id, kind, payload, attempts from bot.outbox
      where status = 'pending' and available_at <= now() order by id limit 5`,
  );
  for (const row of rows) {
    try {
      if (row.kind !== 'n8n_event') {
        await q(`update bot.outbox set status = 'failed', last_error = 'unknown kind' where id = $1`, [row.id]);
        continue;
      }
      if (!cfg.n8nUrl) {
        await q(`update bot.outbox set status = 'failed', last_error = 'N8N_WEBHOOK_URL is empty' where id = $1`, [row.id]);
        continue;
      }
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.n8nToken) headers['X-Internal-Token'] = cfg.n8nToken;
      const res = await fetch(cfg.n8nUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(row.payload),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`n8n responded ${res.status}`);
      await q(
        `update bot.outbox set status = 'sent', sent_at = now(), attempts = attempts + 1 where id = $1`,
        [row.id],
      );
      logInfo('event delivered to n8n', { id: row.id, type: row.payload?.event_type });
    } catch (err) {
      const attempts = row.attempts + 1;
      const delaySec = Math.min(600, 5 * 2 ** attempts);
      await q(
        `update bot.outbox
            set attempts = $2, last_error = $3,
                available_at = now() + make_interval(secs => $4),
                status = case when $2 >= 10 then 'failed' else 'pending' end
          where id = $1`,
        [row.id, attempts, String(err).slice(0, 500), delaySec],
      );
      logWarn('n8n delivery failed', { id: row.id, attempts, error: String(err) });
    }
  }
}

// --------------------------------------------------------------------- boot

async function applySchema() {
  const sqlText = fs.readFileSync(SCHEMA_PATH, 'utf8').replace(/^\uFEFF/, '');
  await pool.query(sqlText);
}

async function main() {
  if (!(await waitForDb())) {
    logError('database is not reachable, giving up');
    process.exit(1);
  }
  await applySchema();
  await seedContent();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;
    try {
      if (path === '/healthz') {
        let db = 'ok';
        try { await q('select 1'); } catch { db = 'fail'; }
        json(res, db === 'ok' ? 200 : 503, {
          status: db === 'ok' ? 'ok' : 'degraded',
          db,
          max_token: Boolean(cfg.maxToken),
          webhook_secret: Boolean(cfg.webhookSecret),
          n8n: Boolean(cfg.n8nUrl),
          crm_mode: cfg.crmMode,
          uptime_s: Math.round(process.uptime()),
        });
        return;
      }
      if (path === '/') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('MAX River House bot is running. See /healthz\n');
        return;
      }
      if (path === '/webhook/max' && req.method === 'POST') {
        await handleMaxWebhook(req, res);
        return;
      }
      if (path.startsWith('/internal/')) {
        await handleInternal(req, res, path);
        return;
      }
      if (path.startsWith('/admin/')) {
        await handleAdmin(req, res, path);
        return;
      }
      json(res, 404, { error: 'not found' });
    } catch (err) {
      logError('request failed', { path, error: String(err) });
      if (!res.headersSent) json(res, 500, { error: 'internal' });
    }
  });

  server.listen(cfg.port, '0.0.0.0', () => {
    logInfo('bot api listening', {
      port: cfg.port,
      crmMode: cfg.crmMode,
      maxConfigured: Boolean(cfg.maxToken),
      n8nConfigured: Boolean(cfg.n8nUrl),
      publicUrl: cfg.publicUrl,
    });
  });

  setInterval(tick, 400).unref?.();

  const shutdown = async (sig) => {
    logInfo('shutdown', { sig });
    server.close();
    await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  logError('fatal', { error: String(err), stack: err?.stack });
  process.exit(1);
});
