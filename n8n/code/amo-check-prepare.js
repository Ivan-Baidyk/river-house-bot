// River House: подготовка SQL для проверки клиента в amoCRM.
// Вход: POST { phone } от бота.
// Возвращает один item { sql }, который выполняется Postgres-нодой (credential riverhouse_analytics).

const SECRET = 'REPLACE_CHECK_TOKEN';
const headers = $json.headers || {};
if (headers['x-internal-token'] !== SECRET) throw new Error('unauthorized');

let body = $json.body || {};
if (typeof body === 'string') {
  try { body = JSON.parse(body); } catch (e) { body = {}; }
}
const phone = String(body.phone || '').replace(/[^0-9]/g, '');
if (phone.length < 10) throw new Error('phone required');

const SQL = `
WITH pn AS (
  SELECT CASE
           WHEN length('${phone}') = 11 AND left('${phone}',1) = '8' THEN '7'||substring('${phone}' from 2)
           WHEN length('${phone}') = 10 THEN '7'||'${phone}'
           ELSE '${phone}'
         END AS phone7,
         (now() AT TIME ZONE 'Europe/Moscow')::date AS today
),
matched AS (
  SELECT c.id, c.name, c.responsible_user_id, u.group_id AS resp_group_id
  FROM amocrm_data.contacts c
  LEFT JOIN amocrm_data.users u ON u.id = c.responsible_user_id
  CROSS JOIN pn
  WHERE COALESCE(c.is_deleted,false) = false
    AND EXISTS (
      SELECT 1 FROM amocrm_data.custom_field_values v
      WHERE v.entity_type='contacts' AND v.entity_id=c.id AND v.field_code='PHONE'
        AND right(regexp_replace(v.value,'[^0-9]','','g'),10) = right(pn.phone7,10)
    )
),
fix AS (
  SELECT m.id AS contact_id,
         max(CASE WHEN v.field_id=1087057 THEN v.value END) AS fix_end,
         max(CASE WHEN v.field_id=1087063 THEN v.value END) AS fix_start,
         max(CASE WHEN v.field_id=1087061 THEN v.value END) AS agent_link
  FROM matched m
  LEFT JOIN amocrm_data.custom_field_values v ON v.entity_type='contacts' AND v.entity_id=m.id
  GROUP BY m.id
),
agent_phone AS (
  SELECT f.contact_id, max(v.value) AS agent_phone_raw
  FROM fix f
  LEFT JOIN amocrm_data.custom_field_values v
    ON v.entity_type='contacts' AND v.field_code='PHONE'
   AND v.entity_id = NULLIF((regexp_match(COALESCE(f.agent_link,''), '/contacts/(?:detail/)?([0-9]+)'))[1], '')::bigint
  GROUP BY f.contact_id
),
last_call AS (
  SELECT e.entity_id AS contact_id, max(e.created_at) AS last_call_at
  FROM amocrm_data.events e
  JOIN matched m ON m.id = e.entity_id
  WHERE e.entity_type='contacts' AND e.type IN ('incoming_call','outgoing_call')
  GROUP BY e.entity_id
),
last_meet AS (
  SELECT m.id AS contact_id, max(t.updated_at) AS last_meet_at
  FROM matched m
  LEFT JOIN amocrm_data.entity_links l ON l.from_entity='leads' AND l.to_entity='contacts' AND l.to_id=m.id
  JOIN amocrm_data.tasks t
    ON t.is_completed = true AND t.task_type_id = 2
   AND ((t.entity_type='contacts' AND t.entity_id=m.id) OR (t.entity_type='leads' AND t.entity_id=l.from_id))
  GROUP BY m.id
),
next_task AS (
  SELECT m.id AS contact_id, bool_or(t.id IS NOT NULL) AS has_next_task
  FROM matched m
  LEFT JOIN amocrm_data.entity_links l ON l.from_entity='leads' AND l.to_entity='contacts' AND l.to_id=m.id
  LEFT JOIN amocrm_data.tasks t
    ON t.is_completed = false AND t.complete_till >= now()
   AND ((t.entity_type='contacts' AND t.entity_id=m.id) OR (t.entity_type='leads' AND t.entity_id=l.from_id))
  GROUP BY m.id
),
per_contact AS (
  SELECT m.id AS contact_id, m.name, m.responsible_user_id, m.resp_group_id,
         COALESCE(m.resp_group_id, -1) = 0 AS owner_in_sales_group,
         GREATEST(lc.last_call_at, lm.last_meet_at) AS last_touch_at,
         COALESCE(nt.has_next_task, false) AS has_next_task,
         f.fix_start, f.fix_end, f.agent_link, ap.agent_phone_raw
  FROM matched m
  LEFT JOIN fix f ON f.contact_id=m.id
  LEFT JOIN agent_phone ap ON ap.contact_id=m.id
  LEFT JOIN last_call lc ON lc.contact_id=m.id
  LEFT JOIN last_meet lm ON lm.contact_id=m.id
  LEFT JOIN next_task nt ON nt.contact_id=m.id
)
SELECT jsonb_build_object(
  'today', (SELECT today::text FROM pn),
  'matchedCount', (SELECT count(*) FROM matched),
  'contacts', COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'contactId', contact_id, 'name', name, 'responsibleUserId', responsible_user_id,
      'responsibleGroupId', resp_group_id, 'ownerInSalesGroup', owner_in_sales_group,
      'lastTouchOn', last_touch_at, 'hasNextTask', has_next_task,
      'fixStartRaw', fix_start, 'fixEndRaw', fix_end, 'agentLink', agent_link, 'agentPhoneRaw', agent_phone_raw
  )) FROM per_contact), '[]'::jsonb)
) AS result;
`;

return [{ json: { sql: SQL } }];
