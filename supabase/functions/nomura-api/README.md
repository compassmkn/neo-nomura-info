# NEO Nomura API Edge Function

The `nomura-api` Edge Function is deployed to the connected Supabase project. It uses custom HMAC-signed 8-hour sessions because the site uses shared passwords rather than individual Supabase Auth accounts.

## Required Edge Function secrets

Set these in Supabase Dashboard → Edge Functions → Secrets:

- `SITE_PASSWORD`: shared password for ordinary site access
- `ADMIN_PASSWORD`: administrator password
- `TOUKATSU_PASSWORD`: separate 野村統括 password
- `SESSION_SECRET`: random secret (at least 32 bytes) used to sign sessions

Supabase supplies `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Never copy the service-role key into HTML, GitHub, or chat.

## Implemented operations

- `health`, `login`
- `getEvents`, `getProgress`
- `getFormConfig`, `getAdminConfig`
- `getRegistrations`, `submitRegistration`, `getSchedule`
- `getManagers`, `saveManager`
- `getLodgingFacilities`, `saveLodgingFacilities`, `setLodging`
- `autoAssignLodging` (deployed in active Edge Function version 28; browser test pending)
- `proposeTransportChanges`, `applyTransportChanges`, `checkTransport` (ported from the final Code.gs implementations and deployed; browser test pending)
- `addHelpSchedule`, `replaceHelpSchedule`
- `saveRouteCandidates`, `saveDates`
- `saveProgressValue`, `saveProgress`
- `deleteRegistration`, `updateRegistration`, `saveScheduleAdditions`
- `getChangeRequests`, `decideChangeRequest`, `ackChangeRequest`
- `createEvent`, `deleteEvent`

Send the returned session token as `Authorization: Bearer <token>` for authenticated operations. `getRegistrations` is restricted to a signed-in site/admin/toukatsu session. Participant registration does not collect or require an email address. Email notifications are out of scope for now. Self-service cancellation requires a signed-in site/admin/toukatsu session; the selected participant must belong to the selected event. Email is not used for cancellation. Self-service change requests remain temporarily disabled until their session-based flow is migrated.

## Frontend boundary

The index page routes the implemented event, configuration, registration-list, manager, facility, route-candidate, date, progress, create, delete, lodging auto-assignment, and transport proposal/application/check operations to Supabase. `register.html` uses Supabase for form configuration and submission. `schedule.html` uses Supabase for individual schedule reads.

The automatic lodging allocator is deployed in active Edge Function version 28. It assigns by stay date, checks each facility's saved availability and capacity, and avoids mixing male/female participants across the base and Tokiwa facility groups. It returns unassigned participants instead of forcing an over-capacity assignment. Browser/API execution tests are still pending.

Other advanced legacy GAS operations still use the old GAS endpoint and are not considered migrated. The live site must not be switched to a full Supabase-only mode until these remaining operations are implemented and tested.
