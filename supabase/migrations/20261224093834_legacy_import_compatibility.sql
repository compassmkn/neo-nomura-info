-- Applied migration: legacy_import_compatibility
-- Keeps the workbook identifiers and values available without guessing conflicts.

alter table public.participants
  add column if not exists legacy_participant_id text,
  add column if not exists schedule_additions text,
  add column if not exists lodging_note text;

create unique index if not exists participants_event_legacy_id_uidx
  on public.participants(event_id, legacy_participant_id)
  where legacy_participant_id is not null;

alter table public.route_options
  add column if not exists direction text not null default 'both';

alter table public.route_options
  drop constraint if exists route_options_university_segment_option_text_key;

create unique index if not exists route_options_scope_uidx
  on public.route_options(university, segment, direction, option_text);

alter table public.transport_assignments
  add column if not exists segment_key text not null default 'main';

alter table public.transport_assignments
  drop constraint if exists transport_assignments_event_id_participant_id_direction_key;

create unique index if not exists transport_assignments_scope_uidx
  on public.transport_assignments(event_id, participant_id, segment_key, direction);

create table if not exists public.legacy_import_conflicts (
  id uuid primary key default gen_random_uuid(),
  source_sheet text not null,
  source_row integer not null,
  legacy_event_id text,
  conflict_key text,
  raw_values jsonb not null,
  reason text not null,
  imported_at timestamptz not null default now()
);

alter table public.legacy_import_conflicts enable row level security;
revoke all on public.legacy_import_conflicts from anon, authenticated;
grant all on public.legacy_import_conflicts to service_role;
