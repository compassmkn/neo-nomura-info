import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const cors = {
  "Access-Control-Allow-Origin": "https://compassmkn.github.io",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json; charset=utf-8",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: cors });

const enc = new TextEncoder();
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));

async function hmac(payload: string, secret: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(payload))));
}
async function digest(value: string) {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value))));
}
async function makeSession(role: string, secret: string) {
  const payload = b64url(enc.encode(JSON.stringify({ role, exp: Date.now() + 8 * 60 * 60 * 1000 })));
  return payload + "." + await hmac(payload, secret);
}
async function readSession(token: string, secret: string) {
  const [payload, signature] = token.split(".");
  if (!payload || !signature || await hmac(payload, secret) !== signature) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(fromB64url(payload)));
    return data.exp > Date.now() ? data : null;
  } catch { return null; }
}

const tableNames = new Set([
  "events", "event_days", "participants", "route_options", "lodging_options",
  "transport_assignments", "lodging_assignments", "bath_schedules", "help_schedules",
  "local_transport_schedules", "event_responsibles", "event_progress",
  "schedule_notes", "change_requests",
]);

async function db(path: string, method = "GET", body?: unknown, prefer?: string) {
  const base = Deno.env.get("SUPABASE_URL")!;
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const headers: Record<string, string> = { apikey: key, Authorization: "Bearer " + key };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (prefer) headers["Prefer"] = prefer;
  const res = await fetch(base + "/rest/v1/" + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new Error("Database request failed (" + res.status + "): " + JSON.stringify(data));
  return data;
}

async function resolveEventId(value: unknown) {
  const raw = String(value ?? "").trim();
  if (!raw) throw new Error("イベントIDが指定されていません。");
  const filter = /^[0-9a-f-]{36}$/i.test(raw)
    ? "id=eq." + encodeURIComponent(raw)
    : "legacy_event_id=eq." + encodeURIComponent(raw);
  const rows = await db("events?select=id&" + filter + "&limit=1") as Array<{ id: string }>;
  if (!rows.length) throw new Error("イベントが見つかりません。");
  return rows[0].id;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ ok: false, error: "POST only" }, 405);

  const required = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SESSION_SECRET", "SITE_PASSWORD", "ADMIN_PASSWORD", "TOUKATSU_PASSWORD"];
  const missing = required.filter(k => !Deno.env.get(k));
  if (missing.length) return json({ ok: false, error: "Server setup incomplete", missing_secrets: missing }, 503);

  try {
    const body = await req.json();
    const fn = String(body.fn || "");
    const args = Array.isArray(body.args) ? body.args : [];
    const secret = Deno.env.get("SESSION_SECRET")!;

    if (fn === "health") return json({ ok: true, result: { service: "nomura-api", status: "ready" } });

    if (fn === "login") {
      const supplied = String(args[0] ?? "");
      const role = supplied === Deno.env.get("TOUKATSU_PASSWORD") ? "toukatsu"
        : supplied === Deno.env.get("ADMIN_PASSWORD") ? "admin"
        : supplied === Deno.env.get("SITE_PASSWORD") ? "site" : "";
      if (!role) return json({ ok: false, error: "パスワードが違います。" }, 401);
      return json({ ok: true, result: { token: await makeSession(role, secret), role } });
    }

    const auth = req.headers.get("authorization") || "";
    const session = await readSession(auth.replace(/^Bearer\s+/i, ""), secret);

    // Event names are public so the landing page can show the event list before login.
    if (fn === "getEvents") {
      const rows = await db("events?select=id,legacy_event_id,name,starts_on,ends_on,registration_deadline,status&order=starts_on.asc.nullslast");
      return json({ ok: true, result: rows });
    }
    if (fn === "getProgress") {
      const eventId = await resolveEventId(args[0]);
      const rows = await db("event_progress?select=progress_key,value&event_id=eq." + eventId) as Array<{ progress_key: string; value: unknown }>;
      const result: Record<string, unknown> = {};
      const publicKeys = new Set(["activityDatesStateV1", "activityDatesSavedV1", "recruitDeadline"]);
      for (const row of rows) {
        if (session || publicKeys.has(row.progress_key)) result[row.progress_key] = row.value;
      }
      return json({ ok: true, result });
    }
    if (!session) return json({ ok: false, error: "ログインの有効期限が切れました。再ログインしてください。" }, 401);
    if (fn === "saveDates") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const kind = String(args[0] ?? "");
      const dayType = kind === "活動" ? "activity" : kind === "宿泊" ? "lodging" : "";
      if (!dayType) return json({ ok: false, error: "日付区分が不正です。" }, 400);
      const eventId = await resolveEventId(args[3]);
      const dates = Array.isArray(args[1]) ? args[1].map((v: unknown) => String(v)).filter((v: string) => /^\\d{4}-\\d{2}-\\d{2}$/.test(v)) : [];
      await db("event_days?event_id=eq." + eventId + "&day_type=eq." + dayType, "DELETE");
      if (dates.length) await db("event_days", "POST", dates.map((day: string) => ({ event_id: eventId, day, day_type: dayType })), "return=minimal");
      return json({ ok: true, result: { count: dates.length } });
    }
    if (fn === "saveProgressValue" || fn === "saveProgress") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const eventId = await resolveEventId(args[0]);
      const key = String(args[1] ?? "").trim();
      if (!key || key.length > 120) return json({ ok: false, error: "保存キーが不正です。" }, 400);
      const value = args[2] === undefined ? null : args[2];
      await db("event_progress?on_conflict=event_id,progress_key", "POST",
        { event_id: eventId, progress_key: key, value },
        "resolution=merge-duplicates,return=minimal");
      return json({ ok: true, result: true });
    }
    if (fn === "createEvent") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const name = String(args[0] ?? "").trim();
      if (!name) return json({ ok: false, error: "イベント名を入力してください。" }, 400);
      const rows = await db("events?select=*", "POST", { name, status: "draft" }, "return=representation");
      return json({ ok: true, result: rows[0] });
    }
    if (fn === "deleteEvent") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const id = String(args[0] ?? "");
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "イベントIDが不正です。" }, 400);
      const rows = await db("rpc/delete_event_with_backup", "POST", { p_event_id: id, p_deleted_by: session.role });
      return json({ ok: true, result: rows });
    }

    const match = fn.match(/^(get|list|save|update|delete)([A-Z][A-Za-z0-9_]*)$/);
    if (match) {
      const table = match[2].replace(/[A-Z]/g, c => "_" + c.toLowerCase()).replace(/^_/, "");
      if (!tableNames.has(table)) return json({ ok: false, error: "未対応の操作です: " + fn }, 404);
      if (["save", "update", "delete"].includes(match[1]) && !["admin", "toukatsu"].includes(session.role))
        return json({ ok: false, error: "権限がありません。" }, 403);
      return json({ ok: false, error: "この画面機能は次の移植工程で有効化します: " + fn }, 501);
    }

    return json({ ok: false, error: "未対応の操作です: " + fn }, 404);
  } catch (error) {
    return json({ ok: false, error: error instanceof Error ? error.message : "Unknown error" }, 500);
  }
});
