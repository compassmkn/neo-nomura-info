# Supabase setup (new application backend)

This repository keeps the application UI and deployment in GitHub. Supabase is used only for the database and server-side API runtime. The legacy GAS site remains untouched until the replacement is tested.

## Security model

- Users enter a shared site password; administrators enter a separate administrator password.
- Password hashes and the session-signing secret are configured as Supabase Edge Function secrets, never committed here.
- The browser talks only to an Edge Function. The Supabase service-role key stays server-side.
- Raw database tables have RLS enabled and no grants for `anon` or `authenticated`. The Edge Function must validate every request and apply role checks before using its server-side key.
- Sessions should be short-lived, signed, and include a role. Admin-only actions include editing event setup, assignments, approving changes, and deleting events.
- Participant-facing endpoints must return only the minimum fields needed for that participant. Do not expose the full participant list or contact details to an ordinary visitor.

## Data model

- `events`: event master. `legacy_event_id` retains old IDs for controlled import.
- `event_days`: activity and overnight date choices, scoped to an event.
- `participants`: registrations, scoped to an event.
- `transport_assignments`: staff-managed transport, separate from participant registration.
- `lodging_assignments`, `bath_schedules`, `help_schedules`, `local_transport_schedules`: event-scoped operations.
- `event_responsibles`, `event_progress`, `schedule_notes`, `change_requests`: event-scoped admin workflow.
- `route_options`, `lodging_options`: shared option catalog, not event records.
- `event_delete_backups`: server-side snapshots for deletion recovery.

The schema includes composite foreign keys so a participant from one event cannot accidentally be assigned to another event.

## Apply the migration

1. Create a Supabase project.
2. In its SQL Editor, run `supabase/migrations/0001_initial_schema.sql`.
3. Configure Edge Function secrets only after the API implementation is ready. Never paste secrets into GitHub files or chat.
4. Keep the project URL and public anon key in the site's public configuration; do not expose the service-role key.

## Legacy data migration

Do not import or merge rows automatically yet. The spreadsheet has known anomalies: duplicate progress keys for `event1`, and some responsibility rows with an empty event ID. These need an explicit review. The shared route/lodging option sheets are catalog data and should not be deleted when an event is deleted.

## Event deletion

The migration provides the `delete_event_with_backup(event_id, deleted_by)` database function. It snapshots all event-scoped rows into `event_delete_backups` and deletes the event in one transaction; foreign-key cascades remove its child rows. The shared option catalogs remain. The server API must call this function only after checking the administrator session. The UI must require an explicit confirmation showing the event name and date range.

## Current status

This is the database foundation only. It does not yet replace the existing GAS API or publish a new site. Do not merge or deploy this migration as a production change until the Edge Function, migration tests, and data import validation are complete.
