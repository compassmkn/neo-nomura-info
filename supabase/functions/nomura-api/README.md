# NEO Nomura API Edge Function

The `nomura-api` Edge Function is deployed to the Supabase project. It deliberately returns
`503 Server setup incomplete` until all application secrets below are configured.

## Required Edge Function secrets

Set these in Supabase Dashboard → Edge Functions → Secrets:

- `SITE_PASSWORD`: shared password for ordinary site access
- `ADMIN_PASSWORD`: admin password
- `TOUKATSU_PASSWORD`: separate 野村統括 password
- `SESSION_SECRET`: a random secret of at least 32 bytes, used to sign 8-hour sessions

Supabase supplies `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` to Edge Functions.
Never copy the service-role key into HTML, GitHub, or a browser.

Do not commit the password values. Do not send them in ChatGPT.

## Current API foundation

- `POST { fn: "health" }`
- `POST { fn: "login", args: [password] }` returns a signed session token and role
- `POST { fn: "getEvents" }` requires a valid session
- `POST { fn: "createEvent", args: [name] }` requires admin/toukatsu
- `POST { fn: "deleteEvent", args: [uuid] }` requires admin/toukatsu and uses the atomic backup RPC

Send the returned session token as `Authorization: Bearer <token>`.

The remaining legacy GAS operations are intentionally not enabled yet. They will be
ported and tested against the normalized event-scoped tables before the frontend is switched.
