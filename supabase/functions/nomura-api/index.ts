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


// Deadline is saved as Japan time ("2027-01-28T23:59"). A date alone means the end of that day; empty means no deadline.
function isPastDeadline(value: unknown, now = Date.now()) {
  const m = String(value ?? "").trim().match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}))?/);
  if (!m) return false;
  return now >= Date.parse(m[1] + "T" + (m[2] || "23:59") + ":00+09:00") + 60000;
}

type Row = Record<string, unknown>;
function buildTimetable(person: Row, helps: Row[], baths: Row[], locals: Row[], teachers: unknown = "") {
      const activity = (person.activity_dates as string[]) || [];
      const lodging = (person.lodging_dates as string[]) || [];
      const timeline: Array<{ date: string; time: string; content: string }> = [];
      const add = (date: string, time: string, content: string) => { if (date) timeline.push({ date, time: time.replace(/^(\d):/, "0$1:"), content }); };
      const shift = (date: string, days: number) => { const d = new Date(date + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
      let routes: Record<string, Record<string, string>> = {};
      try { routes = typeof person.transport_note === "string" ? JSON.parse(person.transport_note) : (person.transport_note as Record<string, Record<string, string>>) || {}; } catch { routes = {}; }
      const order = ["大阪ー松山", "福山ー松山", "松山ー卯之町", "卯之町ー野村"];
      // Dates follow the order of travel: a leg that cannot connect on the same day moves to the previous day (outbound) or the next day (return).
      const mins = (t: string) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
      // Arrival and departure days come from activity days and nights: leaving the morning after a night need not be an activity day.
      const goDays = [...activity, ...lodging].sort();
      const backDays = [...activity, ...lodging.map((d) => shift(d, 1))].sort();
      for (const direction of ["行き", "帰り"]) {
        const out = direction === "行き";
        const base = out ? goDays[0] : backDays[backDays.length - 1];
        const legs = (out ? order : order.slice().reverse()).flatMap((segment) => {
          const label = routes[segment]?.[direction];
          if (!label || label === "利用しない") return [];
          const dep = label.match(/(\d{1,2}:\d{2})発/)?.[1] || "";
          const arrivals = [...label.matchAll(/(翌)?(\d{1,2}:\d{2})着/g)];
          const last = arrivals[arrivals.length - 1];
          const arr = last?.[2] || "";
          const overnight = last && (last[1] || (dep && mins(arr) < mins(dep))) ? 1 : 0;
          // A teacher's car runs on the date entered for that car.
          const car = tteachers(teachers).find((t) => t.join && label.includes(t.means));
          const runs = (car?.segments || []).filter((g: Row) => g.date && String(g.dep).padStart(5, "0") === dep.padStart(5, "0"));
          const fixed = runs.length === 1 ? String(runs[0].date) : "";
          return [{ segment, label, dep, arr, overnight, fixed, date: fixed || base || "" }];
        });
        if (base) {
          // Outbound is dated backwards from the first activity day; return is dated forwards from the last one.
          const chain = out ? legs.slice().reverse() : legs;
          let other: (typeof legs)[number] | null = null;
          for (const leg of chain) {
            if (!leg.dep || !leg.arr) continue;
            if (leg.fixed) { other = leg; continue; }
            if (out) {
              const missed = other && mins(leg.arr) > mins(other.dep) ? 1 : 0;
              leg.date = shift(other ? other.date : base, -leg.overnight - missed);
            } else if (other) {
              const missed = mins(leg.dep) < mins(other.arr) ? 1 : 0;
              leg.date = shift(other.date, other.overnight + missed);
            }
            other = leg;
          }
        }
        for (const leg of legs) add(leg.date, leg.dep, direction + "（" + leg.segment + "）： " + leg.label);
      }
      for (const date of lodging) add(date, "夜", "宿泊" + (person.lodging_note ? "（" + person.lodging_note + "）" : ""));
      const year = goDays[0] ? goDays[0].slice(0, 4) : String(new Date().getFullYear());
      for (const line of String(person.schedule_additions || "").split("\n")) {
        const m = line.trim().match(/^(\d{1,2})\/(\d{1,2})\s+(?:(\d{1,2}:\d{2})(?:\s*[-〜~–]\s*(\d{1,2}:\d{2}))?\s+)?(.+)$/);
        if (m) add(year + "-" + m[1].padStart(2, "0") + "-" + m[2].padStart(2, "0"), m[3] || "", m[5] || m[4] || line.trim());
      }
      const hm = (v: unknown) => String(v || "").slice(0, 5);
      const span = (a: unknown, b: unknown) => hm(a) + (b ? "-" + hm(b) : "");
      for (const h of helps) add(String(h.day), span(h.starts_at, h.ends_at), "お手伝い： " + h.task + (h.belongings ? "（持ち物：" + h.belongings + "）" : ""));
      for (const b of baths) add(String(b.day), span(b.starts_at, b.ends_at), "お風呂： " + (b.location || ""));
      // A plan with chosen riders goes only to them; one without riders goes to everyone present that day.
      const riding = (t: Row) => { const ids = (t.participant_ids as string[]) || []; return ids.length ? ids.includes(String(person.id)) : activity.includes(String(t.day)) || t.day === goDays[0] || t.day === backDays[backDays.length - 1]; };
      for (const t of locals) if (riding(t)) add(String(t.day), span(t.starts_at, t.ends_at), "現地交通（" + (t.transport_mode || "") + "）： " + t.from_location + " → " + t.to_location);
      timeline.sort((x, y) => x.date.localeCompare(y.date) || x.time.localeCompare(y.time));
      return timeline;
}

async function loadPlans(own: string, eventFilter: string) {
  return await Promise.all([
    db("help_schedules?select=participant_id,day,starts_at,ends_at,task,belongings&" + own),
    db("bath_schedules?select=participant_id,day,starts_at,ends_at,location&" + own),
    db("local_transport_schedules?select=day,transport_mode,starts_at,ends_at,from_location,to_location,participant_ids&" + eventFilter),
    db("event_progress?select=value&progress_key=eq.teacherTransport&" + eventFilter),
  ]) as [Row[], Row[], Row[], Row[]];
}

type TLeg={means:string;from:string;dep:string;to:string;arr:string;arrNext:boolean;cost?:string};
const tn=(s:unknown)=>String(s??"").replace(/\s+/g,"");
const tm=(s:unknown):number|null=>{const m=String(s??"").match(/(\d{1,2}):(\d{2})/);return m?+m[1]*60+ +m[2]:null;};
const ta=(s:unknown)=>{const p=tn(s);if(["松山市駅","松山市駅前","JR松山駅","愛大正門","松山空港"].includes(p))return"松山";if(p.includes("卯之町"))return"卯之町";if(p==="野村"||p==="桂川渓谷"||p.includes("桂川"))return"野村";if(p.includes("今治"))return"今治";return p.replace(/駅前$/,"").replace(/駅$/,"");};
function tp(label:unknown):TLeg[]{const out:TLeg[]=[];for(const part of String(label??"").split("＋")){let cost="";const cm=part.match(/（[¥￥]([0-9,]+)）/);if(cm)cost=cm[1];const s=part.trim().replace(/（[^）]*）\s*$/,"").trim();const m=s.match(/^(.+?)\s+(\S+?)\s+(\d{1,2}:\d{2})発\s*→\s*(\S+?)\s+(翌)?(\d{1,2}:\d{2})着$/);if(m)out.push({means:m[1].trim(),from:m[2],dep:m[3],to:m[4],arrNext:!!m[5],arr:m[6],cost});}return out;}
function te(value:unknown){let r:any=value;if(typeof r==="string"){try{r=JSON.parse(r||"{}");}catch{r={};}}const out:any[]=[];if(!r||typeof r!=="object")return out;for(const k of Object.keys(r)){const v=r[k];if(v&&typeof v==="object"){for(const [f,d] of [["go","go"],["back","back"],["行き","go"],["帰り","back"]] as any[])if(v[f])out.push({dir:d,key:k,label:String(v[f]),legs:tp(v[f])});}else if(typeof v==="string"&&v)out.push({dir:k.includes("back")||k.includes("帰り")?"back":"go",key:k,label:v,legs:tp(v)});}return out;}
function tc(legs:TLeg[]){const rest=legs.slice(),out:TLeg[]=[];while(rest.length){let i=-1;if(!out.length){for(let j=0;j<rest.length;j++)if(!rest.some((x,k)=>k!==j&&ta(x.to)===ta(rest[j].from))){i=j;break;}if(i<0)i=0;}else{for(let j=0;j<rest.length;j++)if(ta(rest[j].from)===ta(out[out.length-1].to)){i=j;break;}if(i<0){rest.sort((a,b)=>(tm(a.dep)||0)-(tm(b.dep)||0));i=0;}}out.push(rest.splice(i,1)[0]);}return out;}
function tdates(v:unknown):string[]{return Array.isArray(v)?v.map(String):String(v||"").split(",").map(x=>x.trim()).filter(Boolean);}
function tteachers(v:unknown){let d:any={};try{d=JSON.parse(String(v||"{}"));}catch{}const m:any={kawabata:"川端先生号",tamashiro:"玉城先生号",miyamae:"宮前先生号",matsumura:"愛大バス"};return Object.keys(m).map(key=>({key,means:m[key],join:!!d[key]?.join,segments:Array.isArray(d[key]?.segments)?d[key].segments:[]}));}
function tassigned(regs:any[],means:string,seg:any){let n=0;for(const r of regs){if(r.cancelled)continue;const seen=new Set();for(const e of te(r.routes)){if(seen.has(e.label))continue;seen.add(e.label);for(const l of e.legs)if(tn(l.means)===tn(means)&&ta(l.from)===ta(seg.from)&&ta(l.to)===ta(seg.to)&&l.dep===seg.dep)n++;}}return n;}
async function tcontext(v:unknown){const eventId=await resolveEventId(v);const rows=await db("participants?select=id,name,gender,university,school_year,activity_dates,transport_note,wish_go_time,wish_back_time,status&event_id=eq."+eventId+"&order=created_at.asc") as any[];const regs=rows.map(p=>({id:String(p.id),name:String(p.name||""),gender:p.gender||"",university:p.university||"",grade:p.school_year||"",activityDates:tdates(p.activity_dates),wishGoTime:p.wish_go_time||"",wishBackTime:p.wish_back_time||"",routes:p.transport_note||"{}",cancelled:p.status==="cancelled"}));const ps=await db("event_progress?select=value&event_id=eq."+eventId+"&progress_key=eq.teacherTransport&limit=1") as any[];return{eventId,regs,teachers:tteachers(ps[0]?.value)};}
function tcandidates(regs:any[],teachers:any[]){const best:Record<string,any>={};const active=teachers.filter(t=>t.join);const isTeacher=(m:string)=>/先生号$/.test(m||"")||m==="愛大バス";for(const r of regs){if(r.cancelled||r.grade==="教員")continue;for(const dir of ["go","back"]){const seen=new Set(),legs:any[]=[];for(const e of te(r.routes)){if(e.dir!==dir||seen.has(e.label))continue;seen.add(e.label);legs.push(...e.legs);}legs.sort((a,b)=>(tm(a.dep)||0)-(tm(b.dep)||0));const ordered=legs;for(let i=0;i<ordered.length;i++)for(let j=i;j<Math.min(ordered.length,i+3);j++){const group=ordered.slice(i,j+1);if(group.some(l=>!l.means||l.means==="利用しない"||isTeacher(l.means)))continue;if(group.some((l,k)=>k+1<group.length&&ta(l.to)!==ta(group[k+1].from)))continue;for(const t of active)for(const seg of t.segments){if(ta(group[0].from)!==ta(seg.from)||ta(group[group.length-1].to)!==ta(seg.to))continue;const diff=Math.abs((tm(group[0].dep)||0)-(tm(seg.dep)||0));const wish=String(dir==="go"?r.wishGoTime:r.wishBackTime).slice(0,10);if(!r.activityDates.includes(String(seg.date))&&String(seg.date)!==wish&&diff>120)continue;if(i>0&&ta(ordered[i-1].to)==="松山"&&ta(seg.from)==="松山"){let g=(tm(seg.dep)||0)-((tm(ordered[i-1].arr)||0)+(ordered[i-1].arrNext?1440:0));if(g<0)g+=1440;if(g<45)continue;}if(j+1<ordered.length&&ta(seg.to)==="松山"&&ta(ordered[j+1].from)==="松山"){let g=(tm(ordered[j+1].dep)||0)-((tm(seg.arr)||0)+((tm(seg.arr)||0)<(tm(seg.dep)||0)?1440:0));if(g<0)g+=1440;if(g<45)continue;}const key=r.id+"|"+dir+"|"+i+"|"+j;const c={regId:r.id,name:r.name,dir,legs:group,current:{means:group.map(l=>l.means).join("＋"),from:group[0].from,dep:group[0].dep,to:group[group.length-1].to,arr:group[group.length-1].arr},next:{means:t.means,seg},diff,capacity:Number(seg.capacity)||0,assigned:tassigned(regs,t.means,seg)};if(!best[key]||diff<best[key].diff)best[key]=c;}}}}const list=Object.values(best).sort((a:any,b:any)=>a.diff-b.diff),used:Record<string,number>={};for(const c of list){const s=c.next.seg,k=[c.next.means,s.date,s.from,s.to,s.dep].join("|");used[k]=(used[k]||0)+1;c.remaining=c.capacity-c.assigned;c.selectable=used[k]<=c.remaining;}return list;}
function tlab(means:string,s:any){const next=tm(s.arr)!=null&&tm(s.dep)!=null&&tm(s.arr)!<tm(s.dep)?"翌":"";return means+" "+s.from+" "+s.dep+"発→"+s.to+" "+next+s.arr+"着";}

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
      // ボタンごとに通すパスワードを固定する：野村統括以外はSITE、野村統括はTOUKATSUだけ
      const role = String(args[1] ?? "") === "other"
        ? (supplied === Deno.env.get("SITE_PASSWORD") ? "site" : "")
        : (supplied === Deno.env.get("TOUKATSU_PASSWORD") ? "toukatsu" : "");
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
    if (!session && !["getFormConfig", "getAdminConfig", "getLodgingFacilities", "submitRegistration", "getSchedule"].includes(fn)) return json({ ok: false, error: "ログインの有効期限が切れました。再ログインしてください。" }, 401);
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
      const rows = await db("participants?select=id,name,gender,university,university_other,school_year,activity_dates,lodging_dates,transport_note,free_route,wish_go_time,wish_back_time,schedule_additions,lodging_note,status&event_id=eq." + eventId + "&order=created_at.asc") as Array<Record<string, unknown>>;
      const lodgingRows = await db("lodging_assignments?select=participant_id,stay_date,lodging_option_id,lodging_options(name)&event_id=eq." + eventId) as Array<{ participant_id: string; stay_date: string; lodging_options?: { name?: string } | null }>;
      const [helps, baths, locals, cars] = await loadPlans("event_id=eq." + eventId, "event_id=eq." + eventId);
      return json({ ok: true, result: rows.map(row => {
        const dates = (row.lodging_dates as string[]) || [];
        const assigned = lodgingRows.filter(x => x.participant_id === row.id);
        let routes = "{}";
        try { routes = typeof row.transport_note === "string" ? row.transport_note : JSON.stringify(row.transport_note || {}); } catch { routes = "{}"; }
        return { id: row.id, name: row.name, gender: row.gender, university: row.university === "そのほか" ? row.university_other || "そのほか" : row.university, grade: row.school_year,
          activityDates: (row.activity_dates as string[] || []).join(", "), lodgingNights: dates.join(", "), routes, freeRoute: row.free_route || "", wishGoTime: row.wish_go_time || "", wishBackTime: row.wish_back_time || "",
          additions: row.schedule_additions || "", lodging: assigned.length ? [...new Set(assigned.map(x => x.lodging_options?.name || "").filter(Boolean))].join("、") : row.lodging_note || "",
          timetable: row.status === "cancelled" ? [] : buildTimetable(row, helps.filter(x => x.participant_id === row.id), baths.filter(x => x.participant_id === row.id), locals, cars[0]?.value), cancelled: row.status === "cancelled" };
      }) });
    }
    if (fn === "getSchedule") {
      const participantId = String(args[0] || "");
      if (!/^[0-9a-f-]{36}$/i.test(participantId)) return json({ ok: false, error: "登録情報が見つかりません。" }, 404);
      const rows = await db("participants?select=id,event_id,name,university,university_other,school_year,activity_dates,lodging_dates,transport_note,free_route,schedule_additions,lodging_note&id=eq." + participantId + "&status=eq.active&limit=1") as Array<Record<string, unknown>>;
      if (!rows.length) return json({ ok: false, error: "登録情報が見つかりません。" }, 404);
      const person = rows[0];
      const own = "event_id=eq." + person.event_id + "&participant_id=eq." + participantId;
      const [helps, baths, locals, cars] = await loadPlans(own, "event_id=eq." + person.event_id);
      const timeline = buildTimetable(person, helps, baths, locals, cars[0]?.value);
      return json({ ok: true, result: { name: person.name, university: person.university === "そのほか" ? person.university_other || "そのほか" : person.university, grade: person.school_year, timetable: timeline } });
    }
    if (fn === "cancelRegistration") {
      if (!session || !["site", "admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "ログインしてください。" }, 403);
      const id = String(args[0] || "");
      const eventId = await resolveEventId(args[1]);
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ ok: false, error: "登録情報が見つかりません。" }, 404);
      const people = await db("participants?select=id,event_id&id=eq." + id + "&event_id=eq." + eventId + "&status=eq.active&limit=1") as Array<{ id: string; event_id: string }>;
      if (!people.length) return json({ ok: false, error: "このイベントの有効な参加登録が見つかりません。" }, 404);
      await db("participants?id=eq." + id + "&event_id=eq." + eventId + "&status=eq.active", "PATCH", { status: "cancelled" });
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
      return json({ ok: false, error: "登録情報変更のセルフサービス申請は現在停止中です。管理担当者へ連絡してください。" }, 501);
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
    if (fn === "getHelpSchedules") {
      const eventId = await resolveEventId(args[0]);
      const rows = await db("help_schedules?select=id,event_id,day,starts_at,ends_at,participant_id,participant_name,task,belongings,note&event_id=eq." + eventId + "&order=day.asc,starts_at.asc.nullsfirst,participant_name.asc") as Array<Record<string, unknown>>;
      return json({ ok: true, result: rows });
    }
    if (fn === "addHelpSchedule") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const eventId = await resolveEventId(args[0]);
      const item = (args[1] && typeof args[1] === "object" ? args[1] : {}) as Record<string, unknown>;
      const day = String(item.day || ""), start = String(item.startsAt || ""), end = String(item.endsAt || "");
      const task = String(item.task || "").trim(), belongings = String(item.belongings || "").trim();
      const ids = Array.isArray(item.participantIds) ? [...new Set(item.participantIds.map(String))] : [];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end) || end < start || !task || !ids.length) {
        return json({ ok: false, error: "日付・時間・内容・参加者を確認してください。" }, 400);
      }
      const dayRows = await db("event_days?select=day&event_id=eq." + eventId + "&day=eq." + day + "&day_type=eq.activity&limit=1") as Array<{day:string}>;
      if (!dayRows.length) return json({ ok: false, error: "このイベントの活動日に設定されていません。" }, 400);
      const people = await db("participants?select=id,name&event_id=eq." + eventId + "&status=eq.active&id=in.(" + ids.map(encodeURIComponent).join(",") + ")") as Array<{id:string;name:string}>;
      if (people.length !== ids.length) return json({ ok: false, error: "参加者に別イベントの人、または無効な登録が含まれています。" }, 400);
      await db("help_schedules", "POST", people.map(person => ({ event_id: eventId, day, starts_at: start, ends_at: end, participant_id: person.id, participant_name: person.name, task, belongings: belongings || null })), "return=minimal");
      return json({ ok: true, result: { count: people.length } });
    }
    if (fn === "updateHelpSchedule") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const eventId = await resolveEventId(args[0]), id = String(args[1] || "");
      const item = (args[2] && typeof args[2] === "object" ? args[2] : {}) as Record<string, unknown>;
      const day = String(item.day || ""), start = String(item.startsAt || ""), end = String(item.endsAt || "");
      const task = String(item.task || "").trim(), belongings = String(item.belongings || "").trim(), participantId = String(item.participantId || "");
      if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end) || end < start || !task || !participantId) return json({ ok: false, error: "入力内容を確認してください。" }, 400);
      const dayRows = await db("event_days?select=day&event_id=eq." + eventId + "&day=eq." + day + "&day_type=eq.activity&limit=1") as Array<{day:string}>;
      if (!dayRows.length) return json({ ok: false, error: "このイベントの活動日に設定されていません。" }, 400);
      const people = await db("participants?select=id,name&event_id=eq." + eventId + "&status=eq.active&id=eq." + encodeURIComponent(participantId) + "&limit=1") as Array<{id:string;name:string}>;
      if (!people.length) return json({ ok: false, error: "参加者が見つかりません。" }, 400);
      const exists = await db("help_schedules?select=id&event_id=eq." + eventId + "&id=eq." + encodeURIComponent(id) + "&limit=1") as Array<{id:string}>;
      if (!exists.length) return json({ ok: false, error: "予定が見つかりません。" }, 404);
      await db("help_schedules?id=eq." + encodeURIComponent(id) + "&event_id=eq." + eventId, "PATCH", { day, starts_at: start, ends_at: end, participant_id: participantId, participant_name: people[0].name, task, belongings: belongings || null }, "return=minimal");
      return json({ ok: true, result: true });
    }
    if (fn === "deleteHelpSchedule") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const eventId = await resolveEventId(args[0]), id = String(args[1] || "");
      if (!id) return json({ ok: false, error: "予定IDがありません。" }, 400);
      await db("help_schedules?id=eq." + encodeURIComponent(id) + "&event_id=eq." + eventId, "DELETE");
      return json({ ok: true, result: true });
    }
    if (fn === "getBathSchedules") {
      const eventId = await resolveEventId(args[0]);
      const rows = await db("bath_schedules?select=id,event_id,day,starts_at,ends_at,participant_id,participant_name,location&event_id=eq." + eventId + "&order=day.asc,starts_at.asc.nullsfirst,participant_name.asc") as Array<Record<string, unknown>>;
      return json({ ok: true, result: rows });
    }
    if (fn === "addBathSchedule") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const eventId = await resolveEventId(args[0]);
      const item = (args[1] && typeof args[1] === "object" ? args[1] : {}) as Record<string, unknown>;
      const day = String(item.day || ""), start = String(item.startsAt || ""), end = String(item.endsAt || "");
      const location = String(item.location || "").trim();
      const ids = Array.isArray(item.participantIds) ? [...new Set(item.participantIds.map(String))] : [];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end) || end < start || !location || !ids.length) {
        return json({ ok: false, error: "日付・開始／終了時間・内容・参加者を確認してください。" }, 400);
      }
      const dayRows = await db("event_days?select=day&event_id=eq." + eventId + "&day=eq." + day + "&day_type=eq.activity&limit=1") as Array<{day:string}>;
      if (!dayRows.length) return json({ ok: false, error: "このイベントの活動日に設定されていません。" }, 400);
      const people = await db("participants?select=id,name&event_id=eq." + eventId + "&status=eq.active&id=in.(" + ids.map(encodeURIComponent).join(",") + ")") as Array<{id:string;name:string}>;
      if (people.length !== ids.length) return json({ ok: false, error: "参加者に別イベントの人、または無効な登録が含まれています。" }, 400);
      const payload = people.map(person => ({ event_id: eventId, day, starts_at: start, ends_at: end, participant_id: person.id, participant_name: person.name, location }));
      await db("bath_schedules", "POST", payload, "return=minimal");
      return json({ ok: true, result: { count: payload.length } });
    }
    if (fn === "deleteBathSchedule") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const eventId = await resolveEventId(args[0]), id = String(args[1] || "");
      if (!id) return json({ ok: false, error: "予定IDがありません。" }, 400);
      await db("bath_schedules?id=eq." + encodeURIComponent(id) + "&event_id=eq." + eventId, "DELETE");
      return json({ ok: true, result: true });
    }
    if (fn === "getLocalTransportSchedules") {
      const eventId = await resolveEventId(args[0]);
      const rows = await db("local_transport_schedules?select=id,event_id,day,transport_mode,starts_at,ends_at,from_location,to_location,participant_ids&event_id=eq." + eventId + "&order=day.asc,starts_at.asc.nullsfirst") as Array<Record<string, unknown>>;
      return json({ ok: true, result: rows });
    }
    if (fn === "saveLocalTransportSchedule") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const eventId = await resolveEventId(args[0]);
      const item = (args[1] && typeof args[1] === "object" ? args[1] : {}) as Record<string, unknown>;
      const day = String(item.day || ""), mode = String(item.transportMode || "").trim();
      const from = String(item.fromLocation || "").trim(), to = String(item.toLocation || "").trim();
      const start = String(item.startsAt || ""), end = String(item.endsAt || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !mode || !from || !to || !/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end)) return json({ ok: false, error: "移動日・移動手段・出発場所／時刻・到着場所／時刻をすべて入力してください。" }, 400);
      const dayRows = await db("event_days?select=day&event_id=eq." + eventId + "&day=eq." + day + "&limit=1") as Array<{day:string}>;
      if (!dayRows.length) return json({ ok: false, error: "このイベントに設定されていない日付です。" }, 400);
      const ids = Array.isArray(item.participantIds) ? [...new Set(item.participantIds.map(String))] : [];
      if (ids.some(x => !/^[0-9a-f-]{36}$/i.test(x))) return json({ ok: false, error: "参加者を確認してください。" }, 400);
      if (ids.length) {
        const people = await db("participants?select=id&event_id=eq." + eventId + "&status=eq.active&id=in.(" + ids.join(",") + ")") as Array<{id:string}>;
        if (people.length !== ids.length) return json({ ok: false, error: "参加者に別イベントの人、または無効な登録が含まれています。" }, 400);
      }
      const payload = { event_id: eventId, day, transport_mode: mode, starts_at: start, ends_at: end, from_location: from, to_location: to, capacity: 0, participant_ids: ids };
      const id = String(item.id || "");
      if (id) {
        const exists = await db("local_transport_schedules?select=id&event_id=eq." + eventId + "&id=eq." + encodeURIComponent(id) + "&limit=1") as Array<{id:string}>;
        if (!exists.length) return json({ ok: false, error: "対象の予定が見つかりません。" }, 404);
        await db("local_transport_schedules?id=eq." + encodeURIComponent(id) + "&event_id=eq." + eventId, "PATCH", payload, "return=minimal");
        return json({ ok: true, result: { id, participantCount: ids.length } });
      }
      const inserted = await db("local_transport_schedules?select=id", "POST", payload, "return=representation") as Array<{id:string}>;
      return json({ ok: true, result: { id: inserted[0]?.id || null, participantCount: ids.length } });
    }
    if (fn === "deleteLocalTransportSchedule") {
      if (!["admin", "toukatsu"].includes(session.role)) return json({ ok: false, error: "権限がありません。" }, 403);
      const eventId = await resolveEventId(args[0]), id = String(args[1] || "");
      if (!id) return json({ ok: false, error: "予定IDがありません。" }, 400);
      await db("local_transport_schedules?id=eq." + encodeURIComponent(id) + "&event_id=eq." + eventId, "DELETE");
      return json({ ok: true, result: true });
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
      if (!["admin", "toukatsu"].includes(session?.role)) {
        const saved = await db("event_progress?select=value&event_id=eq." + eventId + "&progress_key=eq.recruitDeadline&limit=1") as Array<{ value: unknown }>;
        if (isPastDeadline(saved[0]?.value)) return json({ ok: false, error: "募集期限を過ぎているため登録できません。管理担当者へ連絡してください。" }, 403);
      }
      const name = String(data?.name || "").trim();
      const activityDates = Array.isArray(data?.activityDates) ? data.activityDates.map(String) : [];
      if (!name || !activityDates.length) return json({ ok: false, error: "名前と活動参加日を確認してください。" }, 400);
      const lodgingDates = Array.isArray(data?.lodgingDates) ? data.lodgingDates.map(String) : [];
      const eventDays = await db("event_days?select=day,day_type&event_id=eq." + eventId) as Array<{ day: string; day_type: string }>;
      const allowed = (type: string) => new Set(eventDays.filter(x => x.day_type === type).map(x => x.day));
      const activityAllowed = allowed("activity"), lodgingAllowed = allowed("lodging");
      if (!activityDates.every(d => activityAllowed.has(d)) || !lodgingDates.every(d => lodgingAllowed.has(d))) return json({ ok: false, error: "選択した日付がこのイベントの候補にありません。画面を再読み込みしてください。" }, 400);
      const routes = data?.routes && typeof data.routes === "object" ? data.routes : {};
      const row = { event_id: eventId, name, email: null, gender: data.gender || null, university: data.university || null,
        university_other: data.otherUniversity || null, school_year: data.grade || null, activity_dates: activityDates,
        lodging_dates: lodgingDates, transport_note: JSON.stringify(routes),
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


    if (fn === "proposeTransportChanges") {
      if (!["admin","toukatsu"].includes(session.role)) return json({ok:false,error:"権限がありません。"},403);
      const c=await tcontext(args[0]); return json({ok:true,result:{candidates:tcandidates(c.regs,c.teachers)}});
    }
    if (fn === "applyTransportChanges") {
      if (!["admin","toukatsu"].includes(session.role)) return json({ok:false,error:"権限がありません。"},403);
      const c=await tcontext(args[0]), fresh=tcandidates(c.regs,c.teachers), reqs=Array.isArray(args[1])?args[1] as any[]:[];
      const selected=reqs.map(q=>fresh.find(x=>x.regId===String(q.regId)&&x.dir===q.dir&&JSON.stringify(x.legs)===JSON.stringify(q.legs)&&x.next.means===q.next?.means&&JSON.stringify(x.next.seg)===JSON.stringify(q.next?.seg))).filter((x:any)=>x&&x.selectable);
      const rows=await db("participants?select=id,transport_note&event_id=eq."+c.eventId) as any[],changed:any[]=[],skipped:any[]=[],batch:Record<string,number>={};
      for(const x of selected){const s=x.next.seg,m=x.next.means,k=[m,s.date,s.from,s.to,s.dep].join("|");if(tassigned(c.regs,m,s)+(batch[k]||0)>=(Number(s.capacity)||0)){skipped.push({name:x.name,reason:"定員超過"});continue;}const row=rows.find(r=>r.id===x.regId);if(!row){skipped.push({name:x.name,reason:"登録が見つかりません"});continue;}let routes:any={};try{routes=typeof row.transport_note==="string"?JSON.parse(row.transport_note||"{}"):row.transport_note||{};}catch{}const group=x.legs||[x.current],newLeg=tlab(m,s);let done=false,inserted=false;const same=(a:TLeg,b:TLeg)=>tn(a.means)===tn(b.means)&&tn(a.from)===tn(b.from)&&tn(a.to)===tn(b.to)&&a.dep===b.dep;const fix=(label:string)=>{const ls=tp(label);if(!ls.some(l=>group.some((g:TLeg)=>same(l,g))))return label;done=true;const out:string[]=[];for(const l of ls){if(group.some((g:TLeg)=>same(l,g))){if(!inserted){out.push(newLeg);inserted=true;}}else out.push(tlab(l.means,l));}return out.length?out.join("＋"):"利用しない";};for(const key of Object.keys(routes)){const v=routes[key];if(v&&typeof v==="object"){for(const d of Object.keys(v))if(v[d])v[d]=fix(String(v[d]));}else if(typeof v==="string")routes[key]=fix(v);}if(!done){skipped.push({name:x.name,reason:"対象区間が見つかりません"});continue;}await db("participants?id=eq."+x.regId+"&event_id=eq."+c.eventId,"PATCH",{transport_note:JSON.stringify(routes)});row.transport_note=JSON.stringify(routes);batch[k]=(batch[k]||0)+1;changed.push({name:x.name,from:group.map((g:TLeg)=>g.means+" "+g.from+" "+g.dep+"→"+g.to+" "+g.arr).join("＋"),to:newLeg});}
      return json({ok:true,result:{changed,skipped}});
    }
    if (fn === "checkTransport") {
      if (!["admin","toukatsu"].includes(session.role)) return json({ok:false,error:"権限がありません。"},403);
      const c=await tcontext(args[0]),errors:string[]=[];const isTeacher=(m:string)=>/先生号$/.test(m||"")||m==="愛大バス";
      for(const r of c.regs){if(r.cancelled)continue;for(const dir of ["go","back"]){const seen=new Set(),legs:TLeg[]=[];for(const e of te(r.routes)){if(e.dir!==dir||seen.has(e.label))continue;seen.add(e.label);legs.push(...e.legs);}const ls=tc(legs);let prevArr:number|null=null,prev:TLeg|null=null,base=0;for(const l of ls){let dep=base+(tm(l.dep)||0);if(prevArr!==null&&dep<prevArr-720)dep+=1440;if(prev&&prevArr!==null){const gap=dep-prevArr,label=dir==="go"?"行き":"帰り";if(gap<0)errors.push(r.name+"：乗り継ぎ時間がマイナスです（"+label+" "+prev.means+" "+prev.from+" "+prev.dep+"→"+prev.to+" "+prev.arr+" の次が "+l.means+" "+l.from+" "+l.dep+"→"+l.to+" "+l.arr+"、"+gap+"分）");const places=["松山市駅","松山市駅前","愛大正門","JR松山駅"];if(ta(prev.to)==="松山"&&ta(l.from)==="松山"&&tn(prev.to)!==tn(l.from)&&places.includes(tn(prev.to))&&places.includes(tn(l.from))&&gap<45)errors.push(r.name+"：松山市駅と愛大正門/JR松山駅間の乗り継ぎが45分未満です（"+label+" "+prev.to+" "+prev.arr+"→"+l.from+" "+l.dep+" "+gap+"分）");if(ta(l.from)==="卯之町"&&!isTeacher(prev.means)&&!isTeacher(l.means)&&gap>=0&&gap<15)errors.push(r.name+"：卯之町での乗り継ぎが15分未満です（"+label+" "+l.from+" "+prev.arr+"→"+l.dep+" "+gap+"分）");}let arr=Math.floor(dep/1440)*1440+(tm(l.arr)||0);if(l.arrNext||arr<dep)arr+=1440;prevArr=arr;prev=l;base=Math.floor(dep/1440)*1440;}}}
      for(const t of c.teachers){if(t.join){for(const s of t.segments){const n=tassigned(c.regs,t.means,s);if(n>(Number(s.capacity)||0))errors.push(t.means+"：定員超過です（"+s.date+" "+s.from+" "+s.dep+"→"+s.to+" "+n+"人/定員"+s.capacity+"人）");}}else for(const r of c.regs){if(r.cancelled)continue;for(const e of te(r.routes))for(const l of e.legs)if(l.means===t.means)errors.push(r.name+"：参加しない先生の"+t.means+"が割り当てられています（"+l.from+" "+l.dep+"→"+l.to+"）");}}
      return json({ok:true,result:{errors}});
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
