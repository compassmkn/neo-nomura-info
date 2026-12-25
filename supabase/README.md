# Supabase setup and migration status

GitHub hosts the static UI. Supabase provides the database and server-side API. The production GitHub Pages site is not switched to a full Supabase-only backend yet; unsupported legacy operations still fall back to GAS.

## Security model

- Shared site, administrator, and 野村統括 passwords are stored only as Edge Function secrets.
- The browser calls the Edge Function; the service-role key stays server-side.
- All application tables have RLS enabled, and raw table access is revoked from `anon` and `authenticated`. The Edge Function uses its server-side service role after checking signed sessions and role permissions.
- Public endpoints are limited to event list metadata, registration configuration/submission, public-facing participant list fields used by existing cancellation/change screens, and individual schedules by unguessable participant UUID. They do not return participant email addresses. Public cancellation requires the registration email to match.
- Admin/toukatsu-only operations include event creation/deletion, date and progress updates, route/facility configuration, and responsibility changes.

## Data model

- `events`, `event_days`, `participants`: event-scoped master data.
- `transport_assignments`, `lodging_assignments`, `bath_schedules`, `help_schedules`, `local_transport_schedules`: event operations.
- `event_responsibles`, `event_progress`, `schedule_notes`, `change_requests`: event-scoped admin workflow.
- `route_options`, `lodging_options`: shared catalogs; not deleted with an event.
- `event_delete_backups`: snapshots captured before event deletion.
- `legacy_import_conflicts`: source rows held for manual review instead of guessing.

Composite foreign keys prevent child records from referencing participants in another event.

## Applied migrations

The three migrations below are already recorded in the connected Supabase project. Do not apply them again manually.

1. `20261224092159_initial_event_scoped_schema.sql`
2. `20261224093834_legacy_import_compatibility.sql`
3. `20261225160438_participant_registration_fields.sql`
4. `20261225161738_change_request_acknowledgements.sql`

For a fresh project, apply them in timestamp order with the Supabase CLI after reviewing the target project.

## Legacy data status

The workbook data is present in Supabase:

- 5 events
- 19 event-day candidates
- 6 participants
- 315 route options
- 4 lodging options
- 4 event responsible records
- 14 progress records
- 5 unresolved import conflicts

Duplicate progress keys and responsibility rows with a blank event ID remain in `legacy_import_conflicts`; no value was selected or assigned by guesswork.

## Event deletion

The admin-only UI confirms the event name before calling `delete_event_with_backup`. The database function snapshots event-scoped rows into `event_delete_backups` and deletes the event atomically. Shared route/lodging catalogs are retained.

## Current migration boundary

The Edge Function currently supports event list/configuration, registration submission/reads/edits/cancellation, individual schedules and schedule additions, manual lodging assignments, change requests and acknowledgements, progress/date updates, route/facility catalog updates, responsibility updates, event creation, and backed-up event deletion. Several advanced operations (transport assignment, lodging assignment, change-request approval, bath/help/local-transport editing, PDF generation, and password changes) are not yet migrated. The index page retains GAS fallback for those calls.

Do not merge the pull request or switch the live site until end-to-end tests cover login roles, registration, event isolation, all critical admin workflows, and deletion recovery.
