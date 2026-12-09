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
] as const) if (!tcols.includes(c)) db.exec(`ALTER TABLE tenants ADD COLUMN ${c} ${def}`);

type AlertTenant = Tenant & { alert_phones?: string; alert_template?: string | null };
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
async function alertTeam(tenant: AlertTenant, contact: Contact, label: string, note: string | null) {
  const def = LABELS.find((l) => l.id === label)!;
  const name = contact.full_name || contact.profile_name || "Cliente";
  await notifyTeam(tenant, "etiqueta", { etiqueta: label, nombre: name, wa_id: contact.wa_id, detalle: note });
  const phones = parsePhones(tenant.alert_phones ?? "").filter((p) => p !== contact.wa_id);
  if (!phones.length) return;
  const phone = /^\d+$/.test(contact.wa_id);
  const text = `${def.emoji} *${def.label}*\n👤 ${name}${phone ? ` · +${contact.wa_id}` : " (cliente con @usuario, sin número visible)"}${note ? `\n📝 ${note}` : ""}${phone ? `\n\n💬 Abrir chat: https://wa.me/${contact.wa_id}` : "\n\n💬 Ábrelo desde el panel de Bioagente"}`;
  let problem: string | null = null;
  for (const to of phones) {
    try {
      await wa.sendText(tenant, to, text);
    } catch (e) {
      // Fuera de la ventana de 24 h solo se puede escribir con una plantilla aprobada
      if (tenant.alert_template) {
        try { await wa.sendTemplate(tenant, to, tenant.alert_template, "es", [`${def.emoji} ${def.label}`, `${name} +${contact.wa_id}`, (note || "Revisa el chat").slice(0, 200)]); continue; }
        catch (e2) { problem = `No se pudo alertar a +${to}: ${(e2 as Error).message.slice(0, 160)}`; }
      } else {
        problem = `No llegó la alerta a +${to}: WhatsApp solo deja escribirle si ese número le escribió al negocio en las últimas 24 h. Desde +${to} envía un "hola" al WhatsApp del negocio (el asistente no le responde), o toca 📄 Plantilla de alertas para que llegue siempre.`;
      }
    }
  }
  db.prepare("UPDATE tenants SET alert_error = ? WHERE id = ?").run(problem, tenant.id);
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
