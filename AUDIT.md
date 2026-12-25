# 調査・移行メモ（2026-12-26）

## リポジトリとデプロイ

- GitHub repository: `compassmkn/neo-nomura-info`
- Working branch: `fix/event-isolation-and-delete`
- PR #1 remains draft and unmerged.
- GitHub Pages本番サイトはまだ切り替えていない。
- Supabase project: `mgjximezlrioufyfrkdi`
- Edge Function `nomura-api`: ACTIVE, version 16, custom HMAC session authentication.

## データ確認

Connected Supabase database currently contains:

- events: 5
- event_days: 19
- participants: 6
- route_options: 315
- lodging_options: 4
- event_responsibles: 4
- event_progress: 14
- legacy_import_conflicts: 5

Cross-event participant references were checked for transport, lodging, bath, and help assignments; all four mismatch counts were zero.

Unresolved rows are retained in `legacy_import_conflicts`. Duplicate progress keys are not silently merged, and a responsibility row with a blank event ID is not assigned to an event.

## Frontend/API migration completed in this branch

- `index.html`: login, event list, progress reads/writes, event create/delete, event dates, admin config, registrations, managers, lodging facilities, and route candidate operations route to Supabase.
- `register.html`: form configuration and registration submission route to Supabase.
- `schedule.html`: individual schedule reads route to Supabase.
- Cancellation (with registration-email verification), registration updates/deletion, schedule additions, manual lodging assignments, change requests, approval, and per-team acknowledgement are now implemented in the Edge Function and routed from `index.html`.
- Event deletion is admin/toukatsu-only and calls the atomic backup-before-delete database function.
- Legacy GAS remains as a fallback for advanced operations not yet migrated.

## Remaining work

- Migrate transport assignment and automated proposal/apply/check workflows.
- Migrate lodging assignment and automatic allocation.
- Migrate bath/help/local transport schedules and PDF/export operations.
- Review privacy and login abuse controls, add rate limiting, and complete browser-level tests.
- Test event deletion and restore from backup in a dedicated test event.
- Do not merge PR #1 or switch the live site until all critical workflows pass.
