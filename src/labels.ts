/**
 * Etiquetas de atención: marcan los chats que necesitan a una persona del equipo
 * (confirmar talla/modelo/disponibilidad, una asesora debe contactar, duda para cerrar el pedido, pedido confirmado).
 * Las pone la IA (herramienta etiquetar_conversacion), una red de seguridad que lee lo que respondió el asistente,
 * el embudo (cuando el cliente queda listo para comprar) o una persona a mano.
 *
 * Las etiquetas de la app WhatsApp Business NO se pueden poner desde la API de Meta (ni con coexistencia), así que
 * además se avisa por WhatsApp a los números del equipo con un enlace directo al chat.
 */
import { contacts, db, type Contact, type Tenant } from "./db.js";
import { notifyTeam } from "./notify.js";
import { wa } from "./whatsapp.js";

export const LABELS = [
  { id: "disponibilidad", emoji: "🔎", label: "Confirmar disponibilidad", color: "#ea580c", hint: "El asistente quedó de consultar talla, modelo, color o existencias" },
  { id: "asesora", emoji: "🙋", label: "Asesora debe contactar", color: "#7c3aed", hint: "El asistente dijo que una asesora le confirma o le escribe" },
  { id: "duda_pedido", emoji: "❓", label: "Duda para cerrar pedido", color: "#dc2626", hint: "Quiere comprar pero tiene una duda que el asistente no pudo resolver" },
  { id: "pedido", emoji: "🛒", label: "Pedido confirmado", color: "#16a34a", hint: "Confirmó el pedido: falta procesarlo (pago, envío, guía)" },
] as const;
export type LabelId = (typeof LABELS)[number]["id"];
export const LABEL_IDS = LABELS.map((l) => l.id) as string[];
/** Se quitan solas cuando una persona del equipo responde el chat. El pedido se quita al cerrar la venta o a mano. */
const CLEARED_BY_HUMAN = ["disponibilidad", "asesora", "duda_pedido"];

db.exec(`CREATE TABLE IF NOT EXISTS contact_labels (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   TEXT NOT NULL,
  contact_id  INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  label       TEXT NOT NULL,
  note        TEXT,
  source      TEXT NOT NULL DEFAULT 'ai',   -- ai | regla | embudo | equipo
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT,
  resolved_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_labels_contact ON contact_labels(contact_id, resolved_at);
CREATE INDEX IF NOT EXISTS idx_labels_tenant ON contact_labels(tenant_id, resolved_at);`);
const tcols = (db.prepare("PRAGMA table_info(tenants)").all() as { name: string }[]).map((c) => c.name);
for (const [c, def] of [
  ["alert_phones", "TEXT NOT NULL DEFAULT ''"],   // números del equipo que reciben las alertas por WhatsApp
  ["alert_template", "TEXT"],                       // plantilla para alertar fuera de la ventana de 24 h
  ["alert_error", "TEXT"],                          // último problema enviando alertas (para el panel)
  ["alert_labels", "TEXT"],                         // etiquetas que avisan al equipo (NULL = todas)
] as const) if (!tcols.includes(c)) db.exec(`ALTER TABLE tenants ADD COLUMN ${c} ${def}`);

type AlertTenant = Tenant & { alert_phones?: string; alert_template?: string | null; alert_labels?: string | null };
/** ¿Esta etiqueta avisa al equipo? (por defecto todas) */
export const labelAlerts = (t: AlertTenant, label: string) => t.alert_labels == null || String(t.alert_labels).split(",").includes(label);
export interface LabelRow { id: number; label: string; note: string | null; source: string; created_at: string }

export const activeLabels = (contactId: number) =>
  db.prepare("SELECT id, label, note, source, created_at FROM contact_labels WHERE contact_id = ? AND resolved_at IS NULL ORDER BY id").all(contactId) as LabelRow[];

/** Pone una etiqueta (si ya la tiene activa, solo actualiza el detalle). Devuelve true si es nueva. */
export function addLabel(tenant: Tenant, contact: Contact, label: string, note: string | null, source: "ai" | "regla" | "embudo" | "equipo"): boolean {
  if (!LABEL_IDS.includes(label)) throw new Error("Etiqueta inválida");
  const clean = note ? String(note).replace(/\s+/g, " ").trim().slice(0, 240) : null;
  const cur = db.prepare("SELECT id FROM contact_labels WHERE contact_id = ? AND label = ? AND resolved_at IS NULL").get(contact.id, label) as { id: number } | undefined;
  if (cur) {
    if (clean) db.prepare("UPDATE contact_labels SET note = ? WHERE id = ?").run(clean, cur.id);
    return false;
  }
  db.prepare("INSERT INTO contact_labels (tenant_id, contact_id, label, note, source) VALUES (?, ?, ?, ?, ?)").run(tenant.id, contact.id, label, clean, source);
  console.log(`[${tenant.id}] etiqueta "${label}" para ${contact.wa_id}${clean ? `: ${clean}` : ""}`);
  if (source !== "equipo") void alertTeam(tenant, contact, label, clean);
  return true;
}

export function resolveLabels(contactId: number, labels: string[] | "all", by: string): number {
  const list = labels === "all" ? LABEL_IDS : labels.filter((l) => LABEL_IDS.includes(l));
  if (!list.length) return 0;
  return db.prepare(`UPDATE contact_labels SET resolved_at = datetime('now'), resolved_by = ? WHERE contact_id = ? AND resolved_at IS NULL AND label IN (${list.map(() => "?").join(",")})`)
    .run(by, contactId, ...list).changes;
}

/** Una persona del equipo respondió (panel, app de Bioagente o celular): ya está atendido. */
export function humanReplied(contactId: number) {
  const n = resolveLabels(contactId, CLEARED_BY_HUMAN, "respuesta del equipo");
  if (n) console.log(`[contacto ${contactId}] ${n} etiqueta(s) atendida(s) por el equipo`);
}

/**
 * Red de seguridad: aunque la IA no use la herramienta, si en su respuesta promete consultar con el equipo
 * o que una asesora escribirá, se etiqueta igual.
 */
const PROMISE_AVAILABILITY = /\b(consult(o|ar|amos|aré|aremos|ando)|verific(o|ar|amos|aré|aremos|ando)|revis(o|ar|amos|aré|aremos|ando)|pregunt(o|ar|amos|aré|aremos|ando))\b[^.!?\n]{0,60}\b(disponib|talla|existencia|inventario|stock|bodega|color|modelo|referencia|hay|tenemos|queda)/i;
const PROMISE_ADVISOR = /\b(una?\s+(de\s+(nuestr[oa]s|las|los)\s+)?(asesor[ae]s?|compañer[oa]s?|vendedor[ae]s?|persona del equipo|integrante)|nuestro equipo|el equipo|mi compañer[oa]|un humano)\b[^.!?\n]{0,70}\b(te|le|los|las)\b[^.!?\n]{0,25}\b(escrib|contact|confirm|respond|comunic|atiend|llam|ayud)|\b(en (un|breve) momento|en breve|enseguida|ahorita|pronto)\b[^.!?\n]{0,40}\b(te|le)\s+(confirm|escrib|contact|respond)/i;
export function labelsFromReply(tenant: Tenant, contact: Contact, reply: string, alreadyLabeled: boolean) {
  if (alreadyLabeled || !reply) return;
  const text = reply.replace(/\*/g, "");
  if (PROMISE_AVAILABILITY.test(text)) addLabel(tenant, contact, "disponibilidad", lastClientAsk(contact.id), "regla");
  else if (PROMISE_ADVISOR.test(text)) addLabel(tenant, contact, "asesora", lastClientAsk(contact.id), "regla");
}
function lastClientAsk(contactId: number): string | null {
  const r = db.prepare("SELECT body FROM messages WHERE contact_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 1").get(contactId) as { body: string } | undefined;
  return r ? `El cliente dijo: "${r.body.replace(/\[Llegó desde[^\]]*\]/, "").trim().slice(0, 160)}"` : null;
}

// ---------- Alerta por WhatsApp a los números del equipo ----------
/**
 * Normaliza los números del equipo a formato internacional sin "+".
 * "+593 99 936 4618" → 593999364618 · "0999364618" (Ecuador, con el 0 local) → 593999364618 · "3001234567" → 573001234567.
 */
export function parsePhones(raw: string, cc = "57"): string[] {
  return [...new Set(String(raw || "").split(/[\n,;]+/).map((p) => p.trim()).filter(Boolean).map((p) => {
    const plus = p.startsWith("+") || p.startsWith("00");
    let d = p.replace(/\D/g, "");
    if (p.startsWith("00")) d = d.replace(/^00/, "");
    if (plus) return d;
    if (d.startsWith("0")) return cc + d.replace(/^0+/, "");   // número local con 0 inicial (Ecuador, Venezuela…)
    if (d.length >= 11) return d;                               // ya viene con indicativo (así se guardan)
    return cc + d;                                              // número local sin indicativo
  }).filter((p) => p.length >= 4))].slice(0, 5);
}

const ALERT_TEMPLATE = "alerta_equipo_bioagente";

/*
 * Entrega confiable de alertas al equipo. WhatsApp solo deja escribir texto libre a un número que le escribió al negocio
 * en las últimas 24 h; fuera de esa ventana hace falta una plantilla aprobada. Por eso:
 *  1. Se lleva la cuenta de cuándo escribió por última vez cada número del equipo (team_inbound).
 *  2. Ventana abierta → texto. Cerrada → plantilla (se crea sola si falta).
 *  3. Si la plantilla aún no está aprobada, la alerta queda en cola y se entrega apenas el número escriba al negocio.
 *  4. Antes de que se cierre la ventana se le pide al número del equipo que responda 👍, para mantenerla abierta.
 *  5. Si Meta rechaza el texto después (estado "failed" por ventana cerrada), se reintenta con la plantilla.
 */
db.exec(`CREATE TABLE IF NOT EXISTS team_inbound (
  tenant_id TEXT NOT NULL, phone TEXT NOT NULL, last_at TEXT NOT NULL, pinged_at TEXT,
  PRIMARY KEY (tenant_id, phone)
);
CREATE TABLE IF NOT EXISTS pending_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, phone TEXT NOT NULL, text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);

const WINDOW_MS = 23.5 * 3_600_000;
const parseDb = (v: string) => Date.parse(v.includes("T") ? v : v.replace(" ", "T") + "Z");
function windowOpen(tenantId: string, phone: string): boolean {
  const r = db.prepare("SELECT last_at FROM team_inbound WHERE tenant_id = ? AND phone = ?").get(tenantId, phone) as { last_at: string } | undefined;
  return !!r && Date.now() - parseDb(r.last_at) < WINDOW_MS;
}
/** Los parámetros de plantilla no admiten saltos de línea, tabulaciones ni más de 4 espacios seguidos. */
const param = (v: string, max = 200) => String(v || "-").replace(/[\n\r\t]+/g, " ").replace(/ {2,}/g, " ").trim().slice(0, max) || "-";

const templateTried = new Map<string, number>();
async function templateName(tenant: AlertTenant): Promise<string | null> {
  if (tenant.alert_template) return tenant.alert_template;
  // Se crea sola la primera vez que hace falta (máx. un intento por hora)
  if ((templateTried.get(tenant.id) ?? 0) > Date.now() - 3_600_000) return null;
  templateTried.set(tenant.id, Date.now());
  try { const r = await ensureAlertTemplate(tenant); console.log(`[${tenant.id}] plantilla de alertas creada (${r.status})`); return r.name; }
  catch (e) { console.warn(`[${tenant.id}] no se pudo crear la plantilla de alertas:`, (e as Error).message); return null; }
}

// Textos enviados recientemente a números del equipo: si Meta los rechaza después por ventana cerrada, se reintenta con plantilla
const sentAlerts = new Map<string, { tenantId: string; to: string; text: string; params: string[]; at: number }>();

async function deliverAlert(tenant: AlertTenant, to: string, text: string, params: string[]): Promise<string | null> {
  if (windowOpen(tenant.id, to)) {
    try {
      const ids = await wa.sendText(tenant, to, text);
      for (const id of ids) if (id) sentAlerts.set(id, { tenantId: tenant.id, to, text, params, at: Date.now() });
      return null;
    } catch (e) { console.warn(`[${tenant.id}] alerta por texto a ${to} falló, se intenta con plantilla:`, (e as Error).message); }
  }
  return viaTemplate(tenant, to, text, params);
}

async function viaTemplate(tenant: AlertTenant, to: string, text: string, params: string[]): Promise<string | null> {
  const tpl = await templateName(tenant);
  if (tpl) {
    try { await wa.sendTemplate(tenant, to, tpl, "es", params.map((p) => param(p))); return null; }
    catch (e) {
      const msg = (e as Error).message;
      db.prepare("INSERT INTO pending_alerts (tenant_id, phone, text) VALUES (?, ?, ?)").run(tenant.id, to, text);
      return /132001|not exist|does not exist|PENDING|pending|132000|paused|132015/i.test(msg)
        ? `La plantilla de alertas aún está en revisión de Meta (suele tardar minutos). La alerta quedó guardada y le llega a +${to} apenas escriba un "hola" al WhatsApp del negocio.`
        : `No se pudo alertar a +${to} con la plantilla (${msg.slice(0, 120)}). La alerta quedó guardada y le llega apenas escriba al WhatsApp del negocio.`;
    }
  }
  db.prepare("INSERT INTO pending_alerts (tenant_id, phone, text) VALUES (?, ?, ?)").run(tenant.id, to, text);
  return `+${to} no le ha escrito al negocio en las últimas 24 h y la plantilla de alertas no está lista. La alerta quedó guardada: le llega apenas envíe un "hola" al WhatsApp del negocio. Toca 📄 Plantilla de alertas para que siempre lleguen.`;
}

async function alertTeam(tenant: AlertTenant, contact: Contact, label: string, note: string | null) {
  const def = LABELS.find((l) => l.id === label)!;
  const name = contact.full_name || contact.profile_name || "Cliente";
  await notifyTeam(tenant, "etiqueta", { etiqueta: label, nombre: name, wa_id: contact.wa_id, detalle: note });
  const phones = parsePhones(tenant.alert_phones ?? "").filter((p) => p !== contact.wa_id);
  if (!phones.length || !labelAlerts(tenant, label)) return;
  const phone = /^\d+$/.test(contact.wa_id);
  const text = `${def.emoji} *${def.label}*\n👤 ${name}${phone ? ` · +${contact.wa_id}` : " (cliente con @usuario, sin número visible)"}${note ? `\n📝 ${note}` : ""}${phone ? `\n\n💬 Abrir chat: https://wa.me/${contact.wa_id}` : "\n\n💬 Ábrelo desde el panel de Bioagente"}`;
  const params = [`${def.emoji} ${def.label}`, `${name}${phone ? ` +${contact.wa_id}` : ""}`, note || "Revisa el chat"];
  let problem: string | null = null;
  for (const to of phones) {
    try { problem = (await deliverAlert(tenant, to, text, params)) ?? problem; }
    catch (e) { problem = `No se pudo alertar a +${to}: ${(e as Error).message.slice(0, 160)}`; }
  }
  db.prepare("UPDATE tenants SET alert_error = ? WHERE id = ?").run(problem, tenant.id);
}

/** Un número del equipo le escribió al negocio: se abre su ventana de 24 h y se entregan las alertas que estaban en cola. */
export async function teamInbound(tenant: Tenant, phone: string) {
  db.prepare(`INSERT INTO team_inbound (tenant_id, phone, last_at, pinged_at) VALUES (?, ?, datetime('now'), NULL)
    ON CONFLICT(tenant_id, phone) DO UPDATE SET last_at = datetime('now'), pinged_at = NULL`).run(tenant.id, phone);
  const pending = db.prepare("SELECT id, text FROM pending_alerts WHERE tenant_id = ? AND phone = ? ORDER BY id").all(tenant.id, phone) as { id: number; text: string }[];
  if (!pending.length) { db.prepare("UPDATE tenants SET alert_error = NULL WHERE id = ?").run(tenant.id); return; }
  const recent = pending.slice(-10);
  const body = `🔔 *Tienes ${pending.length} alerta${pending.length === 1 ? "" : "s"} pendiente${pending.length === 1 ? "" : "s"}*\n\n${recent.map((p) => p.text).join("\n\n— — —\n\n")}${pending.length > recent.length ? `\n\n…y ${pending.length - recent.length} más en el panel de Bioagente.` : ""}`;
  try {
    await wa.sendText(tenant, phone, body);
    db.prepare(`DELETE FROM pending_alerts WHERE tenant_id = ? AND phone = ? AND id <= ?`).run(tenant.id, phone, pending[pending.length - 1].id);
    db.prepare("UPDATE tenants SET alert_error = NULL WHERE id = ?").run(tenant.id);
    console.log(`[${tenant.id}] ${pending.length} alerta(s) en cola entregadas a ${phone}`);
  } catch (e) { console.warn(`[${tenant.id}] no se pudieron entregar las alertas en cola a ${phone}:`, (e as Error).message); }
}

/** Estado "failed" de un mensaje: si era una alerta al equipo rechazada por ventana cerrada, se reintenta con plantilla. */
export async function alertFailed(tenant: Tenant, messageId: string, errors: any[] | undefined) {
  const a = sentAlerts.get(messageId);
  if (!a) return;
  sentAlerts.delete(messageId);
  const codes = (errors ?? []).map((e) => Number(e?.code));
  if (!codes.some((c) => c === 131047 || c === 131026 || c === 470)) return;
  db.prepare("UPDATE team_inbound SET last_at = '2000-01-01 00:00:00' WHERE tenant_id = ? AND phone = ?").run(tenant.id, a.to);
  const problem = await viaTemplate(tenant as AlertTenant, a.to, a.text, a.params);
  db.prepare("UPDATE tenants SET alert_error = ? WHERE id = ?").run(problem, tenant.id);
}

/**
 * Mantiene abierta la ventana de 24 h de los números del equipo: unas horas antes de que se cierre les pide responder 👍
 * (es un mensaje dentro de la ventana, permitido y sin costo). Así las alertas siguen llegando aunque no haya plantilla.
 */
export async function keepTeamWindows() {
  for (const [k, v] of sentAlerts) if (Date.now() - v.at > 3_600_000) sentAlerts.delete(k);
  const rows = db.prepare(`SELECT ti.tenant_id, ti.phone FROM team_inbound ti JOIN tenants t ON t.id = ti.tenant_id
    WHERE t.active = 1 AND ti.pinged_at IS NULL AND ti.last_at < datetime('now', '-20 hours') AND ti.last_at > datetime('now', '-23 hours')`).all() as { tenant_id: string; phone: string }[];
  for (const r of rows) {
    const t = db.prepare("SELECT * FROM tenants WHERE id = ?").get(r.tenant_id) as AlertTenant | undefined;
    if (!t || !parsePhones(t.alert_phones ?? "").includes(r.phone)) continue;
    try {
      await wa.sendText(t, r.phone, "🔔 *Bioagente:* para seguir recibiendo aquí las alertas de clientes que necesitan atención, responde con un 👍 a este mensaje.");
      db.prepare("UPDATE team_inbound SET pinged_at = datetime('now') WHERE tenant_id = ? AND phone = ?").run(r.tenant_id, r.phone);
    } catch (e) { console.warn(`[${r.tenant_id}] no se pudo recordar al número de alertas ${r.phone}:`, (e as Error).message); }
  }
}
export function startAlertScheduler() {
  setInterval(() => void keepTeamWindows().catch((e) => console.warn("[alertas] error:", (e as Error).message)), 15 * 60_000).unref();
}

/** Crea (o reutiliza) la plantilla de utilidad para alertar al equipo fuera de la ventana de 24 h. */
export async function ensureAlertTemplate(tenant: Tenant): Promise<{ name: string; status: string }> {
  const list = await wa.listTemplates(tenant).catch(() => [] as any[]);
  const found = (list as any[]).find((t) => t.name === ALERT_TEMPLATE);
  if (!found) {
    await wa.createTemplate(tenant, {
      name: ALERT_TEMPLATE, category: "UTILITY", language: "es",
      body: "Alerta del asistente: {{1}}. Cliente: {{2}}. Detalle: {{3}}. Revisa el chat para atenderlo.",
      examples: ["🔎 Confirmar disponibilidad", "Vanessa +573001234567", "Tenis negros talla 38"],
    });
  }
  db.prepare("UPDATE tenants SET alert_template = ? WHERE id = ?").run(ALERT_TEMPLATE, tenant.id);
  return { name: ALERT_TEMPLATE, status: found?.status ?? "PENDING" };
}

/** Chats con etiquetas activas de un cliente (para el panel y la app). */
export function labeledChats(tenantId: string) {
  return db.prepare(
    `SELECT l.id, l.contact_id, l.label, l.note, l.source, l.created_at, c.wa_id, COALESCE(c.full_name, c.profile_name) name, c.bot_paused
     FROM contact_labels l JOIN contacts c ON c.id = l.contact_id WHERE l.tenant_id = ? AND l.resolved_at IS NULL ORDER BY l.id DESC LIMIT 500`,
  ).all(tenantId);
}

/** Alerta de prueba a todos los números del equipo: dice a cuáles llegó y cómo (texto o plantilla). */
export async function testAlerts(tenant: AlertTenant) {
  const phones = parsePhones(tenant.alert_phones ?? "");
  const text = `🔔 *Prueba de alertas de Bioagente*\nAsí te avisaremos cuando un cliente de ${tenant.name} necesite atención. ✅ Todo listo.`;
  const params = ["🔔 Prueba de alertas", tenant.name, "Así te avisaremos cuando un cliente necesite atención"];
  const out: { phone: string; ok: boolean; how: string }[] = [];
  for (const to of phones) {
    const open = windowOpen(tenant.id, to);
    try {
      const problem = await deliverAlert(tenant, to, text, params);
      out.push({ phone: to, ok: !problem, how: problem ?? (open ? "mensaje normal" : "plantilla de alertas") });
    } catch (e) { out.push({ phone: to, ok: false, how: (e as Error).message.slice(0, 160) }); }
  }
  return out;
}
