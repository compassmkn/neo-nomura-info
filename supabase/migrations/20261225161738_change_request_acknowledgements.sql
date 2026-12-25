-- Track per-team acknowledgement state for approved change requests.
alter table public.change_requests
  add column if not exists acknowledgements jsonb not null default '{}'::jsonb;
