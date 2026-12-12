-- 0010: machine ingest (provider webhooks and portal OAuth callbacks).
-- The server calls these RPCs with the service-role key after it has checked
-- BENFILE_INGEST_API_KEY (webhooks) or a portal consent token (callbacks).
-- Staff behaviour is unchanged; the service role is now accepted as well.

create or replace function store_sensitive(p_client_id uuid, p_run_id uuid, p_kind text, p_entity_table text, p_field_key text, p_value_full text, p_value_hash text)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if not (has_perm('verification:ingest') or coalesce(auth.role(), '') = 'service_role') then
    raise exception 'not authorised to store sensitive values';
  end if;
  insert into sensitive_values (client_id, run_id, kind, entity_table, field_key, value_full, value_hash)
  values (p_client_id, p_run_id, p_kind, p_entity_table, p_field_key, p_value_full, p_value_hash)
  returning id into v_id;
  return v_id;
end $$;
revoke all on function store_sensitive(uuid,uuid,text,text,text,text,text) from public, anon;
grant execute on function store_sensitive(uuid,uuid,text,text,text,text,text) to authenticated, service_role;

create or replace function log_audit(p_action text, p_client_id uuid default null, p_entity_table text default null, p_entity_id text default null, p_field_key text default null, p_details jsonb default '{}', p_ip text default null, p_ua text default null)
returns bigint language plpgsql security definer set search_path = public as $$
declare v_id bigint;
begin
  if not (is_staff() or coalesce(auth.role(), '') = 'service_role') then raise exception 'not authorised'; end if;
  insert into audit_logs(actor_id, actor_role, action, client_id, entity_table, entity_id, field_key, details, ip, user_agent)
  values (auth.uid(), current_staff_role(), p_action, p_client_id, p_entity_table, p_entity_id, p_field_key,
          coalesce(p_details, '{}') || case when auth.uid() is null then jsonb_build_object('actor', 'machine') else '{}'::jsonb end,
          p_ip, p_ua)
  returning id into v_id;
  return v_id;
end $$;
grant execute on function log_audit(text,uuid,text,text,text,jsonb,text,text) to service_role;

-- Client-initiated provider flows (DigiLocker, Setu eKYC, Setu Account Aggregator, MSG91 OTP).
-- Rows are created and completed by the server with the service role after a portal token
-- check; staff can read them and move an AA consent on to a data fetch.
create table if not exists provider_sessions (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references clients(id) on delete cascade,
  provider text not null,                       -- digilocker | setu-ekyc | setu-aa | msg91-email
  state_hash text unique,                       -- sha256 of the OAuth state / callback nonce
  code_verifier text,                           -- PKCE verifier (cleared once used)
  external_ref text,                            -- provider request / consent id
  status text not null default 'CREATED',       -- CREATED | COMPLETED | DATA_PENDING | DATA_FETCHED | FAILED | EXPIRED
  detail jsonb not null default '{}',
  error text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '1 hour',
  completed_at timestamptz
);
create index if not exists provider_sessions_client_idx on provider_sessions(client_id, created_at desc);
alter table provider_sessions enable row level security;
drop policy if exists provider_sessions_staff_read on provider_sessions;
create policy provider_sessions_staff_read on provider_sessions for select to authenticated using (has_perm('clients:read'));
drop policy if exists provider_sessions_staff_update on provider_sessions;
create policy provider_sessions_staff_update on provider_sessions for update to authenticated using (has_perm('verification:ingest')) with check (has_perm('verification:ingest'));
grant select, update on provider_sessions to authenticated;
grant all on provider_sessions to service_role;
