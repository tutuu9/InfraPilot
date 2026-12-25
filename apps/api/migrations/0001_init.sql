-- Accounts ------------------------------------------------------------------------------------------------

create table users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email)),
  name text not null,
  password_hash text not null,
  role text not null check (role in ('viewer', 'operator', 'admin', 'owner')),
  all_servers boolean not null default false,
  disabled_at timestamptz,
  created_at timestamptz not null default now(),
  last_login_at timestamptz
);

create table sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users on delete cascade,
  token_hash bytea not null unique,
  ip text,
  user_agent text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index sessions_user on sessions (user_id);

-- Servers and agents --------------------------------------------------------------------------------------

create table servers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  description text not null default '',
  tags text[] not null default '{}',
  local_llm_only boolean not null default false,
  status text not null default 'pending' check (status in ('pending', 'online', 'offline')),
  host jsonb,
  -- When the control plane last heard from the agent, and the newest snapshot it received.
  last_seen_at timestamptz,
  last_tick_at timestamptz,
  warnings text[] not null default '{}',
  created_at timestamptz not null default now(),
  archived_at timestamptz
);
create unique index servers_name on servers (lower(name)) where archived_at is null;

create table user_server_access (
  user_id uuid not null references users on delete cascade,
  server_id uuid not null references servers on delete cascade,
  primary key (user_id, server_id)
);

create table agents (
  id uuid primary key default gen_random_uuid(),
  server_id uuid not null references servers on delete cascade,
  public_key text not null unique,
  version text not null,
  epoch uuid,
  last_seq bigint not null default 0,
  capabilities jsonb not null default '{"diagnostics": [], "imagePrune": false}',
  interval_seconds integer not null default 15,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
create unique index agents_one_active on agents (server_id) where revoked_at is null;

create table enrollment_tokens (
  id uuid primary key default gen_random_uuid(),
  server_id uuid not null references servers on delete cascade,
  token_hash bytea not null unique,
  created_by uuid references users on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);

-- Metrics -------------------------------------------------------------------------------------------------

create table metric_series (
  id bigint generated always as identity primary key,
  server_id uuid not null references servers on delete cascade,
  name text not null,
  -- Value of the metric's single label (mount, container, check...), '' when it has none.
  subject text not null default '',
  last_ts timestamptz,
  last_value double precision,
  unique (server_id, name, subject)
);

create table metric_samples (
  series_id bigint not null,
  ts timestamptz not null,
  value double precision not null,
  primary key (series_id, ts)
) partition by range (ts);

create table metric_5m (
  series_id bigint not null,
  ts timestamptz not null,
  avg double precision not null,
  min double precision not null,
  max double precision not null,
  count integer not null,
  primary key (series_id, ts)
) partition by range (ts);

create table metric_1h (
  series_id bigint not null,
  ts timestamptz not null,
  avg double precision not null,
  min double precision not null,
  max double precision not null,
  count integer not null,
  primary key (series_id, ts)
) partition by range (ts);

-- Hours that received samples since the last rollup. Late data simply marks an old hour again.
create table rollup_dirty (
  server_id uuid not null references servers on delete cascade,
  hour timestamptz not null,
  marked_at timestamptz not null default clock_timestamp(),
  primary key (server_id, hour)
);

-- Current state and history -------------------------------------------------------------------------------

create table services (
  server_id uuid not null references servers on delete cascade,
  kind text not null check (kind in ('container', 'unit')),
  name text not null,
  project text,
  service text,
  image text,
  container_id text,
  state text not null,
  health text,
  healthy boolean not null,
  restart_count bigint not null default 0,
  exit_code integer,
  oom_killed boolean not null default false,
  actions text[] not null default '{}',
  since timestamptz not null,
  last_seen_at timestamptz not null,
  primary key (server_id, kind, name)
);

create table checks (
  server_id uuid not null references servers on delete cascade,
  id text not null,
  kind text not null,
  target text not null,
  service text,
  ok boolean not null,
  latency_ms double precision,
  message text not null,
  status_code integer,
  tls jsonb,
  consecutive_failures integer not null default 0,
  since timestamptz not null,
  checked_at timestamptz not null,
  primary key (server_id, id)
);

create table backups (
  server_id uuid not null references servers on delete cascade,
  id text not null,
  ok boolean not null,
  last_at timestamptz,
  size_bytes bigint,
  max_age_seconds bigint not null,
  message text not null,
  checked_at timestamptz not null,
  primary key (server_id, id)
);

create table events (
  id bigint generated always as identity primary key,
  server_id uuid not null references servers on delete cascade,
  ts timestamptz not null,
  kind text not null,
  subject text not null,
  message text not null
);
create index events_server_ts on events (server_id, ts desc);

create table log_entries (
  id bigint generated always as identity,
  server_id uuid not null,
  ts timestamptz not null,
  source text not null,
  service text,
  level text not null check (level in ('debug', 'info', 'warn', 'error', 'fatal')),
  message text not null,
  fingerprint text not null,
  count integer not null,
  primary key (ts, id)
) partition by range (ts);
create index log_entries_server_ts on log_entries (server_id, ts desc);

-- Alerts and incidents ------------------------------------------------------------------------------------

create table alert_rules (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  enabled boolean not null default true,
  server_id uuid references servers on delete cascade,
  spec jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table alert_states (
  rule_id uuid not null references alert_rules on delete cascade,
  server_id uuid not null references servers on delete cascade,
  subject text not null,
  pending_since timestamptz,
  clearing_since timestamptz,
  primary key (rule_id, server_id, subject)
);

create table incidents (
  id uuid primary key default gen_random_uuid(),
  number bigint generated always as identity unique,
  server_id uuid not null references servers on delete cascade,
  title text not null,
  severity text not null check (severity in ('info', 'warning', 'critical')),
  status text not null default 'open' check (status in ('open', 'acknowledged', 'resolved')),
  category text not null check (category in ('operational', 'maintenance')),
  opened_at timestamptz not null default now(),
  last_alert_at timestamptz not null default now(),
  acknowledged_at timestamptz,
  acknowledged_by uuid references users on delete set null,
  resolved_at timestamptz,
  reopen_count integer not null default 0
);
create index incidents_server on incidents (server_id, opened_at desc);
create index incidents_unresolved on incidents (server_id) where status <> 'resolved';

create table alerts (
  id uuid primary key default gen_random_uuid(),
  -- rule, server and subject: what makes two alerts "the same".
  fingerprint text not null,
  rule_id uuid references alert_rules on delete set null,
  rule_name text not null,
  type text not null,
  server_id uuid not null references servers on delete cascade,
  incident_id uuid references incidents on delete cascade,
  subject text not null,
  severity text not null check (severity in ('info', 'warning', 'critical')),
  title text not null,
  summary text not null,
  status text not null default 'firing' check (status in ('firing', 'resolved')),
  opened_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index alerts_one_firing on alerts (fingerprint) where status = 'firing';
create index alerts_incident on alerts (incident_id);
create index alerts_server on alerts (server_id, opened_at desc);

create table incident_events (
  id bigint generated always as identity primary key,
  incident_id uuid not null references incidents on delete cascade,
  ts timestamptz not null default now(),
  kind text not null,
  message text not null,
  actor_id uuid references users on delete set null
);
create index incident_events_incident on incident_events (incident_id, ts);

create table silences (
  id uuid primary key default gen_random_uuid(),
  server_id uuid references servers on delete cascade,
  rule_id uuid references alert_rules on delete cascade,
  subject text,
  reason text not null,
  starts_at timestamptz not null default now(),
  ends_at timestamptz not null,
  created_by uuid references users on delete set null
);

-- Outbox: one row per message, whatever happens to the queue.
create table notifications (
  id uuid primary key default gen_random_uuid(),
  channel text not null default 'telegram',
  dedupe_key text not null unique,
  incident_id uuid references incidents on delete cascade,
  kind text not null,
  payload jsonb not null default '{}',
  status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'failed', 'skipped')),
  attempts integer not null default 0,
  not_before timestamptz not null default now(),
  claimed_at timestamptz,
  last_error text,
  sent_at timestamptz,
  created_at timestamptz not null default now()
);
create index notifications_open on notifications (not_before) where status in ('pending', 'sending');

-- Assistant -----------------------------------------------------------------------------------------------

create table investigations (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('incident', 'question', 'daily', 'weekly')),
  server_id uuid not null references servers on delete cascade,
  incident_id uuid references incidents on delete cascade,
  question text,
  trigger text not null check (trigger in ('auto', 'manual', 'schedule')),
  provider text not null,
  model text,
  status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed')),
  evidence jsonb not null default '[]',
  steps jsonb not null default '[]',
  report jsonb,
  usage jsonb,
  error text,
  created_by uuid references users on delete set null,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create unique index investigations_one_active on investigations (incident_id)
  where status in ('queued', 'running') and incident_id is not null;
create index investigations_server on investigations (server_id, created_at desc);

-- Commands and approved actions ---------------------------------------------------------------------------

create table commands (
  id uuid primary key,
  agent_id uuid not null references agents on delete cascade,
  server_id uuid not null references servers on delete cascade,
  kind text not null check (kind in ('diagnostic', 'action')),
  name text not null,
  params jsonb not null,
  payload text not null,
  signature text not null,
  requested_by uuid references users on delete set null,
  issued_at timestamptz not null default now(),
  expires_at timestamptz not null,
  delivered_at timestamptz,
  finished_at timestamptz,
  result jsonb
);
create index commands_waiting on commands (agent_id, issued_at) where delivered_at is null;

create table action_requests (
  id uuid primary key default gen_random_uuid(),
  server_id uuid not null references servers on delete cascade,
  incident_id uuid references incidents on delete set null,
  investigation_id uuid references investigations on delete set null,
  kind text not null check (kind in ('container_restart', 'container_start', 'container_stop', 'image_prune')),
  params jsonb not null,
  params_hash text not null,
  summary text not null,
  details text[] not null default '{}',
  reason text not null,
  origin text not null check (origin in ('assistant', 'user')),
  proposed_by uuid references users on delete set null,
  status text not null default 'proposed' check (
    status in ('proposed', 'approved', 'running', 'succeeded', 'failed', 'rejected', 'expired')
  ),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  decided_by uuid references users on delete set null,
  decided_at timestamptz,
  command_id uuid references commands on delete set null,
  finished_at timestamptz,
  outcome text
);
create index action_requests_server on action_requests (server_id, created_at desc);

-- Audit ---------------------------------------------------------------------------------------------------

create table audit_log (
  id bigint generated always as identity primary key,
  ts timestamptz not null default now(),
  actor_id uuid,
  -- Copied, so the record stays readable after an account is gone.
  actor text not null,
  action text not null,
  target text not null,
  ip text,
  data jsonb not null default '{}'
);

create function audit_log_is_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'audit_log is append-only';
end
$$;
create trigger audit_log_no_change before update or delete on audit_log
  for each row execute function audit_log_is_append_only();
create trigger audit_log_no_truncate before truncate on audit_log
  for each statement execute function audit_log_is_append_only();
