-- Applied migration: participant_registration_fields
-- Fields used by the public registration form.

alter table public.participants
  add column if not exists free_route text,
  add column if not exists wish_go_time text,
  add column if not exists wish_back_time text;
