/**
 * Матрица решений. Чистая функция без побочных эффектов — покрывается табличными тестами.
 *
 * @param {object} ctx
 * @param {string} ctx.today                 ISO-дата в Europe/Moscow
 * @param {number} ctx.agentId
 * @param {boolean} ctx.contactExists
 * @param {boolean} ctx.ownerInSalesGroup    ответственный клиента в группе ОП
 * @param {string|null} ctx.lastTouchOn      дата последнего касания
 * @param {boolean} ctx.hasNextTask          есть незакрытая задача с будущим сроком
 * @param {boolean} ctx.requiresReview
 * @param {Array<{agentId:number, expiresOn:string}>} ctx.activeFixations
 * @param {boolean} ctx.crmFailed
 * @returns {{code:string, expiresOn?:string, reason?:string}}
 */
function phoneKey(p) {
  return String(p || '').replace(/\D/g, '').slice(-10);
}

function sameAgent(fixation, ctx) {
  if (fixation.agentPhone && ctx.agentPhone) {
    return phoneKey(fixation.agentPhone) === phoneKey(ctx.agentPhone);
  }
  return Number(fixation.agentId) === Number(ctx.agentId);
}

export function decide(ctx) {
  if (ctx.crmFailed) return { code: 'CRM_ERROR' };

  const active = (ctx.activeFixations || []).filter((f) => f.expiresOn >= ctx.today);

  // 2. закреплён за ОП: ответственный из ОП + касание ≤ 14 дней + назначено следующее событие
  if (ctx.ownerInSalesGroup && ctx.lastTouchOn && ctx.hasNextTask) {
    const days = daysBetween(ctx.lastTouchOn, ctx.today);
    if (days <= ctx.opTouchDays) return { code: 'OP_LOCKED' };
  }

  // 3. чужая активная фиксация
  const foreign = active.find((f) => !sameAgent(f, ctx));
  if (foreign) return { code: 'OTHER_AGENT' };

  // 4. своя активная фиксация — не продлеваем
  const own = active.find((f) => sameAgent(f, ctx));
  if (own) return { code: 'SAME_AGENT', expiresOn: own.expiresOn };

  // 7. спорное — до правил создания
  if (ctx.requiresReview) return { code: 'MANUAL_REVIEW', reason: 'requires_review' };

  // 5–6. создание фиксации
  return {
    code: ctx.contactExists ? 'NEW_FIXATION' : 'NEW_CLIENT',
    expiresOn: ctx.newExpiresOn,
  };
}

export function daysBetween(fromIso, toIso) {
  const a = Date.parse(`${fromIso}T00:00:00Z`);
  const b = Date.parse(`${toIso}T00:00:00Z`);
  return Math.floor((b - a) / 86_400_000);
}
