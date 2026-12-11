export const inlineKeyboard = (rows) => [{ type: 'inline_keyboard', payload: { buttons: rows } }];

const cb = (text, payload) => ({ type: 'callback', text, payload });

export function mainMenu(managerUrl) {
  return inlineKeyboard([
    [cb('Зафиксировать клиента', 'fix:start')],
    [cb('Условия сотрудничества', 'menu:terms')],
    [cb('Размер комиссионного вознаграждения', 'menu:commission')],
    [cb('Акции и предложения', 'menu:promo')],
    [cb('Презентация ЖК River House', 'menu:presentation')],
    [{ type: 'link', text: 'Связаться с менеджером', url: managerUrl }],
  ]);
}

export const backToMenu = () => inlineKeyboard([[cb('← В меню', 'menu:home')]]);

export const agentConfirmKb = () =>
  inlineKeyboard([
    [cb('Всё верно', 'fix:confirm')],
    [cb('Изменить', 'fix:edit')],
    [cb('Отмена', 'fix:cancel')],
  ]);

export const consentKb = () =>
  inlineKeyboard([
    [cb('Согласен', 'fix:consent')],
    [cb('Отмена', 'fix:cancel')],
  ]);

export const reviewKb = (rid) =>
  inlineKeyboard([
    [cb('Отправить', `fix:submit:${rid}`)],
    [cb('Изменить', 'fix:edit')],
    [cb('Отмена', 'fix:cancel')],
  ]);

export const editPickKb = (fields) => {
  const labels = {
    fio: 'ФИО',
    phone: 'Телефон',
    agency: 'Агентство',
    clientName: 'Имя клиента',
    clientPhone: 'Телефон клиента',
  };
  const rows = fields.map((f) => [cb(labels[f], `fix:edit:${f}`)]);
  rows.push([cb('← Назад', 'fix:review')]);
  return inlineKeyboard(rows);
};

export const privateAgencyKb = () =>
  inlineKeyboard([
    [cb('Частный агент', 'fix:agency:private')],
    [cb('Отмена', 'fix:cancel')],
  ]);
