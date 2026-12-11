-- =============================================================================
-- River House MAX bot вЂ” СЃС…РµРјР° PostgreSQL 16
-- Р’РµСЂСЃРёСЏ: 1.0
-- РќР°Р·РЅР°С‡РµРЅРёРµ: СЂРµРµСЃС‚СЂ С„РёРєСЃР°С†РёР№, Р·Р°СЏРІРєРё, РёРґРµРјРїРѕС‚РµРЅС‚РЅРѕСЃС‚СЊ, СЃРѕСЃС‚РѕСЏРЅРёРµ РґРёР°Р»РѕРіРѕРІ,
--             РєРѕРЅС‚РµРЅС‚, outbox, Р¶СѓСЂРЅР°Р» РѕС€РёР±РѕРє, Р°СѓРґРёС‚.
-- РСЃС‚РѕС‡РЅРёРє РёСЃС‚РёРЅС‹ РґР»СЏ РєР»РёРµРЅС‚Р°/СЃРґРµР»РѕРє/Р·Р°РґР°С‡ вЂ” amoCRM (СЃРј. DESIGN.md, СЂР°Р·РґРµР» 6).
-- =============================================================================

create extension if not exists pgcrypto;   -- gen_random_uuid()

create schema if not exists bot;
set search_path = bot, public;

-- ---------------------------------------------------------------------------
-- РЎРїСЂР°РІРѕС‡РЅРёРєРё Рё РїСЂРѕС„РёР»Рё
-- ---------------------------------------------------------------------------

create table if not exists agents (
    id              bigserial primary key,
    max_user_id     bigint      not null unique,          -- user_id РёР· Р°РїРґРµР№С‚Р° MAX
    fio             text        not null check (length(fio) between 5 and 100),
    phone_e164      text        not null check (phone_e164 ~ '^\+7[0-9]{10}$'),
    agency_name     text        check (agency_name is null or length(agency_name) <= 200),
    is_private      boolean     not null default false,   -- В«Р§Р°СЃС‚РЅС‹Р№ Р°РіРµРЅС‚В»
    consent_at      timestamptz,                          -- РєРѕРіРґР° РґР°РЅРѕ СЃРѕРіР»Р°СЃРёРµ РЅР° РџР”
    consent_version text,
    is_blocked      boolean     not null default false,
    created_at      timestamptz not null default now(),
    updated_at      timestamptz not null default now(),
    constraint agency_xor_private check (
        (is_private and agency_name is null) or (not is_private)
    )
);

-- Р—РµСЂРєР°Р»Рѕ РєРѕРЅС‚Р°РєС‚Р° amoCRM. РљР»СЋС‡ РїРѕРёСЃРєР° вЂ” РЅРѕСЂРјР°Р»РёР·РѕРІР°РЅРЅС‹Р№ С‚РµР»РµС„РѕРЅ.
create table if not exists clients (
    id               bigserial primary key,
    phone_e164       text        not null unique check (phone_e164 ~ '^\+7[0-9]{10}$'),
    amo_contact_id   bigint      unique,
    name             text,
    owner_user_id    bigint,                              -- РѕС‚РІРµС‚СЃС‚РІРµРЅРЅС‹Р№ РІ amoCRM
    owner_in_op      boolean     not null default false,  -- РєРµС€: РѕС‚РІРµС‚СЃС‚РІРµРЅРЅС‹Р№ в€€ РіСЂСѓРїРїР° РћРџ
    last_touch_at    timestamptz,                         -- РєРµС€: РїРѕСЃР»РµРґРЅРµРµ РєР°СЃР°РЅРёРµ
    next_task_at     timestamptz,                         -- РєРµС€: РЅР°Р·РЅР°С‡РµРЅРЅРѕРµ СЃР»РµРґ. СЃРѕР±С‹С‚РёРµ
    snapshot_at      timestamptz,                         -- РєРѕРіРґР° РѕР±РЅРѕРІР»СЏР»Рё РєРµС€
    requires_review  boolean     not null default false,
    created_at       timestamptz not null default now(),
    updated_at       timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Р—Р°СЏРІРєРё (РєР°Р¶РґРѕРµ РЅР°Р¶Р°С‚РёРµ В«РћС‚РїСЂР°РІРёС‚СЊВ»)
-- ---------------------------------------------------------------------------

create table if not exists fixation_requests (
    id                uuid        primary key default gen_random_uuid(),
    idempotency_key   text        not null unique,        -- rid РёР· payload РєРЅРѕРїРєРё
    agent_id          bigint      not null references agents(id),
    client_id         bigint      references clients(id), -- РїРѕСЏРІР»СЏРµС‚СЃСЏ РїРѕСЃР»Рµ СЂРµР·РѕР»РІР° С‚РµР»РµС„РѕРЅР°
    payload           jsonb       not null,               -- СЃРЅРёРјРѕРє Р°РЅРєРµС‚С‹ (Р¤РРћ, С‚РµР»РµС„РѕРЅС‹, Р°РіРµРЅС‚СЃС‚РІРѕ)
    status            text        not null default 'processing'
                      check (status in ('processing','approved','rejected',
                                        'manual_review','crm_error','cancelled')),
    decision_code     text        check (decision_code in (
                          'NEW_CLIENT','NEW_FIXATION','SAME_AGENT','OTHER_AGENT',
                          'OP_LOCKED','MANUAL_REVIEW','CRM_ERROR')),
    decision_payload  jsonb,                              -- РіРѕС‚РѕРІС‹Р№ С‚РµРєСЃС‚ РѕС‚РІРµС‚Р° (РґР»СЏ РїРѕРІС‚РѕСЂР°)
    amo_lead_id       bigint,
    amo_task_id       bigint,
    attempts          integer     not null default 0,
    last_error        text,
    created_at        timestamptz not null default now(),
    updated_at        timestamptz not null default now(),
    processed_at      timestamptz
);

create index if not exists fixation_requests_agent_idx
    on fixation_requests (agent_id, created_at desc);
create index if not exists fixation_requests_status_idx
    on fixation_requests (status, created_at)
    where status in ('processing','crm_error','manual_review');

-- ---------------------------------------------------------------------------
-- Р РµРµСЃС‚СЂ С„РёРєСЃР°С†РёР№
-- ---------------------------------------------------------------------------

create table if not exists fixations (
    id             bigserial primary key,
    client_id      bigint      not null references clients(id),
    agent_id       bigint      not null references agents(id),
    request_id     uuid        references fixation_requests(id),
    starts_on      date        not null,
    expires_on     date        not null,
    status         text        not null default 'active'
                   check (status in ('active','expired','cancelled','revoked')),
    amo_lead_id    bigint,
    created_at     timestamptz not null default now(),
    updated_at     timestamptz not null default now(),
    constraint fixation_period_valid check (expires_on > starts_on)
);

-- РЈСЂРѕРІРµРЅСЊ 3 Р·Р°С‰РёС‚С‹ РѕС‚ РґРІРѕР№РЅРѕР№ С„РёРєСЃР°С†РёРё: РѕРґРЅР° Р°РєС‚РёРІРЅР°СЏ РЅР° РєР»РёРµРЅС‚Р°.
create unique index if not exists fixations_one_active
    on fixations (client_id)
    where status = 'active';

create index if not exists fixations_agent_active_idx
    on fixations (agent_id)
    where status = 'active';
create index if not exists fixations_expiry_idx
    on fixations (expires_on)
    where status = 'active';

-- ---------------------------------------------------------------------------
-- РђСѓРґРёС‚: append-only. РџСЂР°РІР° РЅР° update/delete РѕС‚Р·С‹РІР°СЋС‚СЃСЏ (СЃРј. РєРѕРЅРµС† С„Р°Р№Р»Р°).
-- ---------------------------------------------------------------------------

create table if not exists fixation_events (
    id          bigserial primary key,
    entity      text        not null,   -- request | fixation | client | agent
    entity_id   text        not null,
    event_type  text        not null,   -- created | decided | crm_written | expired | ...
    actor       text        not null,   -- system | max:<user_id> | amo:<user_id>
    payload     jsonb       not null default '{}'::jsonb,
    created_at  timestamptz not null default now()
);

create index if not exists fixation_events_entity_idx
    on fixation_events (entity, entity_id, created_at);
create index if not exists fixation_events_created_idx
    on fixation_events (created_at);

-- ---------------------------------------------------------------------------
-- Р”РёР°Р»РѕРіРё
-- ---------------------------------------------------------------------------

create table if not exists dialog_sessions (
    chat_id       bigint      primary key,
    max_user_id   bigint      not null,
    agent_id      bigint      references agents(id),
    state         text        not null,
    draft         jsonb       not null default '{}'::jsonb,
    version       integer     not null default 0,          -- РѕРїС‚РёРјРёСЃС‚РёС‡РЅР°СЏ Р±Р»РѕРєРёСЂРѕРІРєР°
    last_message_id text,
    expires_at    timestamptz not null,
    updated_at    timestamptz not null default now()
);

create index if not exists dialog_sessions_expiry_idx
    on dialog_sessions (expires_at);

-- Р”РµРґСѓРїР»РёРєР°С†РёСЏ РІРµР±С…СѓРєРѕРІ MAX: РЅРµС‚ СЃС‚Р°Р±РёР»СЊРЅРѕРіРѕ ID РґРѕСЃС‚Р°РІРєРё, РєР»СЋС‡ СЃРѕР±РёСЂР°РµРј СЃР°РјРё.
create table if not exists inbound_updates (
    update_key   text        primary key,
    update_type  text        not null,
    chat_id      bigint,
    payload      jsonb       not null,
    received_at  timestamptz not null default now(),
    processed_at timestamptz
);

create index if not exists inbound_updates_unprocessed_idx
    on inbound_updates (received_at)
    where processed_at is null;

-- ---------------------------------------------------------------------------
-- Outbox: РЅР°РґС‘Р¶РЅР°СЏ РѕС‚РїСЂР°РІРєР° РІ MAX Рё Р·Р°РїРёСЃСЊ РІ CRM
-- ---------------------------------------------------------------------------

create table if not exists outbox (
    id           bigserial primary key,
    kind         text        not null check (kind in ('max_message','amo_lead','amo_note','amo_task','n8n_event')),
    dedupe_key   text        unique,
    payload      jsonb       not null,
    status       text        not null default 'pending'
                 check (status in ('pending','sent','failed')),
    attempts     integer     not null default 0,
    available_at timestamptz not null default now(),
    last_error   text,
    created_at   timestamptz not null default now(),
    sent_at      timestamptz
);

create index if not exists outbox_pending_idx
    on outbox (available_at)
    where status = 'pending';

-- ---------------------------------------------------------------------------
-- РљРѕРЅС‚РµРЅС‚ Рё С„Р°Р№Р»С‹
-- ---------------------------------------------------------------------------

create table if not exists content_blocks (
    id            bigserial primary key,
    code          text        not null,   -- terms | commission | promo | presentation | manager_contacts
    version       integer     not null,
    title         text        not null,
    body_md       text        not null,   -- РїРѕРґРґРµСЂР¶РёРІР°РµРјРѕРµ markdown-РїРѕРґРјРЅРѕР¶РµСЃС‚РІРѕ MAX
    payload       jsonb       not null default '{}'::jsonb,
    file_id       bigint,
    is_current    boolean     not null default false,
    published_at  timestamptz,
    published_by  text,
    created_at    timestamptz not null default now(),
    unique (code, version)
);

-- РћРґРЅР° С‚РµРєСѓС‰Р°СЏ РІРµСЂСЃРёСЏ РЅР° РєРѕРґ.
create unique index if not exists content_blocks_one_current
    on content_blocks (code)
    where is_current;

create table if not exists files (
    id              bigserial primary key,
    kind            text        not null,      -- pdf | image
    filename        text        not null,
    mime            text        not null,
    size_bytes      bigint      not null,
    sha256          text        not null unique,
    storage_key     text        not null,      -- РєР»СЋС‡ РІ MinIO/S3
    public_url      text,
    max_file_token  text,                      -- РєРµС€ С‚РѕРєРµРЅР° Р·Р°РіСЂСѓР·РєРё РІ MAX
    token_updated_at timestamptz,
    created_at      timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Р–СѓСЂРЅР°Р» РѕС€РёР±РѕРє, СЃРѕРіР»Р°СЃРёСЏ, РЅР°СЃС‚СЂРѕР№РєРё, С€РµРґСѓР»РµСЂ
-- ---------------------------------------------------------------------------

create table if not exists error_journal (
    id          bigserial primary key,
    source      text        not null,     -- max_api | amocrm | n8n | worker
    request_id  uuid,
    payload     jsonb       not null,
    error       text        not null,
    attempts    integer     not null default 0,
    resolved_at timestamptz,
    created_at  timestamptz not null default now()
);

create index if not exists error_journal_open_idx
    on error_journal (created_at)
    where resolved_at is null;

create table if not exists consents (
    id          bigserial primary key,
    max_user_id bigint      not null,
    doc_code    text        not null,     -- personal_data | partner_terms
    doc_version text        not null,
    channel     text        not null default 'max_bot',
    accepted_at timestamptz not null default now()
);

create index if not exists consents_user_idx on consents (max_user_id, accepted_at desc);

create table if not exists settings (
    key        text        primary key,
    value      jsonb       not null,
    updated_at timestamptz not null default now()
);

create table if not exists jobs (
    id          bigserial primary key,
    kind        text        not null,     -- expire | retry_crm | reconcile | digest
    run_at      timestamptz not null default now(),
    payload     jsonb       not null default '{}'::jsonb,
    status      text        not null default 'pending'
                check (status in ('pending','running','done','failed')),
    attempts    integer     not null default 0,
    last_error  text,
    created_at  timestamptz not null default now()
);

create index if not exists jobs_due_idx on jobs (run_at) where status = 'pending';

-- ---------------------------------------------------------------------------
-- updated_at
-- ---------------------------------------------------------------------------

create or replace function touch_updated_at() returns trigger
language plpgsql as $$
begin
    new.updated_at := now();
    return new;
end $$;

do $$
declare t text;
begin
    foreach t in array array['agents','clients','fixation_requests','fixations','settings']
    loop
        execute format('drop trigger if exists trg_touch_%1$s on %1$s', t);
        execute format(
            'create trigger trg_touch_%1$s before update on %1$s
             for each row execute function touch_updated_at()', t);
    end loop;
end $$;

-- ---------------------------------------------------------------------------
-- РђСѓРґРёС‚ РЅРµР»СЊР·СЏ РїРµСЂРµРїРёСЃС‹РІР°С‚СЊ
-- ---------------------------------------------------------------------------

revoke update, delete on fixation_events from public;
comment on table fixation_events is 'Append-only Р°СѓРґРёС‚. UPDATE/DELETE Р·Р°РїСЂРµС‰РµРЅС‹ (revoke).';

-- ---------------------------------------------------------------------------
-- РќР°С‡Р°Р»СЊРЅС‹Рµ РЅР°СЃС‚СЂРѕР№РєРё (Р·РЅР°С‡РµРЅРёСЏ РїРѕРґСЃС‚Р°РІРёС‚СЊ РїСЂРё РІРЅРµРґСЂРµРЅРёРё)
-- ---------------------------------------------------------------------------

insert into settings (key, value) values
    ('amo.op_group_ids',        '[]'::jsonb),
    ('amo.fixation_pipeline_id','null'::jsonb),
    ('amo.status_active_id',    'null'::jsonb),
    ('amo.status_review_id',    'null'::jsonb),
    ('amo.status_rejected_id',  'null'::jsonb),
    ('amo.field_ids',           '{}'::jsonb),
    ('rules.fixation_days',     '45'::jsonb),
    ('rules.op_touch_days',     '14'::jsonb),
    ('rules.manual_review_sla_hours', '4'::jsonb),
    ('rules.phone_region',      '"RU"'::jsonb)
on conflict (key) do nothing;

-- ---------------------------------------------------------------------------
-- РџРѕР»РµР·РЅС‹Рµ Р·Р°РїСЂРѕСЃС‹ (РґР»СЏ РІРѕСЂРєРµСЂР° Рё Р°РґРјРёРЅРєРё)
-- ---------------------------------------------------------------------------

-- РђРєС‚РёРІРЅР°СЏ С„РёРєСЃР°С†РёСЏ РєР»РёРµРЅС‚Р°:
--   select * from bot.fixations
--    where client_id = $1 and status = 'active' and expires_on >= current_date;

-- Р’Р·СЏС‚СЊ Р·Р°СЏРІРєСѓ РІ СЂР°Р±РѕС‚Сѓ (SKIP LOCKED вЂ” РЅРµСЃРєРѕР»СЊРєРѕ РІРѕСЂРєРµСЂРѕРІ Р±РµР· РґСѓР±Р»РµР№):
--   with c as (
--     select id from bot.fixation_requests
--      where status = 'processing' and attempts < 5
--      order by created_at
--      for update skip locked
--      limit 1
--   )
--   update bot.fixation_requests r set attempts = attempts + 1
--     from c where r.id = c.id
--   returning r.*;

-- Advisory-lock РїРѕ С‚РµР»РµС„РѕРЅСѓ РЅР° РІСЂРµРјСЏ СЃР°РіРё:
--   select pg_advisory_xact_lock(hashtext('+79991234567'));

-- РћС‚РїСЂР°РІРєР° РІ outbox + РїРѕРјРµС‚РєР°:
--   update bot.outbox set status='sent', sent_at=now()
--    where id = (select id from bot.outbox
--                 where status='pending' and available_at <= now()
--                 order by id for update skip locked limit 1)
--   returning *;

-- РСЃС‚РµС‡РµРЅРёРµ С„РёРєСЃР°С†РёР№ (С€РµРґСѓР»РµСЂ):
--   update bot.fixations set status='expired'
--    where status='active' and expires_on < current_date;

-- Р§РёСЃС‚РєР° РґРµРґСѓРїР° РІРµР±С…СѓРєРѕРІ (TTL 7 РґРЅРµР№):
--   delete from bot.inbound_updates where received_at < now() - interval '7 days';
