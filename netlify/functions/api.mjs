// API de Monasfit Equipos (Netlify Functions + Netlify Blobs)
// Variables de entorno en Netlify:
//   ADMIN_PASSWORD  (obligatoria) contraseña del coordinador
//   ACCESS_CODE     (opcional)    código que debe escribir quien abre la app
import { getStore } from "@netlify/blobs";
import { FIRST_VAL } from "../lib/firstval.mjs";
import { createHash, randomBytes, timingSafeEqual, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, createCipheriv, sign as cSign } from "node:crypto";

export const config = { path: "/api/*" };

const TEAMS = 12;
const NOTE_KINDS = ["carga", "molestia", "cambio", "otra"];
const KEYS = ["config", "teams", "teachers", "bookings", "settings"];
// Franjas en las que el alumnado está en el aula Ateca (se repiten cada semana).
// Se pueden cambiar en Gestión → Disponibilidad para reservar.
const DEFAULT_SETTINGS = {
  cap: 4,
  open: {1:[1,2],2:[1,5,6],3:[1,2,3,4],4:[3,4,5],5:[4,5]},
  resp: {"1-1":"Fernando","1-2":"Fernando","2-1":"Fernando","2-5":"Fran","2-6":"Fran","3-1":"Fernando","3-2":"Fernando","3-3":"Fran","3-4":"Fran","4-3":"Fran","4-4":"Fran","4-5":"Fran","5-4":"Fernando","5-5":"Fernando"},
  closed: [],
  horizon: 21,
};
const FALLBACK = {
  config: { nextTeam: 1 },
  teams: {},
  teachers: {},
  bookings: [],
  settings: DEFAULT_SETTINGS,
  emails: {},
};
// Minuto del día en que empieza cada franja (7:55, 8:50, 9:45, 11:10, 12:05, 13:00)
const SLOT_START_MIN = [null, 475, 530, 585, 670, 725, 780];
/* Valoraciones: máximo 2 por franja (dos básculas Tanita Bluetooth no pueden medir a la vez).
   sub 1 = primeros 30 min; sub 2 = últimos 25 min. */
const VAL_PER_SLOT = 2, VAL_FIRST_MIN = 30;
const bStart = (b) => SLOT_START_MIN[b.slot] + (b.type === "V" && b.sub === 2 ? VAL_FIRST_MIN : 0);
const bEnd = (b) => (b.type === "V" && b.sub === 1 && !b.ve ? SLOT_START_MIN[b.slot] + VAL_FIRST_MIN : SLOT_START_MIN[b.slot] + 55);
const bRange = (b) => { const h = (m) => Math.floor(m / 60) + ":" + String(m % 60).padStart(2, "0"); return h(bStart(b)) + "–" + h(bEnd(b)); };
/* Asigna sub a las valoraciones que no lo tienen, por orden de reserva. Devuelve true si cambió algo.
   Las que sobran (3.ª en adelante) quedan con sub 0 = conflicto para que el coordinador las mueva. */
function assignSubs(list) {
  let ch = false;
  const groups = {};
  for (const b of list) if (b.type === "V") (groups[b.date + "#" + b.slot] = groups[b.date + "#" + b.slot] || []).push(b);
  for (const g of Object.values(groups)) {
    g.sort((x, y) => (x.createdAt || 0) - (y.createdAt || 0));
    const used = new Set(g.filter((b) => b.sub === 1 || b.sub === 2).map((b) => b.sub));
    for (const b of g) {
      if (b.sub === 1 || b.sub === 2) continue;
      const free = [1, 2].find((n) => !used.has(n));
      const v = free || 0;
      if (b.sub !== v) { b.sub = v; ch = true; }
      if (free) used.add(free);
    }
  }
  return ch;
}
const MAX_UPCOMING_PER_TEACHER = 8;

const store = () => getStore({ name: "monasfit-equipos", consistency: "strong" });

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
// Error de regla de negocio (se enseña tal cual a quien reserva)
class Rule extends Error { constructor(m, data) { super(m); this.data = data; } }
const CONSENT_V = 1;
const fail = (msg, data) => { throw new Rule(msg, data); };

const digest = (s) => createHash("sha256").update(String(s)).digest();
const same = (a, b) => !!a && !!b && timingSafeEqual(digest(a), digest(b));
const isAdmin = (req) => {
  const p = process.env.ADMIN_PASSWORD;
  return !!p && same(req.headers.get("x-admin"), p);
};
const codeOk = (req) => {
  const c = process.env.ACCESS_CODE;
  return !c || same(req.headers.get("x-code"), c);
};

const int = (v, a, b) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= a && n <= b ? n : null;
};
const str = (v, max) => String(v == null ? "" : v).slice(0, max);
// Distancia de edición (para detectar erratas al escribir un correo)
const editDist = (a, b) => {
  if (Math.abs(a.length - b.length) > 1) return 2;
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
};
const normEmail = (s) => String(s == null ? "" : s).trim().toLowerCase();
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const tkeyOf = (n) =>
  String(n).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "sin-nombre";

/* ---------- Fechas (hora de Madrid) ---------- */
const madridFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
function madridNow(ms) {
  const p = {};
  for (const x of madridFmt.formatToParts(ms ? new Date(ms) : new Date())) p[x.type] = x.value;
  return { date: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
}
const parts = (s) => s.split("-").map(Number);
const validDate = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = parts(s);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};
const dow = (s) => { const [y, m, d] = parts(s); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
const addDays = (s, n) => {
  const [y, m, d] = parts(s);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
};

// Curso escolar actual (septiembre a agosto), por ejemplo "2026-27"
const courseNow = () => {
  const d = madridNow().date;
  const y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7));
  const s0 = m >= 9 ? y : y - 1;
  return s0 + "-" + String((s0 + 1) % 100).padStart(2, "0");
};

/* ---------- Almacenamiento y bloqueo ---------- */
async function read(key) {
  const v = await store().get(key, { type: "json" });
  return v && typeof v === "object" && "rev" in v ? v : { rev: 0, data: FALLBACK[key] };
}
async function write(key, cur, data) {
  const rev = cur.rev + 1;
  await store().setJSON(key, { rev, data });
  if (key === "bookings") { try { queueBookingPushes(cur.data, data); } catch {} }
  return rev;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Un solo cambio a la vez: evita que dos reservas simultáneas pisen los mismos datos.
async function withLock(fn) {
  const s = store();
  for (let i = 0; i < 40; i++) {
    const cur = await s.getWithMetadata("lock", { type: "json" });
    const now = Date.now();
    let res;
    if (!cur) res = await s.setJSON("lock", { t: now }, { onlyIfNew: true });
    else if (now - ((cur.data && cur.data.t) || 0) > 10000) res = await s.setJSON("lock", { t: now }, { onlyIfMatch: cur.etag });
    else { await sleep(150); continue; }
    if (res === undefined || res.modified !== false) {
      try { return await fn(); } finally { try { await s.delete("lock"); } catch {} }
    }
    await sleep(100);
  }
  const e = new Error("busy");
  e.busy = true;
  throw e;
}

/* ---------- Validación de lo que escribe el coordinador ---------- */
function cleanBookings(v) {
  if (!Array.isArray(v) || v.length > 4000) return null;
  const out = [];
  for (const b of v) {
    const slot = int(b && b.slot, 1, 6);
    if (!b || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || "") || !slot || !["E", "V"].includes(b.type) || !b.tkey) return null;
    out.push({
      id: str(b.id, 40),
      date: b.date,
      slot,
      type: b.type,
      teacher: str(b.teacher, 80),
      tkey: str(b.tkey, 80),
      team: b.team == null ? null : int(b.team, 1, TEAMS),
      createdAt: Number(b.createdAt) || 0,
      conf: ["pending", "ok"].includes(b.conf) ? b.conf : undefined,
      dueAt: Number(b.dueAt) || undefined,
      assignedAt: Number(b.assignedAt) || undefined,
      reminded: b.reminded === true ? true : undefined,
      confirmedAt: Number(b.confirmedAt) || undefined,
      sub: b.type === "V" && [0, 1, 2].includes(b.sub) ? b.sub : undefined,
      ve: b.type === "V" && b.ve === true ? true : undefined,
      subst: b.subst === true ? true : undefined,
      auto: b.auto === true ? true : undefined,
      declined: Array.isArray(b.declined) && b.declined.length
        ? b.declined.slice(0, 20).map((d) => ({ t: int(d && d.t, 1, TEAMS), why: ["no", "timeout", "admin"].includes(d && d.why) ? d.why : "no", at: Number(d && d.at) || 0 })).filter((d) => d.t)
        : undefined,
    });
  }
  return out;
}
function cleanTeachers(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const keys = Object.keys(v);
  if (keys.length > 400) return null;
  const out = {};
  for (const k of keys) {
    if (!/^[a-z0-9-]{1,80}$/.test(k)) continue;
    const t = v[k] || {};
    out[k] = { tkey: k, name: str(t.name, 80), valTeam: t.valTeam == null ? null : int(t.valTeam, 1, TEAMS), course: str(t.course, 12).trim(), archived: !!t.archived, ...(t.needsVal ? { needsVal: true } : {}), ...(Array.isArray(t.avoid) && t.avoid.length ? { avoid: [...new Set(t.avoid.map((n) => int(n, 1, TEAMS)).filter(Boolean))] } : {}), ...(t.self ? { self: true, joined: str(t.joined, 10) } : {}) };
  }
  return out;
}
function cleanTeams(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out = {};
  for (let n = 1; n <= TEAMS; n++) {
    if (v[n]) out[n] = { n, members: str(v[n].members, 120) };
  }
  return out;
}
function cleanConfig(v) {
  if (!v || typeof v !== "object") return null;
  return { nextTeam: int(v.nextTeam, 1, TEAMS) || 1, updatedAt: Number(v.updatedAt) || 0 };
}
function cleanSettings(v) {
  if (!v || typeof v !== "object") return null;
  const cap = int(v.cap, 1, TEAMS);
  if (!cap) return null;
  const open = {};
  for (let d = 1; d <= 5; d++) {
    const a = v.open && Array.isArray(v.open[d]) ? v.open[d] : [];
    open[d] = [...new Set(a.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 6))].sort((x, y) => x - y);
  }
  const resp = {};
  if (v.resp && typeof v.resp === "object") {
    for (const k of Object.keys(v.resp)) {
      if (!/^[1-5]-[1-6]$/.test(k)) continue;
      const t = str(v.resp[k], 40).trim();
      if (t) resp[k] = t;
    }
  }
  // "2026-11-20" cierra el día entero; "2026-11-20#3" cierra solo la franja 3
  const closed = Array.isArray(v.closed) ? [...new Set(v.closed.filter((x) => typeof x === "string" && /^\d{4}-\d{2}-\d{2}(#[1-6])?$/.test(x) && validDate(x.slice(0, 10))))].sort().slice(0, 600) : [];
  const horizon = int(v.horizon, 7, 120) || 21;
  return { cap, open, resp, closed, horizon };
}
const CLEAN = { bookings: cleanBookings, teachers: cleanTeachers, teams: cleanTeams, config: cleanConfig, settings: cleanSettings };

/* ---------- Rotación (misma lógica que el coordinador) ---------- */
const TYPE_RANK = { V: 0, E: 1 };
const cmp = (a, b) =>
  a.date.localeCompare(b.date) || a.slot - b.slot || (TYPE_RANK[a.type] || 0) - (TYPE_RANK[b.type] || 0) ||
  (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id));

// Reparto equitativo: cada sesión sin equipo va al equipo libre en esa franja que lleva MENOS sesiones
// (si empatan, el siguiente en el orden de rotación desde "ptr"). Los equipos que ya renunciaron a esa sesión se saltan.
// La valoración de un profesor la hace siempre su equipo; si ese equipo renunció a esa sesión, la hace otro (subst).
// onlyIds (opcional): solo se asignan esas reservas.
function planAssign(bookings, teachers, ptr, onlyIds) {
  const all = bookings.map((b) => ({ ...b }));
  const val = {};
  // Equipos que nunca atienden a un profesor (incompatibilidades fijadas por la coordinación)
  const avoid = (k) => (teachers[k] && teachers[k].avoid) || [];
  Object.keys(teachers).forEach((k) => { val[k] = teachers[k].valTeam && !avoid(k).includes(teachers[k].valTeam) ? teachers[k].valTeam : null; });
  all.filter((b) => b.type === "V" && b.team && !b.subst && !avoid(b.tkey).includes(b.team)).sort(cmp).forEach((b) => { if (!val[b.tkey]) val[b.tkey] = b.team; });
  const load = {};
  for (let t = 1; t <= TEAMS; t++) load[t] = 0;
  all.forEach((b) => { if (b.team) load[b.team]++; });
  const pend = all.filter((b) => !b.team && (!onlyIds || onlyIds.has(b.id))).sort(cmp);
  const assign = [], vals = [];
  for (const b of pend) {
    const dec = (b.declined || []).map((d) => d.t).concat(avoid(b.tkey));
    let team = null, subst = false;
    const busy = {};
    all.forEach((x) => { if (x.team && x.date === b.date && x.slot === b.slot) busy[x.team] = 1; });
    if (b.type === "V" && val[b.tkey] && !dec.includes(val[b.tkey]) && !busy[val[b.tkey]]) team = val[b.tkey];
    else {
      if (b.type === "V" && val[b.tkey]) subst = true;
      let best = null;
      for (let i = 0; i < TEAMS; i++) {
        const c = ((ptr - 1 + i) % TEAMS) + 1;
        if (busy[c] || dec.includes(c)) continue;
        if (best === null || load[c] < load[best]) best = c;
      }
      if (best) { team = best; ptr = (best % TEAMS) + 1; }
      if (b.type === "V" && team && !val[b.tkey]) { val[b.tkey] = team; vals.push({ tkey: b.tkey, team }); }
    }
    if (team) { b.team = team; load[team]++; assign.push({ id: b.id, team, subst }); }
  }
  return { assign, vals, ptr };
}

/* ---------- Confirmación del equipo asignado ---------- */
const RESPOND_H = 12;  // el equipo puede responder hasta 12 h antes de la sesión
const GRACE_MIN = 180; // si se le asigna tarde, tiene al menos 3 h para responder
const LAST_MIN = 60;   // y nunca se espera más allá de 1 h antes del inicio
const dayNum = (s) => { const [y, m, d] = parts(s); return Date.UTC(y, m - 1, d) / 86400000; };
function minsToStart(date, slot) {
  const n = madridNow();
  return (dayNum(date) - dayNum(n.date)) * 1440 + SLOT_START_MIN[slot] - n.min;
}
function dueFor(b, nowMs) {
  const start = nowMs + minsToStart(b.date, b.slot) * 60000;
  return Math.min(start - LAST_MIN * 60000, Math.max(start - RESPOND_H * 3600000, nowMs + GRACE_MIN * 60000));
}
// Marca una asignación hecha por el sistema como "pendiente de confirmar" (o confirmada si ya no hay tiempo de esperar)
function stampPending(b, nowMs) {
  b.assignedAt = nowMs;
  delete b.confirmedAt; delete b.reminded;
  const due = dueFor(b, nowMs);
  if (due <= nowMs) { b.conf = "ok"; b.auto = true; delete b.dueAt; }
  else { b.conf = "pending"; b.dueAt = Math.round(due); delete b.auto; }
}
// La valoración confirmada fija el equipo que valora al profesor (salvo una sustitución puntual)
function settleVal(b, tdata) {
  if (b.type === "V" && b.team && b.conf !== "pending" && !b.subst && tdata[b.tkey] && !tdata[b.tkey].valTeam) {
    tdata[b.tkey] = { ...tdata[b.tkey], valTeam: b.team };
    return true;
  }
  return false;
}
const needSweep = (list, nowMs) => list.some((b) => b.conf === "pending" && ((b.team && b.dueAt && nowMs >= b.dueAt) || (!b.team && b.declined && b.declined.length)));
// Pasa al siguiente equipo las sesiones cuyo plazo ha vencido, y reintenta las que se quedaron sin equipo
function sweepBookings(list, teachers, ptr, nowMs) {
  const all = list.map((b) => ({ ...b }));
  const tdata = { ...teachers };
  const reset = new Set();
  let changed = false, tchanged = false;
  for (const b of all) {
    if (b.conf === "pending" && b.team && b.dueAt && nowMs >= b.dueAt) {
      b.declined = [...(b.declined || []), { t: b.team, why: "timeout", at: nowMs }];
      b.team = null; b.subst = undefined; delete b.dueAt;
      reset.add(b.id); changed = true;
    } else if (b.conf === "pending" && !b.team && b.declined && b.declined.length) reset.add(b.id);
  }
  if (reset.size) {
    const plan = planAssign(all, tdata, ptr, reset);
    ptr = plan.ptr;
    for (const a of plan.assign) {
      const b = all.find((x) => x.id === a.id);
      b.team = a.team; b.subst = a.subst || undefined; stampPending(b, nowMs); changed = true;
      if (settleVal(b, tdata)) tchanged = true;
    }
  }
  return { all, tdata, ptr, changed, tchanged };
}
async function runSweep() {
  return withLock(async () => {
    const [cfg, teachers, bookings] = await Promise.all(["config", "teachers", "bookings"].map(read));
    const nowMs = Date.now();
    if (!needSweep(bookings.data, nowMs)) return;
    const r = sweepBookings(bookings.data, teachers.data, Math.min(TEAMS, Math.max(1, Number(cfg.data.nextTeam) || 1)), nowMs);
    if (!r.changed) return;
    if (r.tchanged) await write("teachers", teachers, r.tdata);
    await write("config", cfg, { nextTeam: r.ptr, updatedAt: nowMs });
    await write("bookings", bookings, r.all);
  });
}
const REMIND_BEFORE_MS = 3 * 3600000; // recordatorio cuando faltan 3 h para el límite
// Tarea programada: pasa de equipo lo vencido y recuerda confirmar a quien sigue sin hacerlo

/* ---- Recordatorio por correo: valoración cada 4 semanas ---- */
const DUE_DAYS = 28, DUE_WARN = 7;
const daysBetween = (a, b) => { const x = parts(a), y = parts(b); return Math.round((Date.UTC(y[0], y[1] - 1, y[2]) - Date.UTC(x[0], x[1] - 1, x[2])) / 86400000); };
const normN = (x) => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/).filter(Boolean);
function firstValOf(t) {
  const a = normN(t && t.name); if (!a.length) return null;
  const c = FIRST_VAL.filter((r) => { const b = normN(r[0]); if (a[0] !== b[0]) return false; if (a.length === 1) return true;
    return a.slice(1).every((w) => b.slice(1).some((z) => z === w || (w.length === 1 && z[0] === w) || (w.length > 2 && z.indexOf(w) === 0))); });
  return c.length === 1 ? { date: c[0][1], who: c[0][3] || "" } : null;
}
function dueInfoSrv(tk, t, bookings, today) {
  const vs = bookings.filter((b) => b.tkey === tk && b.type === "V" && b.team).sort((a, b) => (a.date < b.date ? -1 : 1));
  const fv = firstValOf(t);
  if (!vs.length && !fv) return null;
  const past = vs.filter((b) => b.date <= today), fut = vs.filter((b) => b.date > today);
  let last = past.length ? past[past.length - 1].date : null; const next = fut.length ? fut[0].date : null;
  if (fv && (!last || fv.date > last)) last = fv.date;
  if (!last) return { state: "first", next };
  const due = addDays(last, DUE_DAYS), days = daysBetween(today, due);
  if (next && next >= addDays(last, 1)) return { state: "booked", last, due, days, next };
  return { state: days < 0 ? "late" : days <= DUE_WARN ? "soon" : "ok", last, due, days };
}
const mailReady = () => !!(process.env.BREVO_API_KEY && process.env.MAIL_SENDER);
const SITE_URL = () => (process.env.URL || process.env.SITE_URL || "https://monasfit-salud.netlify.app").replace(/\/$/, "");
const fmtLong = (s) => { const [y, m, d] = parts(s); return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString("es-ES", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/Madrid" }).replace(",", ""); };
/* ---------- Historial de correos enviados ---------- */
const MAILLOG_KEEP = 400;
async function logMail(e) {
  try {
    const t = Date.now();
    await store().setJSON("maillog/" + String(t).padStart(14, "0") + "-" + randomBytes(3).toString("hex"), { at: t, to: e.to, name: e.name, kind: e.kind, subject: String(e.subject || "").slice(0, 140), ok: !!e.ok, err: e.err || "" });
  } catch {}
}
async function readMailLog(limit) {
  const { blobs } = await store().list({ prefix: "maillog/" });
  const keys = blobs.map((b) => b.key).sort().reverse();
  const items = (await Promise.all(keys.slice(0, limit).map((k) => store().get(k, { type: "json" }).catch(() => null)))).filter(Boolean);
  return { items, total: keys.length };
}
async function pruneMailLog() {
  const { blobs } = await store().list({ prefix: "maillog/" });
  const keys = blobs.map((b) => b.key).sort();
  for (const k of keys.slice(0, Math.max(0, keys.length - MAILLOG_KEEP))) { try { await store().delete(k); } catch {} }
}
async function sendMail(to, name, subject, text, opts) {
  const esc = (x) => String(x).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  const link = (x) => x.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" style="color:#2459a8">$1</a>');
  let logo = "";
  try { const lm = await store().get("logo.meta", { type: "json" }); if (lm) logo = "<p style=\"margin:18px 0 0\"><img src=\"" + SITE_URL() + "/api/logo?v=" + (lm.at || lm.updated || "1") + "\" alt=\"MonasFIT Salud\" width=\"96\" height=\"96\" style=\"display:block;border-radius:14px\"></p>"; } catch {}
  const html = "<div style=\"font-family:Arial,sans-serif;font-size:15px;color:#1b3550;max-width:560px\">" + text.split("\n\n").map((p) => "<p>" + link(esc(p).replace(/\n/g, "<br>")) + "</p>").join("") + logo + "</div>";
  const kind = (opts && opts.kind) || "otro";
  const atts = [];
  if (opts && opts.ics) atts.push({ name: opts.icsName || "cita.ics", content: Buffer.from(opts.ics, "utf8").toString("base64") });
  if (opts && opts.files) for (const f of opts.files) atts.push({ name: f.name, content: Buffer.from(f.buf).toString("base64") });
  let r, err = "";
  try {
    r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST", headers: { "api-key": process.env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ sender: { name: "MonasFIT Salud", email: process.env.MAIL_SENDER }, to: [{ email: to, name: name || undefined }], subject, htmlContent: html, textContent: text, ...(atts.length ? { attachment: atts } : {}) }),
    });
    if (!r.ok) err = "Brevo " + r.status + " " + (await r.text().catch(() => "")).slice(0, 200);
  } catch (e) { err = String(e.message || e).slice(0, 200); }
  await logMail({ to, name: name || "", kind, subject, ok: !err, err });
  if (err) throw new Error(err);
}
const MAIL_TAIL = "\n\nSelecciona el día, Introduce tu correo corporativo, selecciona VALORACIÓN y pulsa RESERVAR VALORACIÓN.\n\nGracias.\n\nMonasFIT SALUD - IES MONASTIL\n\nEl primer paso hacia tu salud es conocerte ¡Reserva tu valoración!";
const MAIL_DEFAULT = {
  subject: "Recordatorio: tu próxima valoración MonasFIT Salud",
  soon: "Hola {nombre},\n\nDentro de {dias} ({fecha}) se cumplen las 4 semanas de su última valoración corporal, tenga en cuenta reservar cita en:\n\n{enlace}" + MAIL_TAIL,
  late: "Hola {nombre},\n\nYa se han cumplido las 4 semanas de su última valoración corporal (desde el {fecha}), tenga en cuenta reservar cita en:\n\n{enlace}" + MAIL_TAIL,
};
async function getMailTpl() {
  const t = (await store().get("mailtpl", { type: "json" })) || {};
  return { subject: t.subject || MAIL_DEFAULT.subject, soon: t.soon || MAIL_DEFAULT.soon, late: t.late || MAIL_DEFAULT.late, custom: !!(t.subject || t.soon || t.late) };
}
function fillTpl(text, name, i) {
  const first = String(name || "").split(" ")[0];
  const dias = i.days + (i.days === 1 ? " día" : " días");
  return String(text).replace(/\{nombre\}/g, first).replace(/\{dias\}/g, dias).replace(/\{fecha\}/g, fmtLong(i.due)).replace(/\{enlace\}/g, SITE_URL() + "/#reservar");
}
function dueMailText(name, i, tpl) {
  tpl = tpl || MAIL_DEFAULT;
  return fillTpl(i.days <= 0 ? tpl.late : tpl.soon, name, i);
}
async function mailTargets() {
  const [teachers, bookings, emails] = await Promise.all([read("teachers"), read("bookings"), read("emails")]);
  const today = madridNow().date, emOf = {};
  Object.entries(emails.data || {}).forEach(([e, tk]) => { if (!emOf[tk]) emOf[tk] = e; });
  const out = [];
  for (const [tk, t] of Object.entries(teachers.data)) {
    if (t.archived) continue;
    const i = dueInfoSrv(tk, t, bookings.data, today);
    if (i && (i.state === "soon" || i.state === "late")) out.push({ tk, name: t.name, email: emOf[tk] || "", info: i });
  }
  return out;
}
export async function mailReminders(force) {
  if (!mailReady()) return { sent: 0, skipped: "sin configurar" };
  const now = madridNow();
  const st = (await store().get("mailstate", { type: "json" })) || { day: "", sent: {} };
  if (!force && (st.day === now.date || now.min < Number(process.env.MAIL_HOUR || 8) * 60)) return { sent: 0 };
  let sent = 0;
  const tpl = await getMailTpl();
  for (const x of await mailTargets()) {
    if (!x.email || st.sent[x.tk] === x.info.due) continue;
    try { await sendMail(x.email, x.name, fillTpl(tpl.subject, x.name, x.info), dueMailText(x.name, x.info, tpl), { kind: "recordatorio" }); st.sent[x.tk] = x.info.due; sent++; } catch (e) { console.log("mail error", x.tk, String(e).slice(0, 160)); }
  }
  st.day = now.date;
  await store().setJSON("mailstate", st);
  return { sent };
}
const docCat = (d) => {
  if (["valoracion", "parq", "prescripcion", "nutricion", "consentimiento", "menu", "otro"].includes(d.cat)) return d.cat;
  const n = String(d.name || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (/consentimiento/.test(n)) return "consentimiento";
  if (/nutri|intoleranc|alergi/.test(n)) return "nutricion";
  if (/\bmenu\b|dieta/.test(n)) return "menu";
  if (/par-?q|cuestionario/.test(n)) return "parq";
  if (/tan[iy]ta|valoraci|composici|inicial|antropom/.test(n)) return "valoracion";
  if (/rutina|entren|prescrip|hipertrofia|full ?body|marta-y-guillermo|monasfit/.test(n)) return "prescripcion";
  return "otro";
};
async function docSummary(teachersData) {
  const sum = {};
  await Promise.all(Object.keys(teachersData).map(async (tk) => {
    const [f, pr] = await Promise.all([readFicha(tk), store().get("prescriptions/" + tk, { type: "json" })]);
    const c = { valoracion: 0, parq: 0, prescripcion: pr ? 1 : 0, nutricion: 0, consentimiento: 0, menu: 0, otro: 0 };
    (f.docs || []).forEach((d) => { c[docCat(d)]++; });
    if ((f.valoraciones || []).length) c.valoracion += f.valoraciones.length;
    sum[tk] = c;
  }));
  return sum;
}
/* Control de documentos por equipo (se pide a demanda desde Gestión; no forma parte de /state, así no retrasa el arranque) */
async function docControl() {
  const [teachers, bookings] = await Promise.all([read("teachers"), read("bookings")]);
  const today = madridNow().date;
  const rows = [];
  await Promise.all(Object.entries(teachers.data).map(async ([tk, t]) => {
    if (t.archived) return;
    const vs = bookings.data.filter((b) => b.tkey === tk && b.type === "V" && b.team && b.date <= today).sort((x, y) => (x.date < y.date ? -1 : 1));
    const fv = firstValOf(t), lastB = vs[vs.length - 1];
    if (!lastB && !fv) return;
    let who, when, team = 0;
    if (fv && (!lastB || fv.date > lastB.date)) { who = fv.who ? "Valoración de " + fv.who : "Equipo sin identificar"; when = fv.date; } else { who = "Equipo " + lastB.team; when = lastB.date; team = lastB.team; }
    const [f, pr] = await Promise.all([readFicha(tk), store().get("prescriptions/" + tk, { type: "json" })]);
    // Solo cuenta lo subido desde el día de la última valoración (cada valoración trae su composición corporal y su prescripción).
    const since = Date.parse(when + "T00:00:00+01:00") - 3600000;
    const docs = f.docs || [];
    const hasVal = (f.valoraciones || []).some((x) => (x.date ? x.date >= when : (f.updatedAt || 0) >= since)) || docs.some((d) => docCat(d) === "valoracion" && (d.at || 0) >= since);
    const hasPres = !!(pr && (pr.updatedAt || 0) >= since) || docs.some((d) => docCat(d) === "prescripcion" && (d.at || 0) >= since);
    const first = vs.length + (fv ? 1 : 0) <= 1;
    const hasParq = docs.some((d) => docCat(d) === "parq");
    const miss = [];
    if (!hasVal) miss.push("composición corporal");
    if (first && !hasParq) miss.push("PAR-Q");
    // Se da por hecho que todos piden prescripción; el coordinador ignora a los pocos que no la piden.
    if (!hasPres) miss.push("prescripción");
    rows.push({ tk, name: t.name, who, team, date: when, miss });
  }));
  return rows.sort((x, y) => x.name.localeCompare(y.name, "es"));
}
/* ---------- Resumen semanal para el coordinador ---------- */
const hhmm = (m) => String(Math.floor(m / 60)) + ":" + String(m % 60).padStart(2, "0");
async function weeklyReport() {
  const [teachers, bookings] = await Promise.all([read("teachers"), read("bookings")]);
  const today = madridNow().date;
  const groups = {};
  let nMiss = 0;
  for (const r of await docControl()) {
    if (r.miss.length) { (groups[r.who] = groups[r.who] || []).push("- " + r.name + " (" + fmtLong(r.date) + "): falta " + r.miss.join(", ")); nMiss++; }
  }
  const blocks = [];
  const keys = Object.keys(groups).sort((x, y) => x.localeCompare(y, "es"));
  blocks.push(nMiss
    ? "DOCUMENTOS QUE FALTAN (" + nMiss + " profesor" + (nMiss === 1 ? "" : "es") + ")\n\n" + keys.map((k) => k + ":\n" + groups[k].join("\n")).join("\n\n")
    : "DOCUMENTOS QUE FALTAN\nNada pendiente.");
  const tg = await mailTargets();
  const late = tg.filter((x) => x.info.days < 0).sort((x, y) => x.info.days - y.info.days);
  const soon = tg.filter((x) => x.info.days >= 0).sort((x, y) => x.info.days - y.info.days);
  blocks.push("VALORACIONES RETRASADAS" + (late.length ? " (" + late.length + ")\n" + late.map((x) => "- " + x.name + ": tocaba el " + fmtLong(x.info.due)).join("\n") : "\nNinguna."));
  blocks.push("VALORACIONES QUE TOCAN EN LOS PRÓXIMOS 7 DÍAS" + (soon.length ? " (" + soon.length + ")\n" + soon.map((x) => "- " + x.name + ": " + fmtLong(x.info.due) + " (en " + x.info.days + " d)").join("\n") : "\nNinguna."));
  const end = addDays(today, 6);
  const pend = bookings.data.filter((b) => b.date >= today && b.date <= end && b.conf === "pending" && b.team).sort((x, y) => (x.date + x.slot < y.date + y.slot ? -1 : 1));
  blocks.push("CITAS DE LOS PRÓXIMOS 7 DÍAS SIN CONFIRMAR POR EL EQUIPO" + (pend.length ? " (" + pend.length + ")\n" + pend.map((b) => "- " + b.teacher + " · " + fmtLong(b.date) + " " + hhmm(bStart(b)) + " · Equipo " + b.team).join("\n") : "\nNinguna."));
  const vgrp = {};
  for (const b of bookings.data) if (b.type === "V" && b.date >= today) (vgrp[b.date + "#" + b.slot] = vgrp[b.date + "#" + b.slot] || []).push(b);
  const clash = Object.values(vgrp).filter((g) => g.length > VAL_PER_SLOT);
  if (clash.length) blocks.push("FRANJAS CON MÁS DE 2 VALORACIONES (hay que mover o cancelar alguna; solo caben 2 por hora)\n" + clash.map((g) => "- " + fmtLong(g[0].date) + " " + SLOT_TXT[g[0].slot] + ": " + g.map((b) => b.teacher).join(", ")).join("\n"));
  const nomail = tg.filter((x) => !x.email);
  if (nomail.length) blocks.push("SIN CORREO REGISTRADO (no pueden recibir el recordatorio)\n" + nomail.map((x) => "- " + x.name).join("\n"));
  const text = "Resumen semanal · MonasFIT Salud\n" + fmtLong(today) + "\n\n" + blocks.join("\n\n") + "\n\nEntra a Gestión: " + SITE_URL() + "/#gestion";
  return { subject: "Resumen semanal MonasFIT Salud · " + fmtLong(today), text, nMiss, late: late.length, soon: soon.length, pend: pend.length };
}
async function sendWeekly(force) {
  if (!mailReady()) return { sent: 0, skipped: "sin configurar" };
  const cfg = (await store().get("weeklycfg", { type: "json" })) || {};
  if (!cfg.to) return { sent: 0, skipped: "sin destinatario" };
  const now = madridNow();
  const st = (await store().get("weeklystate", { type: "json" })) || {};
  if (!force && (dow(now.date) !== 0 || now.min < 540 || st.day === now.date)) return { sent: 0 };
  const r = await weeklyReport();
  const dests = String(cfg.to).split(/[,;\s]+/).filter(Boolean).slice(0, 5);
  let ok = 0, lastErr = null;
  for (const to of dests) {
    try { await sendMail(to, "", (force ? "PRUEBA · " : "") + r.subject, r.text, { kind: force ? "prueba" : "resumen" }); ok++; }
    catch (e) { lastErr = e; console.log("weekly mail", to, String(e).slice(0, 120)); }
  }
  if (!ok && lastErr) throw lastErr;
  if (!force) await store().setJSON("weeklystate", { day: now.date });
  return { sent: ok };
}
/* ---------- Aviso al día siguiente: «valora a tu equipo» ---------- */
// Lo que el profesor aún no ha puntuado de los equipos que ya le han atendido
// (la valoración solo cuenta si hay una cita de valoración ya realizada: un equipo fijo asignado no basta para pedir nada)
const rateDueOf = (t, tkey, bookings, ratings) =>
  rateList(t, tkey, bookings, ratings).filter((x) => !x.saved).map((x) => ({ kind: x.kind, team: x.team, ...(x.date ? { date: x.date } : {}) }));
async function rateMails() {
  if (!mailReady()) return { sent: 0 };
  const cfg = (await store().get("mailcfg", { type: "json" })) || {};
  if (cfg.rate === false) return { sent: 0 };
  const now = madridNow();
  if (now.min < Number(process.env.MAIL_HOUR || 8) * 60) return { sent: 0 };
  const [bookings, emails, teachers] = await Promise.all([read("bookings"), read("emails"), read("teachers")]);
  const st = (await store().get("ratemail", { type: "json" })) || { sent: {} };
  const emOf = {};
  Object.entries(emails.data || {}).forEach(([e, tk]) => { if (!emOf[tk]) emOf[tk] = e; });
  let sent = 0, dirty = false;
  for (const k of Object.keys(st.sent)) if (st.sent[k] < addDays(now.date, -30)) { delete st.sent[k]; dirty = true; }
  // Citas ya realizadas, agrupadas por profesor y día
  const groups = new Map();
  for (const b of bookings.data) {
    if (!["V", "E"].includes(b.type) || !b.team || b.conf === "pending" || !b.tkey || b.date >= now.date) continue;
    let on = addDays(b.date, 1);                         // se avisa al día siguiente…
    while (dow(on) === 0 || dow(on) === 6) on = addDays(on, 1); // …y si cae en fin de semana, el lunes
    if (now.date < on || now.date > addDays(on, 2)) continue;   // margen de 2 días por si falló una ejecución
    const key = b.tkey + "|" + b.date;
    if (!groups.has(key)) groups.set(key, { tkey: b.tkey, date: b.date, list: [] });
    groups.get(key).list.push(b);
  }
  for (const [key, g] of groups) {
    if (st.sent[key]) continue;
    const t = teachers.data[g.tkey];
    if (!t || t.archived) continue;
    const to = emOf[g.tkey];
    if (!to) continue;
    const ratings = (await store().get("ratings/" + g.tkey, { type: "json" })) || {};
    const due = rateDueOf(t, g.tkey, bookings.data, ratings);
    const lines = [];
    for (const b of g.list) {
      if (b.type === "V") {
        const v = due.find((x) => x.kind === "V" && (x.date === b.date || !x.date));
        if (v) lines.push("- " + (b.ve ? "Valoración corporal + entrenamiento guiado" : "Valoración corporal") + ": equipo " + v.team);
        if (b.ve && due.some((x) => x.kind === "E" && x.team === b.team && x.date === b.date)) lines.push("- Entrenamiento guiado: equipo " + b.team);
      } else if (due.some((x) => x.kind === "E" && x.team === b.team && x.date === b.date)) lines.push("- Entrenamiento guiado: equipo " + b.team);
    }
    const uniq = [...new Set(lines)];
    if (!uniq.length) { st.sent[key] = g.date; dirty = true; continue; } // ya los había valorado: nada que avisar
    const first = String(t.name || "").split(" ")[0];
    const text = "Hola " + first + ",\n\nEl " + fmtLong(g.date) + " te atendieron en el Aula Ateca (IES Monastil):\n" + uniq.join("\n") + "\n\n¿Qué tal ha ido? Te llevará un minuto: entra en tu ficha (pestaña Profesorado, con tu clave personal) y puntúa a tu equipo de 1 a 5 estrellas. Solo lo ve la coordinación y ayuda a que los equipos mejoren:\n\n" + SITE_URL() + "/#profesorado\n\nGracias.\n\nMonasFIT SALUD - IES MONASTIL";
    try { await sendMail(to, t.name, "¿Qué tal con tu equipo? Valóralo · MonasFIT Salud", text, { kind: "valorar-equipo" }); st.sent[key] = g.date; dirty = true; sent++; }
    catch (e) { console.log("rate mail", key, String(e).slice(0, 160)); }
  }
  if (dirty) await store().setJSON("ratemail", st);
  return { sent };
}
/* ---------- Recordatorio el día anterior, a la misma hora de la cita ---------- */
async function dayReminders() {
  if (!mailReady()) return { sent: 0 };
  const cfg = (await store().get("mailcfg", { type: "json" })) || {};
  if (cfg.day === false) return { sent: 0 };
  const now = madridNow();
  const [bookings, emails] = await Promise.all([read("bookings"), read("emails")]);
  const st = (await store().get("daystate", { type: "json" })) || { sent: {} };
  const byTk = {};
  for (const [e, tk] of Object.entries(emails.data)) byTk[tk] = e;
  let sent = 0, dirty = false;
  for (const id of Object.keys(st.sent)) if (st.sent[id] < now.date) { delete st.sent[id]; dirty = true; }
  for (const b of bookings.data) {
    if (st.sent[b.id] || b.date < now.date || !SLOT_START_MIN[b.slot] || !["V", "E"].includes(b.type)) continue;
    if (b.type === "E" && cfg.dayE !== true) continue;
    const prev = addDays(b.date, -1), start = bStart(b);
    const ready = (now.date > prev && now.date < b.date) || (now.date === prev && now.min >= start) || (now.date === b.date && now.min < start - 30);
    if (!ready) continue;
    const c = madridNow(b.createdAt);
    if (c.date > prev || (c.date === prev && c.min >= start)) { st.sent[b.id] = b.date; dirty = true; continue; } // reservada con menos de 24 h: ya recibió la confirmación
    const to = byTk[b.tkey];
    if (!to) continue;
    const first = String(b.teacher || "").split(" ")[0];
    const text = "Hola " + first + ",\n\nTe recordamos que mañana, " + fmtLong(b.date) + ", a las " + hhmm(start) + " tienes reservada tu cita en el Aula Ateca (IES Monastil):\n- " + typeTxt(b) + "\n- Franja " + (b.type === "V" ? bRange(b) : SLOT_TXT[b.slot]) + "\n\nSi no puedes venir, cancélala desde la app, en el mismo dispositivo donde reservaste, para que otro compañero pueda usar la hora: " + SITE_URL() + "/#reservar\n\nMonasFIT SALUD - IES MONASTIL";
    try { await sendMail(to, b.teacher, "Mañana a las " + hhmm(start) + " · " + typeTxt(b) + " · MonasFIT Salud", text, { kind: "recordatorio-cita" }); st.sent[b.id] = b.date; dirty = true; sent++; }
    catch (e) { console.log("day reminder", b.id, String(e).slice(0, 160)); }
  }
  if (dirty) await store().setJSON("daystate", st);
  return { sent };
}
/* ---------- Avisos para quien entra en la app ---------- */
const NOTICE_MAX = 20;
const ANEC_KINDS = ["asistencia", "puntualidad", "entrenamiento", "actitud", "positivo", "otro"];
const isoDay = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || "")) ? String(x) : "");
async function readNotices() {
  const v = await store().get("notices", { type: "json" });
  return Array.isArray(v) ? v : [];
}
function noticeState(n, today) {
  if (n.from && today < n.from) return "programado";
  if (n.to && today > n.to) return "caducado";
  return "activo";
}
async function noticesFor(admin) {
  const today = madridNow().date;
  const all = await readNotices();
  const out = all.map((n) => ({ ...n, state: noticeState(n, today) }));
  return admin ? out : out.filter((n) => n.state === "activo");
}
/* ---------- Copias de seguridad ---------- */
const backupStore = () => getStore({ name: "monasfit-backups", consistency: "strong" });
const BACKUP_KEEP = 14;
const BACKUP_SKIP = (k) => k === "lock" || k === "logo" || k === "logo.meta" || /^(docs|tokens|push|backup|maillog)\//.test(k);
async function makeBackup(tag) {
  const s = store();
  const { blobs } = await s.list();
  const data = {};
  for (const b of blobs) {
    if (BACKUP_SKIP(b.key)) continue;
    try { const v = await s.get(b.key, { type: "json" }); if (v !== null && v !== undefined) data[b.key] = v; } catch {}
  }
  const now = madridNow();
  const name = "copia-" + now.date + "-" + String(Math.floor(now.min / 60)).padStart(2, "0") + String(now.min % 60).padStart(2, "0") + (tag ? "-" + tag : "") + ".json";
  const body = JSON.stringify({ app: "monasfit-salud", at: Date.now(), date: now.date, keys: Object.keys(data).length, data });
  const bs = backupStore();
  await bs.set(name, body);
  const all = (await bs.list()).blobs.map((x) => x.key).filter((k) => /^copia-/.test(k) && !/-antes-restaurar/.test(k)).sort();
  for (const k of all.slice(0, Math.max(0, all.length - BACKUP_KEEP))) { try { await bs.delete(k); } catch {} }
  return { name, keys: Object.keys(data).length, size: body.length };
}
async function listBackups() {
  const bs = backupStore();
  const out = [];
  for (const b of (await bs.list()).blobs) {
    if (!/^copia-/.test(b.key)) continue;
    let meta = null;
    try { const t = await bs.get(b.key, { type: "text" }); const o = JSON.parse(t); meta = { at: o.at, date: o.date, keys: o.keys, size: t.length }; } catch {}
    out.push({ name: b.key, ...(meta || {}) });
  }
  return out.sort((a, c) => (a.name < c.name ? 1 : -1));
}
async function autoBackup() {
  const now = madridNow();
  if (now.min < 180) return null; // a partir de las 3:00
  const st = (await store().get("backupstate", { type: "json" })) || {};
  if (st.day === now.date) return null;
  const r = await makeBackup("auto");
  await store().setJSON("backupstate", { day: now.date });
  return r;
}
export async function cronJob() {
  await runSweep();
  const nowMs = Date.now();
  const pre = await read("bookings");
  const due = pre.data.filter((b) => b.conf === "pending" && b.team && b.dueAt && !b.reminded && nowMs >= b.dueAt - REMIND_BEFORE_MS && nowMs < b.dueAt && b.date >= madridNow().date && (!b.assignedAt || b.dueAt - b.assignedAt > REMIND_BEFORE_MS + 3600000));
  if (due.length) {
    await withLock(async () => {
      const cur = await read("bookings");
      const ids = new Set(due.map((b) => b.id));
      const mine = cur.data.filter((b) => ids.has(b.id) && b.conf === "pending" && b.team && !b.reminded);
      if (!mine.length) return;
      const done = new Set(mine.map((b) => b.id));
      await write("bookings", cur, cur.data.map((b) => (done.has(b.id) ? { ...b, reminded: true } : b)));
      for (const b of mine) outbox.push({ team: b.team, msg: { title: "Equipo " + b.team + ": recordatorio, confirmad " + pushWhatKind(b), body: pushWhat(b) + ". Si no confirmáis antes del " + pushDue(b.dueAt) + ", pasará a otro equipo.", tag: "bk-" + b.id, url: "/#mi-equipo" } });
    });
  }
  await flushPush();
  let mailed = {};
  try { mailed = await mailReminders(false); } catch (e) { console.log("mail cron", String(e).slice(0, 160)); }
  let dayr = null;
  try { dayr = await dayReminders(); } catch (e) { console.log("day cron", String(e).slice(0, 160)); }
  let ratem = null;
  try { ratem = await rateMails(); } catch (e) { console.log("rate cron", String(e).slice(0, 160)); }
  try { await pruneMailLog(); } catch {}
  let weekly = null;
  try { weekly = await sendWeekly(false); } catch (e) { console.log("weekly cron", String(e).slice(0, 160)); }
  try {
    await withLock(async () => {
      const cur = await read("bookings");
      const nx = cur.data.map((b) => ({ ...b }));
      if (assignSubs(nx)) await write("bookings", cur, nx);
    });
  } catch (e) { console.log("subs cron", String(e).slice(0, 160)); }
  let backed = null;
  try { backed = await autoBackup(); } catch (e) { console.log("backup cron", String(e).slice(0, 160)); }
  return { reminded: due.length, mailed, dayr, ratem, weekly, backed };
}
async function respond(req, b, admin) {
  const id = str(b && b.id, 40);
  const ans = b && b.answer;
  if (!["ok", "no"].includes(ans)) fail("Respuesta no válida.");
  let team = int(b && b.team, 1, TEAMS);
  if (!admin) {
    if (!team) fail("Elige tu equipo.");
    if (!(await teamAuth(req, team, true))) fail("La clave de tu equipo no es válida. Vuelve a elegir tu equipo e introdúcela.");
  }
  return withLock(async () => {
    const [cfg, teams, teachers, bookings] = await Promise.all(["config", "teams", "teachers", "bookings"].map(read));
    const all = bookings.data.map((x) => ({ ...x }));
    const bk = all.find((x) => x.id === id);
    if (!bk) fail("Esa sesión ya no existe.");
    if (!bk.team) fail("Ahora mismo esta sesión no tiene equipo asignado.");
    if (admin) team = bk.team;
    if (team !== bk.team) fail("Esta sesión ya no es de tu equipo.");
    if (minsToStart(bk.date, bk.slot) <= 0) fail("Esa sesión ya ha empezado.");
    const nowMs = Date.now();
    const tdata = { ...teachers.data };
    if (ans === "ok") {
      if (bk.conf === "pending") {
        bk.conf = "ok"; bk.confirmedAt = nowMs; delete bk.dueAt; delete bk.auto;
        if (settleVal(bk, tdata)) await write("teachers", teachers, tdata);
        await write("bookings", bookings, all);
      }
      return { ok: true, booking: bk };
    }
    // Renuncia: la sesión pasa al equipo libre con menos sesiones
    bk.declined = [...(bk.declined || []), { t: team, why: admin ? "admin" : "no", at: nowMs }];
    bk.team = null; bk.subst = undefined; bk.conf = "pending"; delete bk.dueAt; delete bk.confirmedAt; delete bk.auto;
    const plan = planAssign(all, tdata, Math.min(TEAMS, Math.max(1, Number(cfg.data.nextTeam) || 1)), new Set([id]));
    let tch = false;
    for (const a of plan.assign) {
      bk.team = a.team; bk.subst = a.subst || undefined; stampPending(bk, nowMs);
      if (settleVal(bk, tdata)) tch = true;
    }
    if (tch) await write("teachers", teachers, tdata);
    await write("config", cfg, { nextTeam: plan.ptr, updatedAt: nowMs });
    await write("bookings", bookings, all);
    const tm = bk.team && teams.data[bk.team];
    return { ok: true, booking: bk, now: bk.team || null, members: (tm && tm.members) || "" };
  });
}

/* ---------- Quién ve y quién escribe cada prescripción ---------- */
const sees = (tkey, team, teachers, bookings) =>
  (teachers[tkey] && teachers[tkey].valTeam === team) ||
  bookings.some((b) => b.tkey === tkey && b.team === team && b.conf !== "pending");
const edits = (tkey, team, teachers, bookings) =>
  (teachers[tkey] && teachers[tkey].valTeam === team) ||
  bookings.some((b) => b.tkey === tkey && b.type === "V" && b.team === team && b.conf !== "pending" && !b.subst);

// Criterios con los que el profesorado puntúa a los equipos (1 a 5), distintos para valoración y entrenamiento
const RATE_ITEMS = {
  V: ["puntualidad", "trato", "tecnica", "prescripcion", "global"],
  E: ["puntualidad", "trato", "tecnica", "adaptacion", "global"],
};
const scoreOf = (v) => {
  if (v && v.scores) {
    const xs = Object.values(v.scores).map(Number).filter((n) => n >= 1 && n <= 5);
    if (xs.length) return xs.reduce((a, n) => a + n, 0) / xs.length;
  }
  return Number(v && v.stars) || 0;
};
// Sesiones que ya han atendido a un profesor, cada una para valorarla por separado: valoraciones corporales (V) y entrenamientos (E, uno normal o el de una valoración + entrenamiento), hasta hoy.
function rateTeams(t, tkey, bookings) {
  const today = madridNow().date;
  const seen = new Set(), sess = [];
  const add = (kind, team, date) => { const k = kind + "|" + team + "|" + date; if (!seen.has(k)) { seen.add(k); sess.push({ kind, team, date }); } };
  for (const b of bookings) {
    if (b.tkey !== tkey || !b.team || b.date > today) continue;
    if (b.type === "V") add("V", b.team, b.date);
    if (b.type === "E" || (b.type === "V" && b.ve)) add("E", b.team, b.date);
  }
  // Si el profesor tiene fijado un equipo de valoración pero no consta ninguna cita de valoración suya, se mantiene una valoración por equipo (sin fecha)
  const vteam = t && t.valTeam;
  if (vteam && !sess.some((x) => x.kind === "V")) sess.push({ kind: "V", team: vteam, date: "" });
  const firstOf = {};
  sess.forEach((x) => { const k = x.kind + x.team; if (firstOf[k] === undefined || x.date < firstOf[k]) firstOf[k] = x.date; });
  sess.sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : x.kind === y.kind ? x.team - y.team : x.kind === "V" ? -1 : 1)); // la más reciente primero
  return sess.map((x) => ({ ...x, first: firstOf[x.kind + x.team] === x.date }));
}
// Clave de la valoración: una por sesión (V:equipo:día, E:equipo:día). Una valoración antigua "V:equipo" o "E:equipo" (cuando se puntuaba por equipo) cubre solo la primera sesión de ese equipo.
const rkeyOf = (x) => x.kind + ":" + x.team + (x.date ? ":" + x.date : "");
const rateSaved = (ratings, x) => {
  const r = ratings || {};
  return r[rkeyOf(x)] || (x.first ? r[x.kind + ":" + x.team] : null) || null;
};
const RATE_WINDOW_DAYS = 21; // las sesiones sin valorar de hace más de 3 semanas dejan de pedirse
// Lo que ve el profesor: lo valorado y lo pendiente reciente, cada uno con su valoración si la hay
function rateList(t, tkey, bookings, ratings) {
  const limit = addDays(madridNow().date, -RATE_WINDOW_DAYS);
  const out = [];
  for (const x of rateTeams(t, tkey, bookings)) {
    const saved = rateSaved(ratings, x);
    if (saved || !x.date || x.date >= limit) out.push({ ...x, k: rkeyOf(x), saved });
  }
  return out;
}

/* ---------- Reservar y cancelar (profesorado) ---------- */
/* ---------- Correo al reservar / cancelar, con la cita para el calendario ---------- */
const SLOT_TXT = [null, "7:55–8:50", "8:50–9:45", "9:45–10:40", "11:10–12:05", "12:05–13:00", "13:00–13:55"];
const TYPE_TXT = { V: "Valoración corporal", E: "Entrenamiento guiado" };
const typeTxt = (b) => (b.type === "V" && b.ve ? "Valoración corporal + entrenamiento guiado" : TYPE_TXT[b.type]);
function icsFor(b, cancel) {
  const ymd = b.date.replace(/-/g, "");
  const hm = (m) => String(Math.floor(m / 60)).padStart(2, "0") + String(m % 60).padStart(2, "0") + "00";
  const st = bStart(b), en = bEnd(b);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const L = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//MonasFIT Salud//ES", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "BEGIN:VTIMEZONE", "TZID:Europe/Madrid",
    "BEGIN:DAYLIGHT", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "TZNAME:CEST", "DTSTART:19700329T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT",
    "BEGIN:STANDARD", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "TZNAME:CET", "DTSTART:19701025T030000", "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD",
    "END:VTIMEZONE", "BEGIN:VEVENT", "UID:" + b.id + "@monasfit-salud", "DTSTAMP:" + stamp, "SEQUENCE:" + (cancel ? 1 : 0),
    "DTSTART;TZID=Europe/Madrid:" + ymd + "T" + hm(st), "DTEND;TZID=Europe/Madrid:" + ymd + "T" + hm(en),
    "SUMMARY:" + (cancel ? "CANCELADA · " : "") + "MonasFIT Salud · " + typeTxt(b),
    "LOCATION:Aula Ateca · IES Monastil", "DESCRIPTION:" + typeTxt(b) + " en el proyecto MonasFIT Salud.",
    "STATUS:" + (cancel ? "CANCELLED" : "CONFIRMED")];
  if (!cancel) L.push("BEGIN:VALARM", "TRIGGER:-PT60M", "ACTION:DISPLAY", "DESCRIPTION:MonasFIT Salud en 1 hora", "END:VALARM");
  L.push("END:VEVENT", "END:VCALENDAR");
  return L.join("\r\n") + "\r\n";
}
async function bookingMail(kind, b, to, name) {
  try {
    if (!mailReady() || !to || !b || b.type !== "V") return; // solo valoraciones: los entrenamientos no envían correo al reservar
    const cfg = (await store().get("mailcfg", { type: "json" })) || {};
    if (cfg.confirm === false) return;
    const first = String(name || b.teacher || "").split(" ")[0];
    const cancel = kind === "cancel";
    const quando = fmtLong(b.date) + ", " + (b.type === "V" ? bRange(b) : SLOT_TXT[b.slot]);
    const text = cancel
      ? "Hola " + first + ",\n\nTu reserva queda cancelada:\n- " + typeTxt(b) + "\n- " + quando + "\n\nSi quieres otra hora, puedes reservarla aquí: " + SITE_URL() + "\n\nMonasFIT SALUD - IES MONASTIL"
      : "Hola " + first + ",\n\nTu reserva está registrada:\n- " + typeTxt(b) + "\n- " + quando + "\n- Lugar: Aula Ateca (IES Monastil)\n\nSi no puedes venir, cancélala desde la app, en el mismo dispositivo donde reservaste, para que otro compañero pueda usar la hora: " + SITE_URL() + "\n\nAdjuntamos un archivo para añadirla a tu calendario.\n\nMonasFIT SALUD - IES MONASTIL";
    await sendMail(to, name || b.teacher, (cancel ? "Reserva cancelada · " : "Reserva registrada · ") + typeTxt(b) + " · " + fmtLong(b.date), text, { ics: icsFor(b, cancel), icsName: cancel ? "cita-cancelada.ics" : "cita-monasfit.ics", kind: cancel ? "cancelacion" : "reserva" });
  } catch (e) { console.log("booking mail", String(e).slice(0, 160)); }
}
async function book(b) {
  const type = b && b.type;
  const date = str(b && b.date, 10);
  const slot = int(b && b.slot, 1, 6);
  if (!["E", "V"].includes(type)) fail("Elige entrenamiento o valoración.");
  if (!validDate(date) || !slot) fail("Fecha o franja no válida.");
  const ve = !!(b && b.ve) && type === "V"; // valoración + entrenamiento en la misma franja

  await runSweep();
  let mailTo = "";
  const res = await withLock(async () => {
    const [cfg, teams, teachers, bookings, settings] = await Promise.all(KEYS.map(read));
    // Con correos registrados, quien reserva se identifica con su correo corporativo.
    const emails = await read("emails");
    let name, tk, newEmail = null;
    if (Object.keys(emails.data).length) {
      const em = normEmail(b && b.email);
      if (!em || !EMAIL_RE.test(em) || em.length > 120) fail("Escribe tu correo corporativo completo.");
      mailTo = em;
      tk = emails.data[em];
      if (tk && teachers.data[tk]) name = teachers.data[tk].name;
      else {
        // Correo nuevo: puede unirse al proyecto si es del mismo dominio que los ya registrados
        // y no parece una errata de un correo existente.
        const [loc, dom] = em.split("@");
        const known = Object.keys(emails.data).map((e) => e.split("@"));
        if (!known.some((k) => k[1] === dom))
          fail("Ese correo no es del dominio del proyecto. Usa tu correo corporativo.");
        if (known.some((k) => k[1] === dom && editDist(k[0], loc) <= 1))
          fail("Ese correo se parece mucho a otro ya registrado. Revisa que esté bien escrito; si de verdad es el tuyo, pide al coordinador que te añada.");
        const nm = str(b && b.name, 60).trim().replace(/\s+/g, " ");
        if (nm.length < 2) fail("Es tu primera vez en el proyecto: escribe tu nombre y apellidos para unirte.", { needName: true });
        tk = tkeyOf(nm);
        if (teachers.data[tk]) fail("Ya hay alguien con ese nombre en el proyecto. Pide al coordinador que asocie tu correo.");
        // Alta nueva: el correo debe confirmarse antes de crear nada (evita altas falsas con correos ajenos).
        if (!(await store().get("verified/" + digest(em).toString("hex"), { type: "json" })))
          fail("Confirma tu correo para terminar.", { needVerify: true, vemail: em, vname: nm });
        name = nm;
        newEmail = em;
      }
    } else {
      name = str(b && b.name, 60).trim().replace(/\s+/g, " ");
      if (name.length < 2) fail("Escribe tu nombre.");
      tk = tkeyOf(name);
    }
    const st = settings.data;
    const now = madridNow();
    if (date < now.date) fail("Esa fecha ya ha pasado.");
    if (date > addDays(now.date, st.horizon)) fail("Todavía no se puede reservar tan adelante.");
    const wd = dow(date);
    if (wd < 1 || wd > 5) fail("Solo se reserva de lunes a viernes.");
    if (!((st.open[wd] || []).includes(slot)) || st.closed.includes(date) || st.closed.includes(date + "#" + slot)) fail("Esa franja no está disponible.");
    if (date === now.date && now.min >= SLOT_START_MIN[slot]) fail("Esa franja ya ha empezado.");

    const list = bookings.data;
    if (list.some((x) => x.tkey === tk && x.date === date && x.slot === slot)) fail("Ya tienes una reserva en esa franja.");
    if (list.filter((x) => x.tkey === tk && x.date >= now.date).length >= MAX_UPCOMING_PER_TEACHER)
      fail("Ya tienes muchas reservas próximas. Cancela alguna o pide ayuda al coordinador.");
    if (list.length >= 3900) fail("No se pueden guardar más reservas. Avisa al coordinador.");
    const here = list.filter((x) => x.date === date && x.slot === slot);
    if (here.length >= st.cap) fail("Esa franja está completa.");
    assignSubs(list);
    // Valoración + entrenamiento ocupa la franja entera: solo si en ella hay únicamente entrenamientos.
    if (ve && here.some((x) => x.type === "V")) fail("En esa franja ya hay una valoración, así que no cabe valoración + entrenamiento. Elige otra franja.");
    if (type === "V" && here.some((x) => x.type === "V" && x.ve)) fail("En esa franja ya hay una valoración con entrenamiento, que ocupa toda la hora.");
    let newSub = 0;
    if (type === "V") {
      const usedSub = new Set(here.filter((x) => x.type === "V" && (x.sub === 1 || x.sub === 2)).map((x) => x.sub));
      newSub = [1, 2].find((n) => !usedSub.has(n)) || 0;
      if (!newSub) fail("En esa franja ya hay 2 valoraciones (solo se pueden hacer 2 por hora). Elige otra franja.");
    }

    const tdata = { ...teachers.data };
    // Persona nueva en el proyecto: debe aceptar el consentimiento informado (datos de salud).
    if (!tdata[tk] && !(b && b.consent === true)) fail("Para unirte al proyecto debes leer y aceptar el consentimiento informado.", { needName: true, needConsent: true });
    const t = tdata[tk] ? { ...tdata[tk] } : { tkey: tk, name, valTeam: null, course: courseNow(), archived: false, needsVal: true, consent: { v: CONSENT_V, at: new Date().toISOString() }, ...(newEmail ? { self: true, joined: now.date } : {}) };
    let teachersDirty = !tdata[tk];
    if (t.archived) { t.archived = false; t.course = courseNow(); teachersDirty = true; }
    // Profesor nuevo: primero valoración y prescripción; hasta entonces no puede reservar entrenamiento guiado.
    if (type === "E" && t.needsVal) {
      const pr = await store().get("prescriptions/" + tk, { type: "json" });
      const fi = pr ? null : await readFicha(tk);
      const hasPresDoc = !!(fi && (fi.docs || []).some((d) => d.cat === "prescripcion"));
      if (!pr && !hasPresDoc) fail("Como es tu primera vez en el proyecto, primero te hacemos la valoración y el equipo te prepara la prescripción. Reserva una valoración; cuando tu prescripción esté lista podrás reservar entrenamientos.");
      delete t.needsVal; teachersDirty = true;
    }
    const av = t.avoid || [];
    if (t.valTeam && av.includes(t.valTeam)) { t.valTeam = null; teachersDirty = true; }
    const priorV = list.find((x) => x.tkey === tk && x.type === "V" && x.team && x.conf !== "pending" && !x.subst && !av.includes(x.team));
    if (!t.valTeam && priorV) { t.valTeam = priorV.team; teachersDirty = true; }
    const pendV = list.find((x) => x.tkey === tk && x.type === "V" && x.team && !x.subst && !av.includes(x.team));
    const vt = t.valTeam || (pendV && pendV.team) || null;
    if (type === "V" && vt) {
      // La valoración manda: si el equipo que valora al profesor está entrenando a esa hora, el entrenamiento pasa a otro equipo libre.
      const clash = here.filter((x) => x.team === vt);
      if (clash.length) {
        const busyT = new Set(here.map((x) => x.team).filter(Boolean));
        const ld = {};
        list.forEach((x) => { if (x.team) ld[x.team] = (ld[x.team] || 0) + 1; });
        const moves = [];
        for (const c of clash) {
          if (c.type !== "E") fail(`A ti te valora siempre el equipo ${vt}, que a esa hora ya tiene otra sesión. Elige otra franja.`);
          const dec = (c.declined || []).map((d) => d.t);
          let best = null;
          for (let tt = 1; tt <= TEAMS; tt++) {
            if (tt === vt || busyT.has(tt) || dec.includes(tt) || ((tdata[c.tkey] && tdata[c.tkey].avoid) || []).includes(tt)) continue;
            if (best === null || (ld[tt] || 0) < (ld[best] || 0)) best = tt;
          }
          if (!best) fail(`A ti te valora siempre el equipo ${vt}, que a esa hora está entrenando y no hay otro equipo libre para cubrir ese entrenamiento. Elige otra franja.`);
          busyT.add(best); ld[best] = (ld[best] || 0) + 1;
          moves.push([c, best]);
        }
        moves.forEach(([c, best]) => { c.team = best; c.subst = undefined; stampPending(c, Date.now()); });
      }
    }
    tdata[tk] = t;

    const id = randomBytes(5).toString("hex") + Date.now().toString(36);
    const nb = { id, date, slot, type, teacher: t.name || name, tkey: tk, team: null, createdAt: Date.now(), ...(type === "V" ? { sub: newSub } : {}), ...(ve ? { ve: true } : {}) };
    const all = [...list, nb];
    const ptr = Math.min(TEAMS, Math.max(1, Number(cfg.data.nextTeam) || 1));
    const plan = planAssign(all, tdata, ptr, new Set([id]));
    plan.assign.forEach((a) => { const x = all.find((y) => y.id === a.id); if (x) { x.team = a.team; x.subst = a.subst || undefined; stampPending(x, Date.now()); if (settleVal(x, tdata)) teachersDirty = true; } });
    if (!nb.team) fail("En esa franja no queda ningún equipo libre. Elige otra.");

    if (teachersDirty) await write("teachers", teachers, tdata);
    if (newEmail) await write("emails", emails, { ...emails.data, [newEmail]: tk });
    await write("config", cfg, { nextTeam: plan.ptr, updatedAt: Date.now() });
    await write("bookings", bookings, all);
    const token = randomBytes(18).toString("hex");
    await store().setJSON("tokens/" + id, { h: digest(token).toString("hex"), at: Date.now() });
    const tm = teams.data[nb.team];
    return { ok: true, token, booking: nb, members: (tm && tm.members) || "" };
  });
  await bookingMail("book", res.booking, mailTo, res.booking.teacher);
  return res;
}

/* ---------- Alta de profesorado nuevo con confirmación por correo ---------- */
const SIGNUP_TTL = 24 * 3600 * 1000;
async function startSignup(b, em, nm) {
  if (!(b && b.consent === true)) fail("Para unirte al proyecto debes leer y aceptar el consentimiento informado.", { needName: true, needConsent: true });
  if (!mailReady()) fail("Ahora mismo no se pueden enviar correos de confirmación. Pide al coordinador que te dé de alta.");
  // Límites: 3 correos por dirección y hora, 60 en total por hora
  const hr = Math.floor(Date.now() / 3600000);
  for (const [k, max, msg] of [["vrate/" + digest(em).toString("hex").slice(0, 24), 3, "Ya te hemos enviado varios correos. Revisa tu bandeja (y el spam) y espera una hora antes de pedir otro."], ["vrate/_all", 60, "Hay demasiadas altas ahora mismo. Inténtalo de nuevo más tarde."]]) {
    const r = (await store().get(k, { type: "json" })) || {};
    const n = r.h === hr ? r.n : 0;
    if (n >= max) fail(msg);
    await store().setJSON(k, { h: hr, n: n + 1 });
  }
  const token = randomBytes(16).toString("hex");
  const type = b.type === "V" ? "V" : "E";
  await store().setJSON("pending/" + digest(token).toString("hex"), { at: Date.now(), email: em, name: nm, type, ve: !!b.ve && type === "V", date: str(b.date, 10), slot: int(b.slot, 1, 6) });
  const first = nm.split(" ")[0];
  await sendMail(em, nm, "Confirma tu correo · MonasFIT SALUD",
    "Hola " + first + ",\n\nHas pedido unirte al proyecto MonasFIT SALUD del IES Monastil y reservar una cita. Para confirmar que este correo es tuyo y terminar la reserva, pulsa este enlace (vale 24 horas):\n\n" + SITE_URL() + "/?confirmar=" + token + "\n\nAl confirmarlo recibirás tu clave personal para abrir tu ficha de profesorado.\n\nSi no has sido tú, ignora este mensaje: no se creará nada.\n\nMonasFIT SALUD - IES MONASTIL",
    { kind: "alta" });
  return { ok: true, pending: true, email: em };
}
async function confirmSignup(token) {
  if (!/^[a-f0-9]{32}$/.test(token)) fail("Enlace no válido.");
  const hk = "pending/" + digest(token).toString("hex");
  const p = await store().get(hk, { type: "json" });
  if (!p || Date.now() - p.at > SIGNUP_TTL) fail("Este enlace ha caducado o ya se usó. Vuelve a reservar desde la aplicación.");
  await store().delete(hk);
  await store().setJSON("verified/" + digest(p.email).toString("hex"), { at: Date.now() });
  let res;
  try { res = await book({ email: p.email, name: p.name, type: p.type, ve: p.ve, date: p.date, slot: p.slot, consent: true }); }
  catch (e) {
    if (e instanceof Rule) fail("Tu correo ya está confirmado, pero la reserva que pediste ya no está disponible (" + e.message + ") Vuelve a reservar otra franja con tu correo.", { verified: true, email: p.email });
    throw e;
  }
  try { await store().delete("verified/" + digest(p.email).toString("hex")); } catch {}
  const tk = res.booking.tkey;
  const key = newKey();
  const salt = randomBytes(8).toString("hex");
  await store().setJSON("keys/" + tk, { s: salt, h: keyHash(salt, key), at: Date.now() });
  try {
    await sendMail(p.email, p.name, "Tu clave de ficha · MonasFIT SALUD",
      "Hola " + p.name.split(" ")[0] + ",\n\n¡Bienvenido/a al proyecto! Tu correo está confirmado.\n\nTu clave personal para abrir tu ficha de profesorado (con tus valoraciones y prescripciones) es:\n\n" + key + "\n\nGuárdala. La app te la pide al entrar en tu ficha, dentro de «Profesorado». Si la pierdes, el coordinador puede generarte otra.\n\nMonasFIT SALUD - IES MONASTIL",
      { kind: "clave" });
  } catch {}
  return { ...res, key, email: p.email };
}

async function cancel(b) {
  const id = str(b && b.id, 40);
  const token = str(b && b.token, 100);
  const mail = str(b && b.email, 120).trim().toLowerCase();
  if (!id || (!token && !mail)) fail("Falta la reserva.");
  let gone = null, goneTo = "";
  const res = await withLock(async () => {
    // Se puede cancelar con la llave de este dispositivo o, desde cualquier otro, con el correo del profesor al que pertenece la reserva
    const rec = token ? await store().get("tokens/" + id, { type: "json" }) : null;
    const tokOk = !!(rec && rec.h && timingSafeEqual(Buffer.from(rec.h), Buffer.from(digest(token).toString("hex"))));
    const [teachers, bookings] = await Promise.all([read("teachers"), read("bookings")]);
    const bk = bookings.data.find((x) => x.id === id);
    if (!bk) fail("Esa reserva ya no existe.");
    let mailOk = false;
    if (!tokOk && mail) { const em = await read("emails"); mailOk = em.data[mail] === bk.tkey; }
    if (!tokOk && !mailOk) fail("No puedes cancelar esta reserva: el correo no coincide con el de quien la hizo. Pide ayuda al coordinador.");
    if (bk.date < madridNow().date) fail("No se pueden cancelar reservas pasadas.");
    gone = bk;
    try { const em = await read("emails"); goneTo = Object.keys(em.data).find((e) => em.data[e] === bk.tkey) || ""; } catch {}
    const rest = bookings.data.filter((x) => x.id !== id);
    await write("bookings", bookings, rest);
    if (bk.type === "V" && !rest.some((x) => x.tkey === bk.tkey && x.type === "V")) {
      const t = teachers.data[bk.tkey];
      if (t && t.valTeam === bk.team && !bk.subst) await write("teachers", teachers, { ...teachers.data, [bk.tkey]: { ...t, valTeam: null } });
    }
    if (bk.type === "E" && bk.team && !rest.some((x) => x.type === "E" && x.createdAt > bk.createdAt)) {
      // Era el último entrenamiento asignado: el turno vuelve a ese equipo (no se "gasta" la rotación).
      const cfg = await read("config");
      await write("config", cfg, { nextTeam: bk.team, updatedAt: Date.now() });
    }
    await store().delete("tokens/" + id);
    return { ok: true };
  });
  await bookingMail("cancel", gone, goneTo, gone && gone.teacher);
  return res;
}

/* ---------- Fichas personales del profesorado (clave propia) ---------- */
const KEY_ALPHA = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // sin I, L, O, 0, 1 para no confundir
const newKey = () => { let k = ""; for (const x of randomBytes(6)) k += KEY_ALPHA[x % KEY_ALPHA.length]; return k; };
const normKey = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const keyHash = (salt, k) => createHash("sha256").update(salt + ":" + normKey(k)).digest("hex");
const TKEY_RE = /^[a-z0-9-]{1,80}$/;
const MAX_DOC = 4 * 1024 * 1024;
const DOC_CATS = ["valoracion", "parq", "prescripcion", "nutricion", "consentimiento", "menu", "otro"];
const DOC_TYPES = {
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
  txt: "text/plain; charset=utf-8", docx: "application/octet-stream", xlsx: "application/octet-stream",
};

// Equipo que entrena (o ha entrenado) a un profesor: solo consulta su ficha.
const trains = (tkey, team, bookings) => bookings.some((b) => b.tkey === tkey && b.team === team && b.conf !== "pending" && (b.type === "E" || b.subst));

// Clave de equipo (alumnado). Si el equipo aún no tiene clave, el acceso sigue abierto como antes.
async function teamAuth(req, team, count) {
  if (!team) return false;
  const s = store();
  const rec = await s.get("teamkeys/" + team, { type: "json" });
  if (!rec) return true;
  const kp = req.headers.get("x-team-key");
  if (!kp) return false;
  const now = Date.now();
  const at = await s.get("att/team-" + team, { type: "json" });
  if (at && at.until > now) fail("Demasiados intentos. Espera 15 minutos.");
  const a = Buffer.from(rec.h), b = Buffer.from(keyHash(rec.s, kp));
  if (a.length === b.length && timingSafeEqual(a, b)) {
    if (at) { try { await s.delete("att/team-" + team); } catch {} }
    return true;
  }
  if (count) {
    const n = ((at && at.n) || 0) + 1;
    await s.setJSON("att/team-" + team, n >= 8 ? { n: 0, until: now + 15 * 60000 } : { n, until: 0 });
  }
  return false;
}

// Devuelve "admin", "key" (clave del profesor), "team" (equipo que lo valora) o "trainer" (equipo que lo entrena, solo lectura).
async function fichaAccess(req, tkey, admin) {
  if (!TKEY_RE.test(tkey || "")) fail("Profesor no válido.");
  if (admin) return "admin";
  const kp = req.headers.get("x-tpass");
  if (kp) {
    const s = store();
    const now = Date.now();
    const at = await s.get("att/" + tkey, { type: "json" });
    if (at && at.until > now) fail("Demasiados intentos. Espera unos minutos y vuelve a probar.");
    const rec = await s.get("keys/" + tkey, { type: "json" });
    if (!rec) fail("Este profesor aún no tiene clave. Pídesela al coordinador.");
    const a = Buffer.from(rec.h), b = Buffer.from(keyHash(rec.s, kp));
    if (a.length === b.length && timingSafeEqual(a, b)) {
      if (at) { try { await s.delete("att/" + tkey); } catch {} }
      return "key";
    }
    const n = ((at && at.n) || 0) + 1;
    await s.setJSON("att/" + tkey, n >= 5 ? { n: 0, until: now + 15 * 60000 } : { n, until: 0 });
    fail(n >= 5 ? "Demasiados intentos. Espera 15 minutos." : "Clave incorrecta.");
  }
  const team = int(req.headers.get("x-team"), 1, TEAMS);
  if (team) {
    /* Cualquier equipo con su clave puede abrir, descargar, subir y borrar en la ficha de cualquier profesor
       (así otro equipo puede cubrir una valoración o prescripción que no se hizo). */
    if (await teamAuth(req, team, true)) return "team";
    fail("La clave de tu equipo no es válida. Vuelve a elegir tu equipo e introdúcela.");
  }
  fail("No tienes acceso a esta ficha.");
}

// Envía al correo del profesor el documento que acaban de subir a su ficha. Devuelve el correo si se envió.
const MAIL_DOC_MAX = 2.8 * 1024 * 1024; // Brevo admite ~4 MB por correo y el adjunto engorda un tercio al codificarse
const CAT_TXT = { valoracion: "valoración corporal", parq: "PAR-Q", prescripcion: "prescripción de entrenamiento", menu: "tu menú de nutrición", nutricion: "cuestionario de nutrición", consentimiento: "consentimiento de nutrición", otro: "documento" };
async function mailDocToTeacher(tkey, doc) {
  if (!process.env.BREVO_API_KEY || !process.env.MAIL_SENDER) return "";
  const emails = await read("emails");
  const to = Object.keys(emails.data).find((e) => emails.data[e] === tkey);
  if (!to) return "";
  const teachers = await read("teachers");
  const t = teachers.data[tkey] || {};
  const first = String(t.name || "").split(" ")[0];
  const what = CAT_TXT[doc.cat] || CAT_TXT.otro;
  const attach = doc.buf.byteLength <= MAIL_DOC_MAX;
  const text = "Hola " + first + ",\n\nEl alumnado de MonasFIT Salud ha subido a tu ficha: " + what + " (" + doc.name + ").\n\n" +
    (attach ? "Te lo adjuntamos en este correo. También lo tienes siempre en tu ficha, en la pestaña Profesorado de la aplicación:" : "El archivo es demasiado grande para adjuntarlo, pero puedes descargarlo desde tu ficha, en la pestaña Profesorado de la aplicación:") +
    "\n\n" + SITE_URL() + "\n\nEste documento contiene datos de salud: guárdalo en un lugar seguro y no lo reenvíes.\n\nMonasFIT SALUD - IES MONASTIL";
  await sendMail(to, t.name, "MonasFIT Salud: nuevo documento en tu ficha (" + what + ")", text, { kind: "documento", ...(attach ? { files: [{ name: doc.name, buf: doc.buf }] } : {}) });
  return to;
}
const EMPTY_FICHA = () => ({ valoraciones: [], entrevista: {}, docs: [], updatedAt: 0 });
const readFicha = async (tkey) => {
  const f = await store().get("ficha/" + tkey, { type: "json" });
  return { ...EMPTY_FICHA(), ...(f || {}), tkey };
};
const num = (v, a, b) => {
  if (v === "" || v == null) return null;
  const n = Number(String(v).replace(",", "."));
  return Number.isFinite(n) && n >= a && n <= b ? Math.round(n * 10) / 10 : null;
};
const ENTREVISTA = ["objetivo", "salud", "lesiones", "actividad", "habitos", "disponibilidad", "notas"];
function cleanValoraciones(v) {
  if (!Array.isArray(v)) return null;
  return v.slice(0, 60).map((x) => ({
    id: str(x && x.id, 20) || randomBytes(4).toString("hex"),
    date: x && validDate(str(x.date, 10)) ? x.date : "",
    peso: num(x && x.peso, 20, 300),
    talla: num(x && x.talla, 100, 230),
    grasa: num(x && x.grasa, 1, 70),
    musculo: num(x && x.musculo, 10, 80),
    cintura: num(x && x.cintura, 40, 200),
    notas: str(x && x.notas, 600).trim(),
  }));
}
function cleanEntrevista(v) {
  const out = {};
  const src = v && typeof v === "object" ? v : {};
  for (const k of ENTREVISTA) out[k] = str(src[k], 1500).trim();
  return out;
}

async function readJson(req) { try { return await req.json(); } catch { fail("Petición no válida."); } }

// ---- Ranking MonasFIT (datos de la báscula Tanita leídos en el navegador al subir el PDF) ----
const rnum = (v, a, b) => { const n = Number(v); return Number.isFinite(n) && n >= a && n <= b ? Math.round(n * 100) / 100 : null; };
function cleanTanita(raw) {
  let o;
  try { o = JSON.parse(Buffer.from(String(raw).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")); } catch { return null; }
  if (!o || typeof o !== "object") return null;
  const row = (r) => (r && rnum(r.peso, 20, 300) != null && rnum(r.musculo, 10, 200) != null && rnum(r.grasa, 1, 70) != null
    ? { peso: rnum(r.peso, 20, 300), musculo: rnum(r.musculo, 10, 200), grasa: rnum(r.grasa, 1, 70) } : null);
  const rows = (Array.isArray(o.r) ? o.r : []).slice(0, 13).map((r) => { const x = row(r); return x && validDate(str(r.date, 10)) ? { date: r.date, ...x } : null; }).filter(Boolean);
  const last = { date: validDate(str(o.d, 10)) ? o.d : "", peso: rnum(o.p, 20, 300), grasa: rnum(o.g, 1, 70), musculo: rnum(o.m, 10, 200), edadMet: rnum(o.a, 5, 100), visc: rnum(o.v, 1, 59) };
  if (!last.date || last.peso == null || last.grasa == null || last.musculo == null) return null;
  return { age: rnum(o.e, 10, 100), init: row(o.i), rows, last };
}
function mergeTanita(old, nu) {
  const o = old || { rows: [], init: null, last: null };
  const map = {};
  for (const r of o.rows || []) map[r.date] = r;
  for (const r of nu.rows) map[r.date] = r;
  const rows = Object.values(map).sort((a, b) => (a.date < b.date ? -1 : 1)).slice(-60);
  const init = o.init || nu.init || (rows[0] ? { peso: rows[0].peso, musculo: rows[0].musculo, grasa: rows[0].grasa } : null);
  const last = !o.last || nu.last.date >= o.last.date ? nu.last : o.last;
  return { rows, init, last, age: nu.age || o.age || null, at: Date.now() };
}
const RANK_TTL = 6 * 3600000;
const RANK_CATS = [
  { id: "musculo", title: "Más masa muscular ganada", unit: "" },
  { id: "grasa", title: "Más grasa reducida", unit: "" },
  { id: "entrenos", title: "Más entrenamientos realizados", unit: "entrenamientos" },
  { id: "constante", title: "Más constante en las valoraciones", unit: "valoraciones" },
];
async function computeRanking() {
  const [teachers, bookings] = await Promise.all([read("teachers"), read("bookings")]);
  const now = madridNow();
  const entries = { musculo: [], grasa: [], entrenos: [], constante: [] };
  let n = 0;
  await Promise.all(Object.keys(teachers.data).map(async (tk) => {
    const t = teachers.data[tk];
    if (!t || t.archived) return;
    const f = await store().get("ficha/" + tk, { type: "json" });
    if (!f || !f.rank || !f.rank.on) return;
    n++;
    const tn = f.tanita;
    if (tn && tn.init && tn.rows && tn.rows.length) {
      const lastRow = tn.rows[tn.rows.length - 1];
      const dm = (lastRow.musculo - tn.init.musculo) / tn.init.musculo * 100;
      const dg = tn.init.grasa - lastRow.grasa;
      if (dm > 0.05) entries.musculo.push({ tk, name: t.name, v: dm });
      if (dg > 0.05) entries.grasa.push({ tk, name: t.name, v: dg });
      if (tn.rows.length >= 2) entries.constante.push({ tk, name: t.name, v: tn.rows.length });
    }
    const ent = bookings.data.filter((b) => b.tkey === tk && b.type === "E" && b.team && b.conf !== "pending" && (b.date < now.date || (b.date === now.date && bEnd(b) <= now.min))).length;
    if (ent > 0) entries.entrenos.push({ tk, name: t.name, v: ent });
  }));
  const cats = {};
  for (const id of Object.keys(entries)) {
    const L = entries[id].sort((a, b) => b.v - a.v || String(a.name).localeCompare(String(b.name), "es"));
    cats[id] = L.map((e) => ({ tk: e.tk, name: e.name, v: Math.round(e.v * 100) / 100, pos: 1 + L.filter((x) => x.v > e.v).length }));
  }
  const rec = { at: Date.now(), n, cats };
  await store().setJSON("rankcache", rec);
  return rec;
}
async function rankView(tk, admin) {
  let c = await store().get("rankcache", { type: "json" });
  if (!c || Date.now() - c.at > RANK_TTL) c = await computeRanking();
  const out = RANK_CATS.map((cat) => {
    const L = c.cats[cat.id] || [];
    const top = L.filter((e) => e.pos <= 3).map((e) => ({ pos: e.pos, name: e.name }));
    const mine = tk ? L.find((e) => e.tk === tk) : null;
    let me = null;
    if (mine) {
      me = { pos: mine.pos };
      if ((cat.id === "entrenos" || cat.id === "constante") && mine.pos > 3) {
        const minPod = Math.min(...L.filter((e) => e.pos <= 3).map((e) => e.v));
        me.gap = Math.max(1, Math.round(minPod - mine.v));
      }
    }
    return { id: cat.id, title: cat.title, unit: cat.unit, top, me, n: L.length };
  });
  return { cats: out, n: c.n, at: c.at };
}

async function fichaRoutes(route, req, url, admin) {
  const q = (n) => str(url.searchParams.get(n), 120);
  if (route === "fichas-resumen" && req.method === "GET") {
    if (!admin) fail("Solo el coordinador puede ver este resumen.");
    const teachers = await read("teachers");
    return json({ sum: await docSummary(teachers.data), at: Date.now() });
  }
  if (route === "rank-opt" && req.method === "POST") {
    const b = await readJson(req);
    const tkey = str(b && b.tkey, 80);
    const role = await fichaAccess(req, tkey, admin);
    if (role !== "key") fail("Solo el propio profesor puede apuntarse o darse de baja del ranking, desde su ficha y con su clave.");
    return withLock(async () => {
      const old = await readFicha(tkey);
      const rec = { ...old, rank: { on: !!(b && b.on), at: Date.now() }, updatedAt: old.updatedAt };
      await store().setJSON("ficha/" + tkey, rec);
      try { await store().delete("rankcache"); } catch {}
      return json({ ok: true, rank: rec.rank });
    });
  }
  if (route === "tanita-set" && req.method === "POST") {
    const b = await readJson(req);
    const tkey = str(b && b.tkey, 80);
    const role = await fichaAccess(req, tkey, admin);
    if (role === "trainer") fail("Sin permiso.");
    const done = Array.isArray(b && b.done) ? b.done.map((x) => str(x, 40)).filter(Boolean).slice(0, 40) : [];
    const tn = b && b.tn ? cleanTanita(str(b.tn, 3000)) : null;
    return withLock(async () => {
      const old = await readFicha(tkey);
      const rec = { ...old, tnDone: Array.from(new Set([...(old.tnDone || []), ...done])).slice(-80), updatedAt: old.updatedAt };
      if (tn) rec.tanita = mergeTanita(old.tanita, tn);
      await store().setJSON("ficha/" + tkey, rec);
      if (tn) { try { await store().delete("rankcache"); } catch {} }
      return json({ ok: true, tanita: tn ? "ok" : "no" });
    });
  }
  // Notas de los equipos en la ficha de cada profesor (cargas, molestias, cambios de rutina)
  if (route === "note-list" && req.method === "GET") {
    const tkey = q("tkey");
    await fichaAccess(req, tkey, admin);
    const items = (await store().get("notes/" + tkey, { type: "json" })) || [];
    const tm = (await read("teams")).data || {};
    const teams = {};
    for (const n of items) if (!teams[n.team]) teams[n.team] = str(tm[n.team] && tm[n.team].members, 120);
    return json({ items, teams });
  }
  if ((route === "note-save" || route === "note-resolve" || route === "note-del") && req.method === "POST") {
    const b = await readJson(req);
    const tkey = str(b && b.tkey, 80);
    const role = await fichaAccess(req, tkey, admin);
    const myTeam = role === "team" ? int(req.headers.get("x-team"), 1, TEAMS) : null;
    if (route === "note-save" && role !== "team" && role !== "admin") fail("Solo los equipos pueden dejar notas.");
    if (route === "note-del" && role !== "team" && role !== "admin") fail("Solo el equipo que la escribió o la coordinación pueden borrar una nota.");
    return withLock(async () => {
      const list = (await store().get("notes/" + tkey, { type: "json" })) || [];
      const id = str(b && b.id, 40);
      const i = id ? list.findIndex((x) => x.id === id) : -1;
      if (route !== "note-save" && i < 0) fail("Esa nota ya no existe.");
      if (route === "note-save") {
        const text = str(b && b.text, 300).trim();
        if (!text) fail("Escribe la nota.");
        const kind = NOTE_KINDS.includes(b && b.kind) ? b.kind : "otra";
        const team = role === "admin" ? int(b && b.team, 1, TEAMS) : myTeam;
        if (!team) fail("Elige el equipo.");
        if (i >= 0) {
          if (role !== "admin" && list[i].team !== myTeam) fail("Solo el equipo que escribió la nota puede editarla.");
          list[i] = { ...list[i], kind, text, edited: Date.now() };
        } else {
          if (list.length >= 200) fail("Esta ficha tiene demasiadas notas. Pide a la coordinación que borre las antiguas.");
          list.unshift({ id: randomBytes(5).toString("hex"), team, date: madridNow().date, kind, text, resolved: false, at: Date.now() });
        }
      } else if (route === "note-resolve") {
        list[i] = { ...list[i], resolved: !!(b && b.resolved), resolvedAt: Date.now(), resolvedBy: role === "admin" ? "coordinación" : role === "key" ? "profesor" : "equipo " + myTeam };
      } else {
        if (role !== "admin" && list[i].team !== myTeam) fail("Solo el equipo que escribió la nota puede borrarla.");
        list.splice(i, 1);
      }
      await store().setJSON("notes/" + tkey, list);
      const idx = (await store().get("noteidx", { type: "json" })) || {};
      const n = list.filter((x) => x.kind === "molestia" && !x.resolved).length;
      if (n) idx[tkey] = n; else delete idx[tkey];
      await store().setJSON("noteidx", idx);
      const tm = (await read("teams")).data || {};
      const teams = {};
      for (const x of list) if (!teams[x.team]) teams[x.team] = str(tm[x.team] && tm[x.team].members, 120);
      return json({ ok: true, items: list, teams });
    });
  }
  if (route === "ranking-top" && req.method === "GET") {
    const v = await rankView("", false);
    return json({ cats: v.cats.map((c) => ({ id: c.id, title: c.title, top: c.top })), n: v.n, at: v.at });
  }
  if (route === "ranking" && req.method === "GET") {
    const tkey = q("tkey");
    if (admin) return json({ participating: true, admin: true, ...(await rankView("", true)) });
    const role = await fichaAccess(req, tkey, admin);
    if (role !== "key" && role !== "admin") fail("El ranking solo lo ve cada profesor desde su ficha.");
    if (role === "key") {
      const f = await readFicha(tkey);
      if (!(f.rank && f.rank.on)) return json({ participating: false });
      return json({ participating: true, ...(await rankView(tkey, false)) });
    }
    return json({ participating: true, admin: true, ...(await rankView("", true)) });
  }
  if (route === "weekly-get" && req.method === "GET") {
    if (!admin) fail("Solo el coordinador.");
    const cfg = (await store().get("weeklycfg", { type: "json" })) || {};
    const st = (await store().get("weeklystate", { type: "json" })) || {};
    return json({ ready: mailReady(), to: cfg.to || "", lastDay: st.day || "" });
  }
  if (route === "weekly-save" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador.");
    const b = await readJson(req);
    const list = [...new Set(str(b && b.to, 400).toLowerCase().split(/[,;\s]+/).filter(Boolean))];
    if (list.length > 5) fail("Máximo 5 correos.");
    if (list.some((x) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x))) fail("Escribe correos válidos, separados por comas.");
    const to = list.join(", ");
    await store().setJSON("weeklycfg", { to });
    return json({ ok: true, to });
  }
  if (route === "weekly-send" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador.");
    if (!mailReady()) fail("Falta configurar BREVO_API_KEY y MAIL_SENDER en Netlify.");
    const cfg = (await store().get("weeklycfg", { type: "json" })) || {};
    if (!cfg.to) fail("Guarda primero el correo de destino.");
    try { await sendWeekly(true); } catch (e) { fail("No se pudo enviar: " + String(e.message || e).slice(0, 200)); }
    return json({ ok: true });
  }
  if (route === "backup-list" && req.method === "GET") {
    if (!admin) fail("Solo el coordinador.");
    return json({ copies: await listBackups(), keep: BACKUP_KEEP });
  }
  if (route === "backup-now" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador.");
    const r = await makeBackup("manual");
    return json({ ok: true, ...r, copies: await listBackups() });
  }
  if (route === "backup-get" && req.method === "GET") {
    if (!admin) fail("Solo el coordinador.");
    const name = str(url.searchParams.get("name"), 80);
    if (!/^copia-[\w.-]+\.json$/.test(name)) fail("Nombre de copia no válido.");
    const t = await backupStore().get(name, { type: "text" });
    if (!t) return json({ error: "No existe esa copia." }, 404);
    return new Response(t, { headers: { "content-type": "application/json; charset=utf-8", "content-disposition": "attachment; filename=\"" + name + "\"", "cache-control": "no-store" } });
  }
  if (route === "backup-restore" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador.");
    const b = await readJson(req);
    const name = str(b && b.name, 80);
    if (!/^copia-[\w.-]+\.json$/.test(name) || !b || b.confirm !== true) fail("Falta confirmar la restauración.");
    const t = await backupStore().get(name, { type: "text" });
    if (!t) fail("No existe esa copia.");
    let obj; try { obj = JSON.parse(t); } catch { fail("La copia está dañada."); }
    if (!obj || obj.app !== "monasfit-salud" || !obj.data) fail("La copia no es válida.");
    const safety = await makeBackup("antes-restaurar");
    let n = 0;
    await withLock(async () => {
      const s = store();
      for (const [k, v] of Object.entries(obj.data)) {
        if (BACKUP_SKIP(k)) continue;
        let val = v;
        if (val && typeof val === "object" && "rev" in val && typeof val.rev === "number") {
          const cur = await s.get(k, { type: "json" });
          val = { ...val, rev: Math.max(val.rev, (cur && typeof cur.rev === "number" ? cur.rev : 0)) + 1 };
        }
        await s.setJSON(k, val); n++;
      }
    });
    return json({ ok: true, restored: n, safety: safety.name, copies: await listBackups() });
  }
  if (route === "mail-status" && req.method === "GET") {
    if (!admin) fail("Solo el coordinador.");
    const st = (await store().get("mailstate", { type: "json" })) || { day: "", sent: {} };
    const tg = await mailTargets();
    const tpl = await getMailTpl();
    const mcfg = (await store().get("mailcfg", { type: "json" })) || {};
    return json({ ready: mailReady(), sender: mailReady() ? process.env.MAIL_SENDER : "", confirm: mcfg.confirm !== false, day: mcfg.day !== false, dayE: mcfg.dayE === true, rate: mcfg.rate !== false, tpl, defaults: MAIL_DEFAULT, lastDay: st.day, targets: tg.map((x) => ({ name: x.name, email: x.email, state: x.info.state, days: x.info.days, due: x.info.due, sent: st.sent[x.tk] === x.info.due })) });
  }
  if (route === "notice-save" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador.");
    const b = await readJson(req);
    const title = str(b && b.title, 120).trim(), text = str(b && b.text, 1500).trim();
    if (!title || !text) fail("Escribe un título y el texto del aviso.");
    const level = b && b.level === "warn" ? "warn" : "info";
    const from = isoDay(b && b.from), to = isoDay(b && b.to);
    if (from && to && to < from) fail("La fecha final es anterior a la inicial.");
    const list = await readNotices();
    const id = str(b && b.id, 40);
    const i = id ? list.findIndex((x) => x.id === id) : -1;
    const item = { id: i >= 0 ? id : randomBytes(5).toString("hex"), title, text, level, from, to, at: Date.now() };
    if (i >= 0) list[i] = item; else { if (list.length >= NOTICE_MAX) fail("Hay demasiados avisos. Borra alguno antiguo."); list.unshift(item); }
    await store().setJSON("notices", list);
    return json({ ok: true, notices: await noticesFor(true) });
  }
  if (route === "notice-del" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador.");
    const b = await readJson(req);
    const id = str(b && b.id, 40);
    await store().setJSON("notices", (await readNotices()).filter((x) => x.id !== id));
    return json({ ok: true, notices: await noticesFor(true) });
  }
  if (route === "doc-control" && req.method === "GET") {
    if (!admin) fail("Solo el coordinador.");
    return json({ rows: await docControl() });
  }
  if (route === "anec-list" && req.method === "GET") {
    if (!admin) fail("Solo el coordinador.");
    return json({ items: (await store().get("anec", { type: "json" })) || [] });
  }
  if (route === "anec-save" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador.");
    const b = await readJson(req);
    const text = str(b && b.text, 800).trim();
    if (!text) fail("Escribe qué ha pasado.");
    const team = int(b && b.team, 1, TEAMS);
    if (!team) fail("Elige el equipo.");
    const kind = ANEC_KINDS.includes(b && b.kind) ? b.kind : "otro";
    const list = (await store().get("anec", { type: "json" })) || [];
    const id = str(b && b.id, 40);
    const i = id ? list.findIndex((x) => x.id === id) : -1;
    const item = { id: i >= 0 ? id : randomBytes(5).toString("hex"), team, date: isoDay(b && b.date) || madridNow().date, kind, who: str(b && b.who, 80).trim(), text, at: Date.now() };
    if (i >= 0) list[i] = item; else { if (list.length >= 3000) fail("El registro está lleno. Descarga una copia y borra anotaciones antiguas."); list.unshift(item); }
    await store().setJSON("anec", list);
    return json({ ok: true, items: list });
  }
  if (route === "anec-del" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador.");
    const b = await readJson(req);
    const id = str(b && b.id, 40);
    const list = ((await store().get("anec", { type: "json" })) || []).filter((x) => x.id !== id);
    await store().setJSON("anec", list);
    return json({ ok: true, items: list });
  }
  if (route === "mail-log" && req.method === "GET") {
    if (!admin) fail("Solo el coordinador.");
    return json(await readMailLog(150));
  }
  if (route === "mail-cfg" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador.");
    const b = await readJson(req);
    const cfg = (await store().get("mailcfg", { type: "json" })) || {};
    if (b && typeof b.confirm === "boolean") cfg.confirm = b.confirm;
    if (b && typeof b.day === "boolean") cfg.day = b.day;
    if (b && typeof b.dayE === "boolean") cfg.dayE = b.dayE;
    if (b && typeof b.rate === "boolean") cfg.rate = b.rate;
    await store().setJSON("mailcfg", cfg);
    return json({ ok: true, confirm: cfg.confirm !== false, day: cfg.day !== false, dayE: cfg.dayE === true, rate: cfg.rate !== false });
  }
  if (route === "mail-tpl" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador.");
    const b = await readJson(req);
    if (b && b.reset) { await store().delete("mailtpl"); return json({ ok: true, tpl: await getMailTpl() }); }
    const t = { subject: str(b && b.subject, 150).trim(), soon: str(b && b.soon, 4000).trim(), late: str(b && b.late, 4000).trim() };
    if (!t.subject || !t.soon || !t.late) fail("El asunto y los dos textos no pueden estar vacíos.");
    await store().setJSON("mailtpl", t);
    return json({ ok: true, tpl: await getMailTpl() });
  }
  if (route === "mail-test" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador.");
    if (!mailReady()) fail("Falta configurar BREVO_API_KEY y MAIL_SENDER en Netlify.");
    const b = await readJson(req);
    const to = str(b && b.to, 120).trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) fail("Escribe un correo válido.");
    const demo = { days: 7, due: addDays(madridNow().date, 7) };
    const tpl = await getMailTpl();
    try { await sendMail(to, "", "PRUEBA · " + fillTpl(tpl.subject, "Profesor", demo), dueMailText("Profesor", demo, tpl), { kind: "prueba" }); } catch (e) { fail("No se pudo enviar: " + String(e.message || e).slice(0, 200)); }
    return json({ ok: true });
  }
  if (route === "import-teachers" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador puede importar profesorado.");
    const b = await readJson(req);
    const items = Array.isArray(b && b.items) ? b.items.slice(0, 300) : [];
    if (!items.length) fail("No hay profesores que importar.");
    return withLock(async () => {
      const [teachers, emails] = await Promise.all([read("teachers"), read("emails")]);
      const tdata = { ...teachers.data }, edata = { ...emails.data };
      let added = 0, updated = 0;
      const errors = [];
      for (const it of items) {
        const name = str(it && it.name, 80).trim().replace(/\s+/g, " ");
        if (name.length < 2) { errors.push("Falta el nombre en una línea."); continue; }
        const tk = tkeyOf(name);
        const em = normEmail(it.email);
        if (em && (!EMAIL_RE.test(em) || em.length > 120)) { errors.push(name + ": el correo no es válido."); continue; }
        if (em && edata[em] && edata[em] !== tk) { errors.push(name + ": ese correo ya es de " + ((tdata[edata[em]] || {}).name || edata[em]) + "."); continue; }
        const team = it.team ? int(it.team, 1, TEAMS) : null;
        const old = tdata[tk];
        const t = old ? { ...old } : { tkey: tk, name, valTeam: null, course: "", archived: false };
        if (!t.course) t.course = courseNow();
        t.archived = false;
        if (team) t.valTeam = team;
        tdata[tk] = t;
        if (em) {
          for (const k of Object.keys(edata)) if (edata[k] === tk && k !== em) delete edata[k];
          edata[em] = tk;
        }
        old ? updated++ : added++;
      }
      if (added || updated) {
        await write("teachers", teachers, tdata);
        await write("emails", emails, edata);
      }
      return json({ ok: true, added, updated, errors });
    });
  }
  if (route === "teacher-email" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador puede cambiar correos.");
    const b = await readJson(req);
    const tkey = str(b && b.tkey, 80), em = normEmail(b && b.email);
    if (!TKEY_RE.test(tkey)) fail("Profesor no válido.");
    if (em && (!EMAIL_RE.test(em) || em.length > 120)) fail("El correo no es válido.");
    return withLock(async () => {
      const [teachers, emails] = await Promise.all([read("teachers"), read("emails")]);
      if (!teachers.data[tkey]) fail("Ese profesor no existe.");
      const edata = { ...emails.data };
      if (em && edata[em] && edata[em] !== tkey) fail("Ese correo ya es de " + ((teachers.data[edata[em]] || {}).name || edata[em]) + ".");
      for (const k of Object.keys(edata)) if (edata[k] === tkey) delete edata[k];
      if (em) edata[em] = tkey;
      await write("emails", emails, edata);
      return json({ ok: true });
    });
  }
  if (route === "ficha-key" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador puede generar claves.");
    const b = await readJson(req);
    const tkey = str(b && b.tkey, 80);
    if (!TKEY_RE.test(tkey)) fail("Profesor no válido.");
    let key = newKey();
    if (b && b.key != null && b.key !== "") {          // clave elegida por el coordinador
      const nk = normKey(b.key);
      if (nk.length < 6 || nk.length > 24) fail("La clave debe tener entre 6 y 24 letras o números.");
      key = nk;
    }
    const salt = randomBytes(8).toString("hex");
    await store().setJSON("keys/" + tkey, { s: salt, h: keyHash(salt, key), at: Date.now() });
    try { await store().delete("att/" + tkey); } catch {}
    return json({ ok: true, key });
  }
  if (route === "team-key" && req.method === "POST") {
    if (!admin) fail("Solo el coordinador puede generar claves de equipo.");
    const b = await readJson(req);
    const team = int(b && b.team, 1, TEAMS);
    if (!team) fail("Equipo no válido.");
    let key = "EQUIPO" + team + "-" + String(1000 + (randomBytes(2).readUInt16BE() % 9000));
    if (b && b.key != null && b.key !== "") {
      const nk = normKey(b.key);
      if (nk.length < 6 || nk.length > 24) fail("La clave debe tener entre 6 y 24 letras o números.");
      key = nk;
    }
    const salt = randomBytes(8).toString("hex");
    await store().setJSON("teamkeys/" + team, { s: salt, h: keyHash(salt, key), at: Date.now() });
    try { await store().delete("att/team-" + team); } catch {}
    return json({ ok: true, team, key });
  }
  if (route === "team-check" && req.method === "POST") {
    const b = await readJson(req);
    const team = int(b && b.team, 1, TEAMS);
    if (!team) fail("Equipo no válido.");
    const fake = new Request("http://x", { headers: { "x-team-key": String((b && b.key) || "") } });
    if (!(await teamAuth(fake, team, true))) fail("Clave incorrecta.");
    return json({ ok: true });
  }
  if (route === "ficha" && req.method === "GET") {
    const tkey = q("tkey");
    const role = await fichaAccess(req, tkey, admin);
    const [ficha, presc, teachers, bookings, ratings] = await Promise.all([readFicha(tkey), store().get("prescriptions/" + tkey, { type: "json" }), read("teachers"), read("bookings"), store().get("ratings/" + tkey, { type: "json" })]);
    const t = teachers.data[tkey];
    const mine = role === "key" || role === "admin";
    return json({ role, name: (t && t.name) || tkey, ficha, prescription: presc || null, ...(mine ? { rateTeams: rateList(t, tkey, bookings.data, ratings || {}), ratings: ratings || {} } : {}) });
  }
  if (route === "rate" && req.method === "POST") {
    const b = await readJson(req);
    const tkey = str(b && b.tkey, 80);
    const role = await fichaAccess(req, tkey, admin);
    if (role === "team" || role === "trainer") fail("Solo el profesor puede valorar a los equipos.");
    const kind = b && b.kind, team = int(b && b.team, 1, TEAMS);
    if (!["V", "E"].includes(kind) || !team) fail("Equipo no válido.");
    const date = str(b && b.date, 10);
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) fail("Fecha no válida.");
    if (kind === "E" && !date) fail("Falta la fecha del entrenamiento.");
    const scores = {};
    for (const id of RATE_ITEMS[kind]) {
      const n = int(b && b.scores && b.scores[id], 1, 5);
      if (!n) fail("Puntúa todos los apartados de 1 a 5 estrellas.");
      scores[id] = n;
    }
    const stars = Math.round((Object.values(scores).reduce((a, n) => a + n, 0) / RATE_ITEMS[kind].length) * 100) / 100;
    const [teachers, bookings] = await Promise.all([read("teachers"), read("bookings")]);
    if (!rateTeams(teachers.data[tkey], tkey, bookings.data).some((x) => x.kind === kind && x.team === team && (x.date || "") === date)) fail(kind === "E" ? "Ese entrenamiento todavía no se ha hecho." : "Esa valoración todavía no se ha hecho.");
    return withLock(async () => {
      const old = (await store().get("ratings/" + tkey, { type: "json" })) || {};
      old[rkeyOf({ kind, team, date })] = { scores, stars, comment: str(b && b.comment, 500).trim(), at: Date.now() };
      await store().setJSON("ratings/" + tkey, old);
      return json({ ok: true, ratings: old, rateTeams: rateList(teachers.data[tkey], tkey, bookings.data, old) });
    });
  }
  if (route === "ficha" && req.method === "POST") {
    const b = await readJson(req);
    const tkey = str(b && b.tkey, 80);
    const role = await fichaAccess(req, tkey, admin);
    if (role === "trainer") fail("Tu equipo solo puede consultar y descargar esta ficha.");
    const val = cleanValoraciones(b.valoraciones), ent = cleanEntrevista(b.entrevista);
    if (!val) fail("Datos no válidos.");
    return withLock(async () => {
      const old = await readFicha(tkey);
      const rec = { ...old, valoraciones: val, entrevista: ent, updatedAt: Date.now(), updatedBy: role };
      await store().setJSON("ficha/" + tkey, rec);
      return json({ role, ficha: rec });
    });
  }
  if (route === "doc" && req.method === "POST") {
    const tkey = q("tkey");
    const role = await fichaAccess(req, tkey, admin);
    if (role === "trainer") fail("Tu equipo solo puede consultar y descargar esta ficha.");
    const name = q("name").replace(/[\\/:*?"<>|\x00-\x1f]+/g, "_").trim() || "documento";
    const ext = (name.split(".").pop() || "").toLowerCase();
    if (!DOC_TYPES[ext]) fail("Formato no permitido. Sube PDF, imagen (png, jpg, webp), txt, docx o xlsx.");
    const cat = DOC_CATS.includes(q("cat")) ? q("cat") : "";
    const buf = await req.arrayBuffer();
    if (!buf.byteLength) fail("El archivo está vacío.");
    if (buf.byteLength > MAX_DOC) fail("El archivo pesa más de 4 MB.");
    return withLock(async () => {
      const old = await readFicha(tkey);
      if (old.docs.length >= 40) fail("Ya hay 40 documentos. Borra alguno antes de subir otro.");
      const id = randomBytes(6).toString("hex");
      await store().set("docs/" + tkey + "/" + id, buf);
      const rec = { ...old, docs: [...old.docs, { id, name, ext, size: buf.byteLength, at: Date.now(), by: role, ...(cat ? { cat } : {}) }], updatedAt: Date.now() };
      let tanita = "";
      const tnRaw = str(url.searchParams.get("tn"), 3000);
      if (cat === "valoracion" && tnRaw) {
        const tn = cleanTanita(tnRaw);
        if (tn) { rec.tanita = mergeTanita(old.tanita, tn); tanita = "ok"; try { await store().delete("rankcache"); } catch {} }
        else tanita = "no";
      }
      await store().setJSON("ficha/" + tkey, rec);
      // Si lo sube el alumnado (o el coordinador), el documento también le llega al profesor a su correo corporativo.
      let mailed = "";
      if (role !== "key") {
        try { mailed = (cat === "nutricion" || cat === "consentimiento") ? "" : await mailDocToTeacher(tkey, { name, ext, cat, buf }); } catch (e) { mailed = ""; }
      }
      return json({ role, ficha: rec, mailed, tanita });
    });
  }
  if (route === "doc" && req.method === "GET") {
    const tkey = q("tkey"), id = q("id");
    await fichaAccess(req, tkey, admin);
    const f = await readFicha(tkey);
    const d = f.docs.find((x) => x.id === id);
    if (!d) fail("Ese documento ya no existe.");
    const buf = await store().get("docs/" + tkey + "/" + id, { type: "arrayBuffer" });
    if (!buf) fail("Ese documento ya no existe.");
    return new Response(buf, {
      headers: {
        "content-type": DOC_TYPES[d.ext] || "application/octet-stream",
        "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(d.name),
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    });
  }
  if (route === "doc-cat" && req.method === "POST") {
    const b = await readJson(req);
    const tkey = str(b && b.tkey, 80), id = str(b && b.id, 20);
    const role = await fichaAccess(req, tkey, admin);
    if (role === "trainer") fail("Tu equipo solo puede consultar y descargar esta ficha.");
    if (!DOC_CATS.includes(b && b.cat)) fail("Tipo de documento no válido.");
    return withLock(async () => {
      const old = await readFicha(tkey);
      if (!old.docs.some((x) => x.id === id)) fail("Ese documento ya no existe.");
      const rec = { ...old, docs: old.docs.map((x) => (x.id === id ? { ...x, cat: b.cat } : x)), updatedAt: Date.now() };
      await store().setJSON("ficha/" + tkey, rec);
      return json({ role, ficha: rec });
    });
  }
  if (route === "doc-delete" && req.method === "POST") {
    const b = await readJson(req);
    const tkey = str(b && b.tkey, 80), id = str(b && b.id, 20);
    const role = await fichaAccess(req, tkey, admin);
    if (role === "trainer") fail("Tu equipo solo puede consultar y descargar esta ficha.");
    return withLock(async () => {
      const old = await readFicha(tkey);
      const rec = { ...old, docs: old.docs.filter((x) => x.id !== id), updatedAt: Date.now() };
      await store().setJSON("ficha/" + tkey, rec);
      try { await store().delete("docs/" + tkey + "/" + id); } catch {}
      return json({ ficha: rec });
    });
  }
  return null;
}

/* ---------- Rutas ---------- */

/* ---------- Avisos al móvil (Web Push, sin librerías) ---------- */
const b64u = (buf) => Buffer.from(buf).toString("base64url");
const SLOT_LABEL = [null, "7:55–8:50", "8:50–9:45", "9:45–10:40", "11:10–12:05", "12:05–13:00", "13:00–13:55"];
const SITE = "https://monasfit-salud.netlify.app";
async function vapid() {
  const s = store();
  let v = await s.get("vapid", { type: "json" });
  if (!v) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwk = privateKey.export({ format: "jwk" });
    const pj = publicKey.export({ format: "jwk" });
    const rec = { priv: jwk, pub: b64u(Buffer.concat([Buffer.from([4]), Buffer.from(pj.x, "base64url"), Buffer.from(pj.y, "base64url")])) };
    const r = await s.setJSON("vapid", rec, { onlyIfNew: true });
    v = r && r.modified === false ? await s.get("vapid", { type: "json" }) : rec;
  }
  return v;
}
function vapidAuth(v, endpoint) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE }));
  const sig = cSign("sha256", Buffer.from(head + "." + claims), { key: createPrivateKey({ key: v.priv, format: "jwk" }), dsaEncoding: "ieee-p1363" });
  return "vapid t=" + head + "." + claims + "." + b64u(sig) + ", k=" + v.pub;
}
// Cifrado del mensaje según RFC 8291 (aes128gcm)
function encryptPush(sub, payload) {
  const ua = Buffer.from(sub.keys.p256dh, "base64url"), auth = Buffer.from(sub.keys.auth, "base64url");
  const ecdh = createECDH("prime256v1"); ecdh.generateKeys();
  const asPub = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(ua);
  const prk = Buffer.from(hkdfSync("sha256", secret, auth, Buffer.concat([Buffer.from("WebPush: info\0"), ua, asPub]), 32));
  const salt = randomBytes(16);
  const cek = Buffer.from(hkdfSync("sha256", prk, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", prk, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const c = createCipheriv("aes-128-gcm", cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, ct]);
}
async function sendOne(v, sub, msg) {
  const r = await fetch(sub.endpoint, {
    method: "POST",
    headers: { "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "43200", urgency: "high", authorization: vapidAuth(v, sub.endpoint) },
    body: encryptPush(sub, JSON.stringify(msg)),
    signal: AbortSignal.timeout(6000),
  });
  return r.status;
}
async function pushToTeam(team, msg) {
  const s = store();
  const subs = (await s.get("push/" + team, { type: "json" })) || [];
  if (!subs.length) return { sent: 0, total: 0 };
  const v = await vapid();
  const dead = new Set();
  let sent = 0;
  await Promise.all(subs.map(async (sub) => {
    try {
      const st = await sendOne(v, sub, msg);
      if (st >= 200 && st < 300) sent++;
      else if (st === 404 || st === 410) dead.add(sub.endpoint);
    } catch {}
  }));
  if (dead.size) {
    const cur = (await s.get("push/" + team, { type: "json" })) || [];
    await s.setJSON("push/" + team, cur.filter((x) => !dead.has(x.endpoint)));
  }
  return { sent, total: subs.length };
}
const pushDate = (d) => { const [y, m, dd] = d.split("-").map(Number); return new Date(Date.UTC(y, m - 1, dd)).toLocaleDateString("es-ES", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }); };
const pushWhat = (b) => (b.teacher || "Profesor") + " · " + (b.type === "V" ? "valoración" : "entrenamiento") + " · " + pushDate(b.date) + ", " + (SLOT_LABEL[b.slot] || "");
const pushDue = (ms) => new Date(ms).toLocaleString("es-ES", { weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Madrid" }).replace(",", "").replace(/ (\d{2}:\d{2})$/, " a las $1");
const pushWhatKind = (b) => (b.type === "V" ? "la valoración" : "el entrenamiento");
let outbox = [];
function queueBookingPushes(oldList, newList) {
  const today = madridNow().date;
  const olds = {}; (oldList || []).forEach((b) => { olds[b.id] = b; });
  const news = {}; (newList || []).forEach((b) => { news[b.id] = b; });
  for (const b of newList || []) {
    if (b.date < today) continue;
    const o = olds[b.id];
    if (b.team && (!o || o.team !== b.team)) {
      outbox.push({ team: b.team, msg: b.conf === "pending"
        ? { title: "Equipo " + b.team + ": confirmad " + pushWhatKind(b), body: pushWhat(b) + ". Entrad en la app y confirmad si podéis" + (b.dueAt ? " antes del " + pushDue(b.dueAt) : "") + "; si no, pasará a otro equipo.", tag: "bk-" + b.id, url: "/#mi-equipo" }
        : { title: "Equipo " + b.team + ": nueva sesión", body: pushWhat(b), tag: "bk-" + b.id, url: "/#mi-equipo" } });
    }
    if (o && o.team && o.team !== b.team) {
      const last = (b.declined || []).slice(-1)[0];
      if (!(last && last.t === o.team && last.why === "no")) outbox.push({ team: o.team, msg: { title: "Equipo " + o.team + ": sesión que pasa a otro equipo", body: pushWhat(b), tag: "bk-" + b.id, url: "/#mi-equipo" } });
    }
  }
  for (const o of oldList || []) {
    if (o.team && o.date >= today && !news[o.id]) outbox.push({ team: o.team, msg: { title: "Equipo " + o.team + ": sesión cancelada", body: pushWhat(o), tag: "bk-" + o.id, url: "/#mi-equipo" } });
  }
}
async function flushPush() {
  const items = outbox; outbox = [];
  if (!items.length) return;
  await Promise.allSettled(items.map((i) => pushToTeam(i.team, i.msg)));
}

const handle = async (req) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");
  const admin = isAdmin(req);
  try {
    if (route === "admin-check") {
      if (!process.env.ADMIN_PASSWORD) return json({ error: "Falta la variable ADMIN_PASSWORD en Netlify." }, 503);
      return admin ? json({ ok: true }) : json({ error: "Contraseña incorrecta." }, 401);
    }
    // Logo del proyecto: público (lo carga <img>, que no puede mandar el código de acceso)
    if (route === "logo" && req.method === "GET") {
      const s = store();
      const [buf, meta] = await Promise.all([s.get("logo", { type: "arrayBuffer" }), s.get("logo.meta", { type: "json" })]);
      if (!buf) return new Response("", { status: 404 });
      return new Response(buf, { headers: { "content-type": (meta && meta.type) || "image/png", "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" } });
    }
    if (!admin && !codeOk(req)) return json({ needCode: true, error: "Código de acceso necesario." }, 401);

    if (route === "logo" && req.method === "POST") {
      if (!admin) fail("Solo el coordinador puede cambiar el logo.");
      const LT = { png: "image/png", webp: "image/webp", jpg: "image/jpeg", jpeg: "image/jpeg" };
      const type = LT[(url.searchParams.get("type") || "").toLowerCase()];
      if (!type) fail("Formato de logo no permitido (png, webp o jpg).");
      const buf = await req.arrayBuffer();
      if (!buf.byteLength) fail("El archivo está vacío.");
      if (buf.byteLength > 1024 * 1024) fail("El logo pesa más de 1 MB.");
      await store().set("logo", buf);
      await store().setJSON("logo.meta", { type, at: Date.now() });
      return json({ ok: true });
    }

    if (route === "push-key" && req.method === "GET") return json({ key: (await vapid()).pub });
    if (route.startsWith("push-") && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const team = int(b.team, 1, TEAMS);
      if (!team) fail("Elige tu equipo.");
      if (!isAdmin(req) && !(await teamAuth(req, team, true))) fail("La clave de tu equipo no es válida. Vuelve a elegir tu equipo e introdúcela.");
      const s = store();
      const cur = (await s.get("push/" + team, { type: "json" })) || [];
      if (route === "push-sub") {
        const sub = b.sub || {};
        const ep = String(sub.endpoint || ""), k = sub.keys || {};
        if (!(/^https:\/\//.test(ep) || (process.env.PUSH_TEST_HTTP === "1" && /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(ep))) || ep.length > 600 || !k.p256dh || !k.auth || String(k.p256dh).length > 200 || String(k.auth).length > 100) fail("Este móvil no ha enviado una suscripción válida.");
        const next = cur.filter((x) => x.endpoint !== ep);
        next.push({ endpoint: ep, keys: { p256dh: String(k.p256dh), auth: String(k.auth) }, at: Date.now() });
        await s.setJSON("push/" + team, next.slice(-12));
        return json({ ok: true });
      }
      if (route === "push-unsub") {
        await s.setJSON("push/" + team, cur.filter((x) => x.endpoint !== String(b.endpoint || "")));
        return json({ ok: true });
      }
      if (route === "push-test") {
        const r = await pushToTeam(team, { title: "Equipo " + team + ": aviso de prueba", body: "Si ves esto, los avisos funcionan en este móvil.", tag: "test", url: "/#mi-equipo" });
        return json({ ok: true, ...r });
      }
    }

    if (route === "state" && req.method === "GET") {
      if (needSweep((await read("bookings")).data, Date.now())) await runSweep();
      const team = int(url.searchParams.get("team"), 1, TEAMS);
      const s = store();
      // Todas las lecturas independientes arrancan a la vez (antes iban una tras otra y el arranque tardaba más)
      const pPres = s.list({ prefix: "prescriptions/" }).then(({ blobs }) => Promise.all(blobs.map((b) => s.get(b.key, { type: "json" }))));
      const pTK = s.list({ prefix: "teamkeys/" });
      const pEm = read("emails");
      const pKeys = admin ? s.list({ prefix: "keys/" }) : null;
      const pRate = s.list({ prefix: "ratings/" }).then(async (rl) => ({ rl, rr: await Promise.all(rl.blobs.map((b) => s.get(b.key, { type: "json" }))) }));
      const pNot = noticesFor(admin);
      const pNoteIdx = s.get("noteidx", { type: "json" }).catch(() => null);
      [pPres, pTK, pEm, pKeys, pRate, pNot].forEach((x) => x && x.catch && x.catch(() => {}));
      const [cfg, teams, teachers, bookings, settings] = await Promise.all(KEYS.map(read));
      const recs = await pPres;
      const prescriptions = {};
      const teamOk = admin || (team ? await teamAuth(req, team, false) : false);
      for (const p of recs) {
        if (!p || !p.tkey) continue;
        if (admin || (team && teamOk)) prescriptions[p.tkey] = p;
      }
      const teamKeysSet = {};
      for (const b of (await pTK).blobs) teamKeysSet[b.key.slice(9)] = true;
      const em = await pEm;
      const emailMode = Object.keys(em.data).length > 0;
      let keys, emailList;
      if (admin) {
        emailList = em.data;
        keys = {};
        const kl = await pKeys;
        for (const b of kl.blobs) keys[b.key.slice(5)] = true;
      }
      // Valoraciones de los profesores a los equipos: detalle solo para coordinación; ranking (media y nº) para todos
      const ratings = admin ? [] : undefined;
      const agg = {};
      {
        const { rl, rr } = await pRate;
        rr.forEach((r, i) => {
          const tk = rl.blobs[i].key.slice(8);
          for (const [k, v] of Object.entries(r || {})) {
            const [kind, team, sdate] = k.split(":");
            const a = (agg[team] = agg[team] || { V: [], E: [] });
            const sc = scoreOf(v);
            (kind === "V" ? a.V : a.E).push(sc);
            if (admin) ratings.push({ tkey: tk, date: sdate || "", teacher: (teachers.data[tk] && teachers.data[tk].name) || tk, kind, team: Number(team), stars: sc, scores: v.scores || null, comment: v.comment || "", at: v.at });
          }
        });
      }
      const mean = (xs) => (xs.length ? xs.reduce((a, n) => a + n, 0) / xs.length : null);
      const ranking = Object.entries(agg).map(([t, a]) => {
        const vAvg = mean(a.V), eAvg = mean(a.E);
        const parts = [vAvg, eAvg].filter((x) => x !== null);
        return { team: Number(t), avg: parts.reduce((x, y) => x + y, 0) / parts.length, vAvg, eAvg, nV: a.V.length, nE: a.E.length, n: a.V.length + a.E.length };
      }).sort((x, y) => y.avg - x.avg || y.n - x.n || x.team - y.team);
      const bookingsOut = admin ? bookings : { ...bookings, data: bookings.data.map((x) => (x.declined ? { ...x, declined: undefined, dn: x.declined.length } : x)) };
      // Equipos que este profesor todavía no ha valorado (solo para el banner de su propio dispositivo)
      let rateDue, rateTk;
      const mytk = str(url.searchParams.get("tk"), 80);
      if (mytk && teachers.data[mytk] && !teachers.data[mytk].archived) {
        const { rl, rr } = await pRate;
        const i = rl.blobs.findIndex((x) => x.key === "ratings/" + mytk);
        rateDue = rateDueOf(teachers.data[mytk], mytk, bookings.data, i >= 0 ? rr[i] : {});
        rateTk = mytk;
      }
      const noteAlerts = admin || (team && teamOk) ? (await pNoteIdx) || {} : undefined;
      return json({ config: cfg, teams, teachers, bookings: bookingsOut, ...(noteAlerts ? { noteAlerts } : {}), settings, prescriptions, admin, keys, emailMode, emails: emailList, ratings, ranking, teamKeysSet, notices: await pNot, ...(rateTk ? { rateDue, rateTk } : {}) });
    }

    {
      const fr = await fichaRoutes(route, req, url, admin);
      if (fr) return fr;
    }

    if (route === "book" && req.method === "POST") {
      let b;
      try { b = await req.json(); } catch { return json({ error: "Petición no válida." }, 400); }
      try { return json(await book(b)); }
      catch (e) {
        if (e instanceof Rule && e.data && e.data.needVerify) return json(await startSignup(b, e.data.vemail, e.data.vname));
        throw e;
      }
    }
    if (route === "signup-confirm" && req.method === "POST") {
      let b;
      try { b = await req.json(); } catch { return json({ error: "Petición no válida." }, 400); }
      return json(await confirmSignup(str(b && b.token, 80)));
    }
    if (route === "confirm" && req.method === "POST") {
      let b;
      try { b = await req.json(); } catch { return json({ error: "Petición no válida." }, 400); }
      return json(await respond(req, b, admin));
    }
    if (route === "whoami" && req.method === "POST") {
      let b;
      try { b = await req.json(); } catch { return json({ error: "Petición no válida." }, 400); }
      const mail = str(b && b.email, 120).trim().toLowerCase();
      const tk = (await read("emails")).data[mail];
      if (!tk) return json({ error: "Ese correo no está en el proyecto. Revisa que esté bien escrito." }, 404);
      return json({ ok: true, tkey: tk });
    }
    if (route === "cancel" && req.method === "POST") {
      let b;
      try { b = await req.json(); } catch { return json({ error: "Petición no válida." }, 400); }
      return json(await cancel(b));
    }

    if (route === "admin" && req.method === "POST") {
      if (!process.env.ADMIN_PASSWORD) return json({ error: "Falta la variable ADMIN_PASSWORD en Netlify." }, 503);
      if (!admin) return json({ error: "Contraseña de coordinación incorrecta." }, 403);
      let body;
      try { body = await req.json(); } catch { return json({ error: "Petición no válida." }, 400); }
      const key = body && body.key;
      if (!KEYS.includes(key)) return json({ error: "Colección desconocida." }, 400);
      const data = CLEAN[key](body.value);
      if (data === null) return json({ error: "Datos no válidos." }, 400);
      return await withLock(async () => {
        const cur = await read(key);
        if (Number(body.baseRev) !== cur.rev) return json({ error: "conflict", rev: cur.rev }, 409);
        const rev = await write(key, cur, data);
        return json({ ok: true, rev });
      });
    }

    if (route === "prescription" && req.method === "POST") {
      let b;
      try { b = await req.json(); } catch { return json({ error: "Petición no válida." }, 400); }
      const tkey = str(b && b.tkey, 80);
      if (!/^[a-z0-9-]{1,80}$/.test(tkey)) return json({ error: "Profesor no válido." }, 400);
      const team = b.team == null ? null : int(b.team, 1, TEAMS);
      if (!admin && !team) return json({ error: "Elige tu equipo antes de guardar." }, 400);
      const plan = str(b.plan, 6000).trim();
      if (!plan) return json({ error: "Falta el plan de entrenamiento." }, 400);
      if (!admin) {
        if (!(await teamAuth(req, team, true))) return json({ error: "La clave de tu equipo no es válida. Vuelve a elegir tu equipo e introdúcela." }, 403);
      }
      const rec = {
        tkey,
        teacher: str(b.teacher, 80),
        team,
        goal: str(b.goal, 120).trim(),
        days: int(b.days, 1, 7) || 3,
        plan,
        notes: str(b.notes, 2000).trim(),
        updatedAt: Date.now(),
      };
      await store().setJSON("prescriptions/" + tkey, rec);
      return json(rec);
    }

    return json({ error: "No encontrado." }, 404);
  } catch (e) {
    if (e instanceof Rule) return json({ error: e.message, ...(e.data || {}) }, 422);
    if (e && e.busy) return json({ error: "Hay mucha gente reservando a la vez. Inténtalo de nuevo en unos segundos." }, 503);
    console.error(e);
    return json({ error: "Error del servidor." }, 500);
  }
};
export default async (req) => {
  const res = await handle(req);
  try { await flushPush(); } catch {}
  return res;
};
