export const cfg = {
  port: Number(process.env.PORT || 8080),
  databaseUrl: process.env.DATABASE_URL || 'postgres://bot:bot@db:5432/bot',
  publicUrl: process.env.PUBLIC_URL || '',

  maxToken: process.env.MAX_BOT_TOKEN || '',
  maxApiBase: process.env.MAX_API_BASE || 'https://platform-api2.max.ru',
  webhookSecret: process.env.MAX_WEBHOOK_SECRET || '',

  internalToken: process.env.INTERNAL_TOKEN || '',
  adminUser: process.env.ADMIN_USER || 'admin',
  adminPassword: process.env.ADMIN_PASSWORD || '',

  n8nUrl: process.env.N8N_WEBHOOK_URL || '',
  n8nToken: process.env.N8N_TOKEN || '',
  n8nTimeoutMs: Number(process.env.N8N_TIMEOUT_MS || 30000),

  // Синхронная проверка клиента в amoCRM через n8n (данные из amocrm_data).
  amoCheckUrl: process.env.AMO_CHECK_URL || '',
  amoCheckToken: process.env.AMO_CHECK_TOKEN || '',
  amoCheckTimeoutMs: Number(process.env.AMO_CHECK_TIMEOUT_MS || 20000),

  managerMaxUrl: process.env.MANAGER_MAX_URL || 'https://max.ru',
  managerPhone: process.env.MANAGER_PHONE || '',

  // local — фиксации в PostgreSQL (демо/стейдж без CRM), amo — через amoCRM API.
  crmMode: process.env.CRM_MODE || (process.env.AMO_BASE_URL ? 'amo' : 'local'),
  amoBaseUrl: process.env.AMO_BASE_URL || '',
  amoToken: process.env.AMO_TOKEN || '',
  amoFixationPipelineId: Number(process.env.AMO_FIXATION_PIPELINE_ID || 0) || null,

  fixationDays: Number(process.env.FIXATION_DAYS || 45),
  opTouchDays: Number(process.env.OP_TOUCH_DAYS || 14),
  logLevel: process.env.LOG_LEVEL || 'info',
};

export function log(level, msg, extra = {}) {
  const line = { ts: new Date().toISOString(), level, msg, ...extra };
  console.log(JSON.stringify(line));
}

export const logInfo = (m, e) => log('info', m, e);
export const logWarn = (m, e) => log('warn', m, e);
export const logError = (m, e) => log('error', m, e);
