-- NEO Nomura Info: initial normalized schema
-- Apply in a fresh Supabase project via the SQL Editor or Supabase CLI.
-- No legacy spreadsheet rows are imported by this migration.

create extension if not exists pgcrypto;

create table if not exists public.events (
  id uuid primary key default gen_random_uuid(),
  legacy_event_id text unique,
  name text not null,
  starts_on date,
  ends_on date,
  registration_deadline timestamptz,
  status text not null default 'draft' check (status in ('draft','open','closed','archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_on is null or starts_on is null or ends_on >= starts_on)
);

create table if not exists public.event_days (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  day date not null,
  day_type text not null check (day_type in ('activity','lodging')),
  unique (event_id, day, day_type)
);

create table if not exists public.participants (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  name text not null,
  email text,
  gender text check (gender is null or gender in ('男性','女性','その他','回答しない')),
  university text,
  university_other text,
  school_year text,
  activity_dates date[] not null default '{}',
  lodging_dates date[] not null default '{}',
  transport_note text,
  other_note text,
  status text not null default 'active' check (status in ('active','cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists participants_event_idx on public.participants(event_id);
create index if not exists participants_email_idx on public.participants(event_id, lower(email));

create table if not exists public.route_options (
  id uuid primary key default gen_random_uuid(),
  university text not null,
  segment text not null,
  option_text text not null,
  sort_order integer not null default 0,
  active boolean not null default true,
  unique (university, segment, option_text)
);

create table if not exists public.lodging_options (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  capacity integer check (capacity is null or capacity >= 0),
  active boolean not null default true,
  sort_order integer not null default 0
);

create table if not exists public.transport_assignments (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  route_option_id uuid references public.route_options(id) on delete set null,
  route_text text,
  direction text check (direction is null or direction in ('outbound','return','one_way')),
  departure_at timestamptz,
  arrival_at timestamptz,
  admin_note text,
  created_at timestamptz not null default now(),
  unique (event_id, participant_id, direction),
  check (arrival_at is null or departure_at is null or arrival_at >= departure_at)
);

create table if not exists public.lodging_assignments (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  lodging_option_id uuid references public.lodging_options(id) on delete set null,
  stay_date date not null,
  room_label text,
  admin_note text,
  unique (event_id, participant_id, stay_date)
);

create table if not exists public.bath_schedules (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  day date not null,
  starts_at time,
  ends_at time,
  participant_id uuid references public.participants(id) on delete set null,
  participant_name text,
  location text,
  note text,
  check (ends_at is null or starts_at is null or ends_at >= starts_at)
);

create table if not exists public.help_schedules (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  day date not null,
  starts_at time,
  ends_at time,
  participant_id uuid references public.participants(id) on delete set null,
  participant_name text,
  task text not null,
  belongings text,
  note text,
  check (ends_at is null or starts_at is null or ends_at >= starts_at)
);

create table if not exists public.local_transport_schedules (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  day date not null,
  starts_at time,
  ends_at time,
  from_location text,
  to_location text,
  capacity integer check (capacity is null or capacity >= 0),
  participant_ids uuid[] not null default '{}',
  note text
);

create table if not exists public.event_responsibles (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  role_key text not null,
  person_name text,
  contact_note text,
  unique (event_id, role_key)
);

create table if not exists public.event_progress (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  progress_key text not null,
  value jsonb not null default 'null'::jsonb,
  updated_at timestamptz not null default now(),
  unique (event_id, progress_key)
);

create table if not exists public.schedule_notes (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  participant_id uuid references public.participants(id) on delete cascade,
  body text not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.change_requests (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  requester_email text,
  requested_changes jsonb not null,
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  reviewed_at timestamptz,
  reviewer_note text,
  created_at timestamptz not null default now()
);

create table if not exists public.event_delete_backups (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null,
  legacy_event_id text,
  event_name text not null,
  snapshot jsonb not null,
  deleted_at timestamptz not null default now(),
  deleted_by text
);

-- Keep all browser clients away from raw tables. The Edge Function is the only
-- application API and uses a server-side service-role key after checking a
-- short-lived session token and role. Never put the service-role key in HTML.
alter table public.events enable row level security;
alter table public.event_days enable row level security;
alter table public.participants enable row level security;
alter table public.route_options enable row level security;
alter table public.lodging_options enable row level security;
alter table public.transport_assignments enable row level security;
alter table public.lodging_assignments enable row level security;
alter table public.bath_schedules enable row level security;
alter table public.help_schedules enable row level security;
alter table public.local_transport_schedules enable row level security;
alter table public.event_responsibles enable row level security;
alter table public.event_progress enable row level security;
alter table public.schedule_notes enable row level security;
alter table public.change_requests enable row level security;
alter table public.event_delete_backups enable row level security;

revoke all on public.events, public.event_days, public.participants,
  public.route_options, public.lodging_options, public.transport_assignments,
  public.lodging_assignments, public.bath_schedules, public.help_schedules,
  public.local_transport_schedules, public.event_responsibles,
  public.event_progress, public.schedule_notes, public.change_requests,
  public.event_delete_backups from anon, authenticated;

grant all on public.events, public.event_days, public.participants,
  public.route_options, public.lodging_options, public.transport_assignments,
  public.lodging_assignments, public.bath_schedules, public.help_schedules,
  public.local_transport_schedules, public.event_responsibles,
  public.event_progress, public.schedule_notes, public.change_requests,
  public.event_delete_backups to service_role;

-- Event-scoped integrity: a child row cannot reference a participant from
-- another event. Composite unique keys + foreign keys enforce this in SQL.
alter table public.participants add constraint participants_id_event_unique unique (id, event_id);
alter table public.transport_assignments add constraint transport_participant_event_fk
  foreign key (participant_id, event_id) references public.participants(id, event_id) on delete cascade;
alter table public.lodging_assignments add constraint lodging_participant_event_fk
  foreign key (participant_id, event_id) references public.participants(id, event_id) on delete cascade;
alter table public.bath_schedules add constraint bath_participant_event_fk
  foreign key (participant_id, event_id) references public.participants(id, event_id) on delete cascade;
alter table public.help_schedules add constraint help_participant_event_fk
  foreign key (participant_id, event_id) references public.participants(id, event_id) on delete cascade;
alter table public.schedule_notes add constraint notes_participant_event_fk
  foreign key (participant_id, event_id) references public.participants(id, event_id) on delete cascade;
alter table public.change_requests add constraint change_request_participant_event_fk
  foreign key (participant_id, event_id) references public.participants(id, event_id) on delete cascade;

-- Atomic deletion with a complete pre-delete snapshot. Called only by the
-- authenticated server-side API using the service_role key.
create or replace function public.delete_event_with_backup(
  p_event_id uuid,
  p_deleted_by text default 'admin'
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_event public.events%rowtype;
  v_backup_id uuid;
  v_snapshot jsonb;
begin
  select * into v_event
    from public.events
    where id = p_event_id
    for update;

  if not found then
    raise exception 'Event not found';
  end if;

  v_snapshot := jsonb_build_object(
    'event_days', (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from public.event_days x where x.event_id = p_event_id),
    'participants', (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from public.participants x where x.event_id = p_event_id),
    'transport_assignments', (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from public.transport_assignments x where x.event_id = p_event_id),
    'lodging_assignments', (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from public.lodging_assignments x where x.event_id = p_event_id),
    'bath_schedules', (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from public.bath_schedules x where x.event_id = p_event_id),
    'help_schedules', (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from public.help_schedules x where x.event_id = p_event_id),
    'local_transport_schedules', (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from public.local_transport_schedules x where x.event_id = p_event_id),
    'event_responsibles', (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from public.event_responsibles x where x.event_id = p_event_id),
    'event_progress', (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from public.event_progress x where x.event_id = p_event_id),
    'schedule_notes', (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from public.schedule_notes x where x.event_id = p_event_id),
    'change_requests', (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from public.change_requests x where x.event_id = p_event_id)
  );

  insert into public.event_delete_backups(event_id, legacy_event_id, event_name, snapshot, deleted_by)
  values (v_event.id, v_event.legacy_event_id, v_event.name, v_snapshot, p_deleted_by)
  returning id into v_backup_id;

  delete from public.events where id = p_event_id;
  return v_backup_id;
end;
$$;

revoke all on function public.delete_event_with_backup(uuid, text) from public, anon, authenticated;
grant execute on function public.delete_event_with_backup(uuid, text) to service_role;
