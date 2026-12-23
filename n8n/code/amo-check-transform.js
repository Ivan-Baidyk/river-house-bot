// River House: преобразование результата SQL в снимок для бота.
// Вход: item(ы) от Postgres-ноды, у первого в json.result лежит jsonb-объект.

function normPhone(raw) {
  let d = String(raw || '').replace(/[^0-9+]/g, '').replace(/(?!^)\+/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.length === 11 && (d.startsWith('8') || d.startsWith('7'))) return '+7' + d.slice(1);
  if (d.length === 10 && d.startsWith('9')) return '+7' + d;
  return d ? '+' + d : '';
}

function toYmd(v) {
  if (v === null || v === undefined || v === '') return null;
  let ms;
  if (typeof v === 'number') ms = v * 1000;
  else {
    const s = String(v).trim();
    if (/^[0-9]+$/.test(s)) ms = Number(s) * (s.length > 10 ? 1 : 1000);
    else {
      const t = Date.parse(s);
      if (!Number.isFinite(t)) return null;
      ms = t;
    }
  }
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date(ms));
}

const rows = $input.all();
const first = rows[0] ? rows[0].json : {};
let data = first.result !== undefined ? first.result : first;
if (typeof data === 'string') {
  try { data = JSON.parse(data); } catch (e) { data = {}; }
}
data = data || {};

const today = data.today || new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date());
const contacts = Array.isArray(data.contacts) ? data.contacts : [];
const matchedCount = Number(data.matchedCount || contacts.length);
const main = contacts[0] || null;

const activeFixations = [];
if (main) {
  const end = toYmd(main.fixEndRaw);
  if (end && end >= today) {
    activeFixations.push({
      agentPhone: normPhone(main.agentPhoneRaw),
      expiresOn: end,
      agentLink: main.agentLink || null,
    });
  }
}

return [{
  json: {
    ok: true,
    today,
    contactExists: contacts.length > 0,
    ownerInSalesGroup: main ? Boolean(main.ownerInSalesGroup) : false,
    lastTouchOn: main && main.lastTouchOn ? toYmd(main.lastTouchOn) : null,
    hasNextTask: main ? Boolean(main.hasNextTask) : false,
    requiresReview: matchedCount > 1 || contacts.length > 1,
    activeFixations,
    contactId: main ? main.contactId : null,
    contactName: main ? main.name : null,
    matchedCount,
  },
}];
