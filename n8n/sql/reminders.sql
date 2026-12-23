WITH pn AS (
  SELECT (now() AT TIME ZONE 'Europe/Moscow')::date AS today
),
fix AS (
  SELECT v.entity_id AS contact_id,
         CASE WHEN v.value ~ '^[0-9]+'
              THEN (to_timestamp(v.value::bigint) AT TIME ZONE 'Europe/Moscow')::date
              ELSE NULL END AS fix_end_date
  FROM amocrm_data.custom_field_values v
  WHERE v.entity_type = 'contacts'
    AND v.field_id = 1087057
)
SELECT c.id AS contact_id,
       c.name,
       (SELECT v.value FROM amocrm_data.custom_field_values v
         WHERE v.entity_type = 'contacts' AND v.entity_id = c.id AND v.field_code = 'PHONE'
         ORDER BY v.value_index LIMIT 1) AS client_phone,
       (SELECT v.value FROM amocrm_data.custom_field_values v
         WHERE v.entity_type = 'contacts' AND v.entity_id = c.id AND v.field_id = 1087061
         LIMIT 1) AS agent_link,
       to_char(f.fix_end_date, 'YYYY-MM-DD') AS fix_end,
       CASE WHEN f.fix_end_date = pn.today + 10 THEN 'reminder_10d'
            WHEN f.fix_end_date = pn.today THEN 'expired'
       END AS action
FROM fix f
JOIN amocrm_data.contacts c ON c.id = f.contact_id AND COALESCE(c.is_deleted, false) = false
CROSS JOIN pn
WHERE f.fix_end_date IN (pn.today + 10, pn.today)
ORDER BY f.fix_end_date, c.id;
