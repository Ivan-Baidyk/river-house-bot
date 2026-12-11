import assert from 'node:assert/strict';
import { decide } from '../src/decide.js';
import { normalizePhone, validateFio, addDays, formatDateRu } from '../src/validate.js';

const base = {
  today: '2026-12-08',
  agentId: 10,
  contactExists: true,
  ownerInSalesGroup: false,
  lastTouchOn: null,
  hasNextTask: false,
  requiresReview: false,
  activeFixations: [],
  crmFailed: false,
  newExpiresOn: addDays('2026-12-08', 45),
  opTouchDays: 14,
};

const cases = [];
const test = (name, ctx, expected) => cases.push({ name, ctx: { ...base, ...ctx }, expected });

test('сбой CRM', { crmFailed: true }, { code: 'CRM_ERROR' });
test('новый клиент', { contactExists: false }, { code: 'NEW_CLIENT' });
test('клиент в базе без фиксации', {}, { code: 'NEW_FIXATION' });
test('ОП: касание 5 дней + задача', {
  ownerInSalesGroup: true, lastTouchOn: '2026-12-03', hasNextTask: true,
}, { code: 'OP_LOCKED' });
test('ОП: касание 14 дней (граница) + задача', {
  ownerInSalesGroup: true, lastTouchOn: '2026-11-24', hasNextTask: true,
}, { code: 'OP_LOCKED' });
test('не ОП: касание 15 дней', {
  ownerInSalesGroup: true, lastTouchOn: '2026-11-23', hasNextTask: true,
}, { code: 'NEW_FIXATION' });
test('не ОП: нет следующего события', {
  ownerInSalesGroup: true, lastTouchOn: '2026-12-05', hasNextTask: false,
}, { code: 'NEW_FIXATION' });
test('чужая активная фиксация', {
  activeFixations: [{ agentId: 99, expiresOn: '2027-01-10' }],
}, { code: 'OTHER_AGENT' });
test('своя активная фиксация', {
  activeFixations: [{ agentId: 10, expiresOn: '2027-01-10' }],
}, { code: 'SAME_AGENT', expiresOn: '2027-01-10' });
test('истёкшая фиксация → новая', {
  activeFixations: [{ agentId: 10, expiresOn: '2026-12-07' }],
}, { code: 'NEW_FIXATION' });
test('ОП важнее чужой фиксации', {
  ownerInSalesGroup: true, lastTouchOn: '2026-12-06', hasNextTask: true,
  activeFixations: [{ agentId: 99, expiresOn: '2027-01-10' }],
}, { code: 'OP_LOCKED' });
test('чужая фиксация важнее ручной проверки', {
  requiresReview: true, activeFixations: [{ agentId: 99, expiresOn: '2027-01-10' }],
}, { code: 'OTHER_AGENT' });
test('спорная ситуация', { requiresReview: true }, { code: 'MANUAL_REVIEW' });

let failed = 0;
for (const c of cases) {
  const got = decide(c.ctx);
  const ok = Object.entries(c.expected).every(([k, v]) => got[k] === v);
  if (!ok) {
    failed += 1;
    console.error(`FAIL ${c.name}: expected ${JSON.stringify(c.expected)}, got ${JSON.stringify(got)}`);
  }
}

const phoneCases = [
  ['8 (999) 123-45-67', '+79991234567'],
  ['+7 999 123 45 67', '+79991234567'],
  ['79991234567', '+79991234567'],
  ['9991234567', '+79991234567'],
  ['+7 (999) 123-45-67', '+79991234567'],
  ['12345', null],
];
for (const [input, expected] of phoneCases) {
  const got = normalizePhone(input);
  if (got !== expected) {
    failed += 1;
    console.error(`FAIL phone ${input}: expected ${expected}, got ${got}`);
  }
}

if (!validateFio('Иванов Иван')) { failed += 1; console.error('FAIL fio valid'); }
if (validateFio('Иван')) { failed += 1; console.error('FAIL fio short'); }
if (validateFio('123 456')) { failed += 1; console.error('FAIL fio digits'); }
if (formatDateRu('2027-01-22') !== '22.01.2027') { failed += 1; console.error('FAIL date'); }
if (addDays('2026-12-08', 45) !== '2027-01-22') { failed += 1; console.error('FAIL addDays'); }

console.log(failed === 0 ? `OK: ${cases.length} decision cases + phone/validation checks` : `${failed} checks failed`);
process.exit(failed === 0 ? 0 : 1);
