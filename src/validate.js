export function normalizePhone(raw) {
  if (!raw) return null;
  let digits = String(raw).replace(/[^\d+]/g, '');
  digits = digits.replace(/(?!^)\+/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (digits.length === 11 && (digits.startsWith('8') || digits.startsWith('7'))) {
    return `+7${digits.slice(1)}`;
  }
  if (digits.length === 10 && digits.startsWith('9')) {
    return `+7${digits}`;
  }
  return null;
}

export function isPhoneLike(text) {
  return /^[+\d\s()\-]{5,25}$/.test(String(text || '').trim());
}

export function validateFio(raw) {
  const value = String(raw || '').trim().replace(/\s+/g, ' ');
  if (value.length < 5 || value.length > 100) return null;
  if (!/^[А-Яа-яЁёA-Za-z][А-Яа-яЁёA-Za-z.\-\s]+$/.test(value)) return null;
  if (value.split(' ').filter((w) => w.length >= 2).length < 2) return null;
  return value;
}

export function validatePersonName(raw, { min = 2, max = 100 } = {}) {
  const value = String(raw || '').trim().replace(/\s+/g, ' ');
  if (value.length < min || value.length > max) return null;
  if (!/^[А-Яа-яЁёA-Za-z][А-Яа-яЁёA-Za-z.\-\s]+$/.test(value)) return null;
  return value;
}

export function validateAgency(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  if (value.length > 200) return null;
  return value;
}

export function maskPhone(phone) {
  if (!phone || phone.length < 6) return '***';
  return `${phone.slice(0, 2)}***${phone.slice(-4)}`;
}

export function todayMoscow() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date());
}

export function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function formatDateRu(isoDate) {
  if (!isoDate) return '';
  const [y, m, d] = String(isoDate).slice(0, 10).split('-');
  return `${d}.${m}.${y}`;
}
