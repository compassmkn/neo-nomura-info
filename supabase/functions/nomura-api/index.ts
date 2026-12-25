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
      const rows = await db("events?select=id,legacy_event_id,name,starts_on,ends_on,registration_deadline,status&order=starts_on.asc.nullslast") as Array<{ id: string; legacy_event_id: string | null; name: string; starts_on: string | null; ends_on: string | null; registration_deadline: string | null; status: string }>;
      const result = await Promise.all(rows.map(async event => {
        const days = await db("event_days?select=day&event_id=eq." + event.id + "&day_type=eq.activity&order=day.asc&limit=1") as Array<{ day: string }>;
        const deadline = await db("event_progress?select=value&event_id=eq." + event.id + "&progress_key=eq.recruitDeadline&limit=1") as Array<{ value: unknown }>;
        return { id: event.id, legacyId: event.legacy_event_id, name: event.name,
          firstActivityDate: days[0]?.day || event.starts_on,
          recruitDeadline: deadline.length ? deadline[0].value : event.registration_deadline,
          startsOn: event.starts_on, endsOn: event.ends_on, status: event.status };
      }));
      return json({ ok: true, result });
    }
    if (fn === "getProgress") {
      const eventId = await resolveEventId(args[0]);
      const rows = await db("event_progress?select=progress_key,value&event_id=eq." + eventId) as Array<{ progress_key: string; value: unknown }>;
      const result: Record<string, unknown> = {};
      const publicKeys = new Set(["activityDatesStateV1", "activityDatesSavedV1", "recruitDeadline"]);
      for (const row of rows) {
        if ((session && ["admin", "toukatsu"].includes(session.role)) || publicKeys.has(row.progress_key)) result[row.progress_key] = row.value;
      }
      return json({ ok: true, result });
    }
    if (!session && !["getFormConfig", "getAdminConfig", "getRegistrations", "getLodgingFacilities", "submitRegistration", "getSchedule", "cancelRegistration", "submitChangeRequest"].includes(fn)) return json({ ok: false, error: "ログインの有効期限が切れました。再ログインしてください。" }, 401);
    if (fn === "getFormConfig" || fn === "getAdminConfig") {
      const eventId = await resolveEventId(args[0]);
      const days = await db("event_days?select=day,day_type&event_id=eq." + eventId + "&order=day.asc") as Array<{ day: string; day_type: string }>;
      const routeRows = await db("route_options?select=university,segment,direction,option_text&active=eq.true&order=sort_order.asc,option_text.asc") as Array<{ university: string; segment: string; direction: string; option_text: string }>;
      const universities = ["大阪大学", "愛媛大学", "福山市立大学", "そのほか"];
      const segments: Record<string, string[][]> = {};
      const routeCandidates: Record<string, Record<string, Record<string, string[]>>> = {};
      for (const row of routeRows) {
        if (!segments[row.university]) segments[row.university] = [];
        const pair = row.segment.split("ー");
        if (pair.length === 2 && !segments[row.university].some(x => x[0] === pair[0] && x[1] === pair[1])) segments[row.university].push(pair);
        routeCandidates[row.university] ||= {};
        routeCandidates[row.university][row.segment] ||= { "行き": [], "帰り": [] };
        routeCandidates[row.university][row.segment][row.direction] ||= [];
        routeCandidates[row.university][row.segment][row.direction].push(row.option_text);
      }
      const deadlineRows = await db("event_progress?select=value&event_id=eq." + eventId + "&progress_key=eq.recruitDeadline&limit=1") as Array<{ value: unknown }>;
      return json({ ok: true, result: {
        universities, genders: ["男性", "女性", "その他", "回答しない"],
        grades: ["B1", "B2", "B3", "B4", "M1", "M2", "教員"],
        activityDates: days.filter(x => x.day_type === "activity").map(x => x.day),
        lodgingDates: days.filter(x => x.day_type === "lodging").map(x => x.day),
        segments, routeCandidates, recruitDeadline: deadlineRows.length ? deadlineRows[0].value : ""
      } });
    }
    if (fn === "getRegistrations") {
      const eventId = await resolveEventId(args[0]);
      const rows = await db("participants?select=id,name,gender,university,university_other,school_year,activity_dates,lodging_dates,transport_note,free_route,schedule_additions,lodging_note,status&event_id=eq." + eventId + "&order=created_at.asc") as Array<Record<string, unknown>>;
      const lodgingRows = await db("lodging_assignments?select=participant_id,stay_date,lodging_option_id,lodging_options(name)&event_id=eq." + eventId) as Array<{ participant_id: string; stay_date: string; lodging_options?: { name?: string } | null }>;
      return json({ ok: true, result: rows.map(row => {
        const dates = (row.lodging_dates as string[]) || [];
        const assigned = lodgingRows.filter(x => x.participant_id === row.id);
        let routes = "{}";
        try { routes = typeof row.transport_note === "string" ? row.transport_note : JSON.stringify(row.transport_note || {}); } catch { routes = "{}"; }
        return { id: row.id, name: row.name, gender: row.gender, university: row.university === "そのほか" ? row.university_other || "そのほか" : row.university, grade: row.school_year,
          activityDates: (row.activity_dates as string[] || []).join(", "), lodgingNights: dates.join(", "), routes, freeRoute: row.free_route || "",
          additions: row.schedule_additions || "", lodging: assigned.length ? [...new Set(assigned.map(x => x.lodging_options?.name || "").filter(Boolean))].join("、") : row.lodging_note || "",
          timetable: [], cancelled: row.status === "cancelled" };
      }) });
    }
    if (fn === "getSchedule") {
      const participantId = String(args[0] || "");
      if (!/^[0-9a-f-]{36}$/i.test(participantId)) return json({ ok: false, error: "登録情報が見つかりません。" }, 404);
      const rows = await db("participants?select=id,name,university,university_other,school_year,activity_dates,lodging_dates,transport_note,free_route,schedule_additions,lodging_note&id=eq." + participantId + "&limit=1") as Array<Record<string, unknown>>;
      if (!rows.length) return json({ ok: false, error: "登録情報が見つかりません。" }, 404);
      const person = rows[0];
      const activity = (person.activity_dates as string[]) || [];
      const lodging = (person.lodging_dates as string[]) || [];
      const timeline: Array<{ date: string; time: string; content: string }> = [];
      const add = (date: string, time: string, content: string) => { if (date) timeline.push({ date, time, content }); };
      const shift = (date: string, days: number) => { const d = new Date(date + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
      let routes: Record<string, Record<string, string>> = {};
      try { routes = typeof person.transport_note === "string" ? JSON.parse(person.transport_note) : (person.transport_note as Record<string, Record<string, string>>) || {}; } catch { routes = {}; }
      const order = ["大阪ー松山", "福山ー松山", "松山ー卯之町", "卯之町ー野村"];
      for (const direction of ["行き", "帰り"]) {
        const base = direction === "行き" ? activity[0] : activity[activity.length - 1];
        const segments = direction === "行き" ? order : order.slice().reverse();
        for (const segment of segments) {
          const label = routes[segment]?.[direction];
          if (!label || label === "利用しない") continue;
          const match = label.match(/(\d{1,2}:\d{2})発/);
          let date = base || "";
          if (direction === "行き" && /翌\d{1,2}:\d{2}着/.test(label)) date = shift(date, -1);
          add(date, match ? match[1] : "", direction + "（" + segment + "）： " + label);
        }
      }
      for (const date of lodging) add(date, "夜", "宿泊" + (person.lodging_note ? "（" + person.lodging_note + "）" : ""));
      const year = activity[0] ? activity[0].slice(0, 4) : String(new Date().getFullYear());
      for (const line of String(person.schedule_additions || "").split("\n")) {
        const m = line.trim().match(/^(\d{1,2})\/(\d{1,2})\s+(?:(\d{1,2}:\d{2})(?:\s*[-〜~–]\s*(\d{1,2}:\d{2}))?\s+)?(.+)$/);
        if (m) add(year + "-" + m[1].padStart(2, "0") + "-" + m[2].padStart(2, "0"), m[3] || "", m[5] || m[4] || line.trim());
      }
      timeline.sort((x, y) => x.date.localeCompare(y.date) || x.time.localeCompare(y.time));
      return json({ ok: true, result: { name: person.name, university: person.university === "そのほか" ? person.university_other || "そのほか" : person.university, grade: person.school_year, timetable: timeline } });
    }
    if (fn === "cancelRegistration") {
      const id = String(args[0] || "");
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "登録情報が見つかりません。" }, 404);
      const email = String(args[1] || "").trim().toLowerCase();
      const people = await db("participants?select=id,email&id=eq." + id + "&status=eq.active&limit=1") as Array<{ id: string; email: string | null }>;
      if (!people.length || !people[0].email || people[0].email.toLowerCase() !== email) return json({ ok: false, error: "登録時のメールアドレスが一致しません。" }, 403);
      await db("participants?id=eq." + id + "&status=eq.active", "PATCH", { status: "cancelled" });
      return json({ ok: true, result: true });
    }
    if (fn === "deleteRegistration") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const id = String(args[0] || "");
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "登録IDが不正です。" }, 400);
      const rows = await db("participants?id=eq." + id + "&select=id,name", "DELETE", undefined, "return=representation") as Array<{ id: string; name: string }>;
      return json({ ok: true, result: rows[0] || { id } });
    }
    if (fn === "updateRegistration") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const id = String(args[0] || "");
      const data = (args[1] || {}) as Record<string, unknown>;
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "登録IDが不正です。" }, 400);
      const patch: Record<string, unknown> = {};
      for (const [key, column] of [["name", "name"], ["email", "email"], ["gender", "gender"], ["grade", "school_year"], ["wishGoTime", "wish_go_time"], ["wishBackTime", "wish_back_time"], ["freeRoute", "free_route"]] as Array<[string, string]>) {
        if (data[key] !== undefined) patch[column] = data[key];
      }
      if (data.university !== undefined) {
        patch.university = data.university;
        patch.university_other = data.university === "そのほか" ? data.universityOther || null : null;
      }
      if (Array.isArray(data.activityDates)) patch.activity_dates = data.activityDates;
      if (Array.isArray(data.lodgingDates)) patch.lodging_dates = data.lodgingDates;
      if (data.routes !== undefined) patch.transport_note = JSON.stringify(data.routes || {});
      await db("participants?id=eq." + id, "PATCH", patch);
      return json({ ok: true, result: true });
    }
    if (fn === "saveScheduleAdditions") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const id = String(args[0] || "");
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "登録IDが不正です。" }, 400);
      await db("participants?id=eq." + id, "PATCH", { schedule_additions: String(args[1] || "") });
      return json({ ok: true, result: true });
    }
    if (fn === "submitChangeRequest") {
      const eventId = await resolveEventId(args[0]);
      const participantId = String(args[1] || "");
      const requesterEmail = String(args[2] || "").trim().toLowerCase();
      const changes = args[3] && typeof args[3] === "object" ? args[3] : {};
      const people = await db("participants?select=id,email,event_id&event_id=eq." + eventId + "&id=eq." + participantId + "&limit=1") as Array<{ id: string; email: string | null; event_id: string }>;
      if (!people.length || !people[0].email || people[0].email.toLowerCase() !== requesterEmail) return json({ ok: false, error: "登録時のメールアドレスを確認できません。" }, 403);
      await db("change_requests", "POST", { event_id: eventId, participant_id: participantId, requester_email: requesterEmail, requested_changes: changes, status: "pending" }, "return=minimal");
      return json({ ok: true, result: true });
    }
    if (fn === "getChangeRequests") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const eventId = await resolveEventId(args[0]);
      const requests = await db("change_requests?select=id,participant_id,requester_email,requested_changes,status,created_at,reviewed_at,reviewer_note,acknowledgements&event_id=eq." + eventId + "&order=created_at.desc") as Array<Record<string, unknown>>;
      const people = await db("participants?select=id,name&event_id=eq." + eventId) as Array<{ id: string; name: string }>;
      const names = new Map(people.map(x => [x.id, x.name]));
      return json({ ok: true, result: requests.map(x => ({
        id: x.id, regId: x.participant_id, name: names.get(String(x.participant_id)) || "（登録者不明）",
        status: x.status === "pending" ? "申請中" : x.status === "approved" ? "承認" : "不承認",
        createdAt: x.created_at, changes: x.requested_changes || {}, ack: x.acknowledgements || {}
      })) });
    }
    if (fn === "decideChangeRequest") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const requestId = String(args[0] || "");
      const approved = args[1] === true;
      const requests = await db("change_requests?select=id,event_id,participant_id,requested_changes,status&id=eq." + requestId + "&limit=1") as Array<Record<string, unknown>>;
      if (!requests.length || requests[0].status !== "pending") return json({ ok: false, error: "申請が見つからないか、すでに処理済みです。" }, 404);
      if (approved) {
        const c = (requests[0].requested_changes || {}) as Record<string, unknown>;
        const patch: Record<string, unknown> = {};
        if (c.email !== undefined) patch.email = c.email;
        if (c.gender !== undefined) patch.gender = c.gender;
        if (c.grade !== undefined) patch.school_year = c.grade;
        if (c.university !== undefined) {
          patch.university = c.university;
          patch.university_other = c.university === "そのほか" ? c.universityOther || null : null;
        }
        if (Array.isArray(c.activityDates)) patch.activity_dates = c.activityDates;
        if (Array.isArray(c.lodgingDates)) patch.lodging_dates = c.lodgingDates;
        if (c.freeRoute !== undefined) patch.free_route = c.freeRoute;
        if (c.note !== undefined) patch.other_note = c.note;
        await db("participants?id=eq." + requests[0].participant_id + "&event_id=eq." + requests[0].event_id, "PATCH", patch);
      }
      await db("change_requests?id=eq." + requestId, "PATCH", { status: approved ? "approved" : "rejected", reviewed_at: new Date().toISOString() });
      return json({ ok: true, result: true });
    }
    if (fn === "ackChangeRequest") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const requestId = String(args[0] || "");
      const bureau = String(args[1] || "");
      if (!["participants", "lodging", "transport", "bath", "help", "localTransport"].includes(bureau)) return json({ ok: false, error: "担当区分が不正です。" }, 400);
      const rows = await db("change_requests?select=id,acknowledgements&id=eq." + requestId + "&limit=1") as Array<{ id: string; acknowledgements: Record<string, boolean> | null }>;
      if (!rows.length) return json({ ok: false, error: "申請が見つかりません。" }, 404);
      const ack = { ...(rows[0].acknowledgements || {}), [bureau]: true };
      await db("change_requests?id=eq." + requestId, "PATCH", { acknowledgements: ack });
      return json({ ok: true, result: true });
    }
    if (fn === "setLodging") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const participantId = String(args[0] || "");
      const facilityName = String(args[1] || "").trim();
      const people = await db("participants?select=id,event_id,lodging_dates&id=eq." + participantId + "&limit=1") as Array<{ id: string; event_id: string; lodging_dates: string[] }>;
      if (!people.length) return json({ ok: false, error: "登録者が見つかりません。" }, 404);
      const person = people[0];
      let lodgingOptionId = "";
      if (facilityName) {
        const options = await db("lodging_options?select=id&name=eq." + encodeURIComponent(facilityName) + "&active=eq.true&limit=1") as Array<{ id: string }>;
        if (!options.length) return json({ ok: false, error: "宿泊先が見つかりません。" }, 404);
        lodgingOptionId = options[0].id;
      }
      await db("lodging_assignments?participant_id=eq." + participantId + "&event_id=eq." + person.event_id, "DELETE");
      if (lodgingOptionId) {
        const dates = person.lodging_dates || [];
        if (dates.length) await db("lodging_assignments", "POST", dates.map(stay_date => ({
          event_id: person.event_id, participant_id: participantId, lodging_option_id: lodgingOptionId, stay_date
        })), "return=minimal");
      }
      return json({ ok: true, result: true });
    }
    if (fn === "addHelpSchedule" || fn === "replaceHelpSchedule") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const replace = fn === "replaceHelpSchedule";
      const oldLine = replace ? String(args[0] || "").trim() : "";
      const offset = replace ? 1 : 0;
      const date = String(args[offset] || "");
      const start = String(args[offset + 1] || "");
      const end = String(args[offset + 2] || "");
      const content = String(args[offset + 3] || "").trim();
      const ids = Array.isArray(args[offset + 4]) ? (args[offset + 4] as unknown[]).map(String) : [];
      const dateMatch = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!dateMatch || !content || !ids.length) return json({ ok: false, error: "日付・内容・対象者を確認してください。" }, 400);
      const md = Number(dateMatch[2]) + "/" + Number(dateMatch[3]);
      const time = start ? start + (end ? "-" + end : "") + " " : "";
      const newLine = md + (time ? " " + time.trim() : "") + " " + content;
      let count = 0;
      for (const id of ids) {
        const rows = await db("participants?select=id,event_id,schedule_additions&id=eq." + id + "&limit=1") as Array<{ id: string; event_id: string; schedule_additions: string | null }>;
        if (!rows.length) continue;
        const lines = String(rows[0].schedule_additions || "").split("\n").map(x => x.trim()).filter(Boolean);
        const kept = replace ? lines.filter(x => x !== oldLine) : lines;
        kept.push(newLine);
        await db("participants?id=eq." + id + "&event_id=eq." + rows[0].event_id, "PATCH", { schedule_additions: kept.join("\n") });
        count++;
      }
      return json({ ok: true, result: { count, line: newLine } });
    }
    if (fn === "autoAssignLodging") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const eventId = await resolveEventId(args[1] || args[0]);
      const people = await db("participants?select=id,name,gender,lodging_dates&event_id=eq." + eventId + "&status=eq.active&order=created_at.asc") as Array<{ id: string; name: string; gender: string | null; lodging_dates: string[] | null }>;
      const facilities = await db("lodging_options?select=id,name,capacity&active=eq.true&order=sort_order.asc,name.asc") as Array<{ id: string; name: string; capacity: number | null }>;
      const progress = await db("event_progress?select=progress_key,value&event_id=eq." + eventId) as Array<{ progress_key: string; value: unknown }>;
      const progressMap: Record<string, unknown> = {};
      for (const row of progress) progressMap[row.progress_key] = row.value;
      const activeOn = (f: { name: string }, day: string) => {
        const v = progressMap["avail_" + f.name];
        if (v === "使えない") return false;
        if (typeof v === "string" && v.trim()) return v.split(",").map(x => x.trim()).includes(day);
        return true;
      };
      const cap = (f: { capacity: number | null }) => f.capacity && f.capacity > 0 ? f.capacity : Number.MAX_SAFE_INTEGER;
      const base = facilities.filter(f => f.name === "拠点");
      const tokiwa = facilities.filter(f => f.name === "ときわ本宅" || f.name === "ときわ2階");
      const extras = facilities.filter(f => !["拠点", "ときわ本宅", "ときわ2階"].includes(f.name));
      const assignedRows: Array<{ event_id: string; participant_id: string; lodging_option_id: string; stay_date: string }> = [];
      const assignedView: Array<{ facility: string; name: string; gender: string }> = [];
      const unassigned = new Set<string>();
      const dates = [...new Set(people.flatMap(p => p.lodging_dates || []))].sort();
      for (const day of dates) {
        const dayPeople = people.filter(p => (p.lodging_dates || []).includes(day));
        const genders = [...new Set(dayPeople.map(p => p.gender || "未回答"))];
        if (genders.length > 2) {
          for (const p of dayPeople) unassigned.add(p.name);
          continue;
        }
        const availableBase = [...base, ...extras].filter(f => activeOn(f, day));
        const availableTokiwa = tokiwa.filter(f => activeOn(f, day));
        const allocate = (members: typeof dayPeople, places: typeof facilities) => {
          const result: Array<{ p: typeof dayPeople[number]; f: typeof facilities[number] }> = [];
          let left = members.slice();
          for (const f of places) {
            const room = cap(f);
            const take = left.splice(0, Math.min(left.length, room));
            for (const p of take) result.push({ p, f });
          }
          return { result, left };
        };
        let best: { result: Array<{ p: typeof dayPeople[number]; f: typeof facilities[number] }>; left: typeof dayPeople } | null = null;
        if (genders.length <= 1) {
          const places = [...availableBase, ...availableTokiwa];
          const a = allocate(dayPeople, places);
          best = { result: a.result, left: a.left };
        } else {
          const groups = genders.map(g => dayPeople.filter(p => (p.gender || "未回答") === g));
          const candidates = [
            [allocate(groups[0], availableBase), allocate(groups[1], availableTokiwa)],
            [allocate(groups[1], availableBase), allocate(groups[0], availableTokiwa)]
          ];
          candidates.sort((x, y) => (x[0].left.length + x[1].left.length) - (y[0].left.length + y[1].left.length));
          const chosen = candidates[0];
          best = { result: [...chosen[0].result, ...chosen[1].result], left: [...chosen[0].left, ...chosen[1].left] };
        }
        for (const item of best.result) {
          assignedRows.push({ event_id: eventId, participant_id: item.p.id, lodging_option_id: item.f.id, stay_date: day });
          assignedView.push({ facility: item.f.name, name: item.p.name, gender: item.p.gender || "未回答" });
        }
        for (const p of best.left) unassigned.add(p.name);
      }
      await db("lodging_assignments?event_id=eq." + eventId, "DELETE");
      if (assignedRows.length) {
        await db("lodging_assignments", "POST", assignedRows, "return=minimal");
      }
      const uniqueView = [...new Map(assignedView.map(x => [x.name + "|" + x.facility, x])).values()];
      return json({ ok: true, result: { assigned: uniqueView, unassigned: [...unassigned] } });
    }
    if (fn === "getManagers") {
      const eventId = await resolveEventId(args[0]);
      const rows = await db("event_responsibles?select=role_key,person_name&event_id=eq." + eventId) as Array<{ role_key: string; person_name: string | null }>;
      const result: Record<string, string> = {};
      for (const row of rows) result[row.role_key] = row.person_name || "";
      return json({ ok: true, result });
    }
    if (fn === "getLodgingFacilities") {
      const rows = await db("lodging_options?select=name,capacity&active=eq.true&order=sort_order.asc,name.asc");
      return json({ ok: true, result: rows });
    }
    if (fn === "submitRegistration") {
      const data = args[0] as Record<string, unknown>;
      const eventId = await resolveEventId(data?.eventId);
      const name = String(data?.name || "").trim();
      const email = String(data?.email || "").trim();
      const activityDates = Array.isArray(data?.activityDates) ? data.activityDates.map(String) : [];
      if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !activityDates.length) return json({ ok: false, error: "入力内容を確認してください。" }, 400);
      const routes = data?.routes && typeof data.routes === "object" ? data.routes : {};
      const row = { event_id: eventId, name, email, gender: data.gender || null, university: data.university || null,
        university_other: data.otherUniversity || null, school_year: data.grade || null, activity_dates: activityDates,
        lodging_dates: Array.isArray(data.lodgingDates) ? data.lodgingDates.map(String) : [], transport_note: JSON.stringify(routes),
        free_route: data.freeRoute || null, wish_go_time: data.wishGoTime || null, wish_back_time: data.wishBackTime || null, status: "active" };
      const inserted = await db("participants?select=id", "POST", row, "return=representation") as Array<{ id: string }>;
      return json({ ok: true, result: { id: inserted[0]?.id || null } });
    }
    if (fn === "saveManager") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const eventId = await resolveEventId(args[0]);
      const roleKey = String(args[1] || "");
      if (!["lodging", "transport", "help", "bath", "localTransport"].includes(roleKey)) return json({ ok: false, error: "担当区分が不正です。" }, 400);
      await db("event_responsibles?on_conflict=event_id,role_key", "POST", { event_id: eventId, role_key: roleKey, person_name: String(args[2] || "") }, "resolution=merge-duplicates,return=minimal");
      return json({ ok: true, result: true });
    }
    if (fn === "saveLodgingFacilities") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const list = Array.isArray(args[0]) ? args[0] as Array<{ name: string; capacity: number }> : [];
      const existing = await db("lodging_options?select=name") as Array<{ name: string }>;
      const names = list.map(x => String(x.name || "").trim()).filter(Boolean);
      for (const old of existing) if (!names.includes(old.name)) await db("lodging_options?name=eq." + encodeURIComponent(old.name), "PATCH", { active: false });
      if (list.length) await db("lodging_options?on_conflict=name", "POST", list.filter(x => String(x.name || "").trim()).map((x, i) => ({ name: String(x.name).trim(), capacity: Math.max(0, Number(x.capacity) || 0), active: true, sort_order: i })), "resolution=merge-duplicates,return=minimal");
      return json({ ok: true, result: { count: names.length } });
    }
    if (fn === "saveRouteCandidates") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const university = String(args[0] || ""), segment = String(args[1] || ""), direction = String(args[2] || "");
      if (!["行き", "帰り"].includes(direction)) return json({ ok: false, error: "方向が不正です。" }, 400);
      const candidates = Array.isArray(args[3]) ? args[3].map((x: unknown) => String(x).trim()).filter(Boolean) : [];
      await db("route_options?university=eq." + encodeURIComponent(university) + "&segment=eq." + encodeURIComponent(segment) + "&direction=eq." + encodeURIComponent(direction), "PATCH", { active: false });
      if (candidates.length) await db("route_options?on_conflict=university,segment,direction,option_text", "POST", candidates.map((option_text: string, i: number) => ({ university, segment, direction, option_text, sort_order: i, active: true })), "resolution=merge-duplicates,return=minimal");
      return json({ ok: true, result: { count: candidates.length } });
    }
    if (fn === "saveDates") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const kind = String(args[0] ?? "");
      const dayType = kind === "活動" ? "activity" : kind === "宿泊" ? "lodging" : "";
      if (!dayType) return json({ ok: false, error: "日付区分が不正です。" }, 400);
      const eventId = await resolveEventId(args[3]);
      const dates = Array.isArray(args[1]) ? args[1].map((v: unknown) => String(v)).filter((v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v)) : [];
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
