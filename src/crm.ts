/**
 * CRM tipo embudo (estilo Kommo): cada contacto está en una etapa, con calificación de la IA (0-100),
 * temperatura (caliente / tibio / frío), resumen de lo que busca y siguiente paso.
 * Además, el seguimiento automático: si el cliente deja de responder la última pregunta del asistente,
 * a la hora le escribe UNA vez intentando otro camino (sin repetir la pregunta).
 */
import { ThinkingLevel } from "@google/genai";
import { aiUsage, contacts, db, tenants, type Contact, type Tenant } from "./db.js";
import { generateWithFallback, modelChain, tenantGeminiKey, tenantGeminiKeys } from "./llm/gemini.js";
import { addLabel, resolveLabels } from "./labels.js";
import { isOldConversation, replyWithAgent, serial, skipByScope } from "./webhook.js";

export const STAGES = [
  { id: "nuevo", label: "Nuevo", hint: "Escribió por primera vez" },
  { id: "conversando", label: "En conversación", hint: "Está preguntando, aún sin interés claro" },
  { id: "interesado", label: "Interesado", hint: "Preguntó precio, tallas, disponibilidad o pidió fotos/catálogo" },
  { id: "negociacion", label: "Cotización / negociación", hint: "Eligió producto o servicio, pregunta envío, pago, descuentos" },
  { id: "cierre", label: "Listo para comprar", hint: "Dio datos de envío, pidió cuenta para pagar, agendó o confirmó pedido" },
  { id: "ganado", label: "Venta cerrada", hint: "Pagó o recibió" },
  { id: "perdido", label: "Perdido", hint: "Dijo que no, compró en otro lado o dejó de responder por días" },
] as const;
export type StageId = (typeof STAGES)[number]["id"];
const STAGE_IDS = STAGES.map((s) => s.id) as string[];
const rank = (s?: string | null) => Math.max(0, STAGE_IDS.indexOf(s || "nuevo"));

// ---------- Columnas ----------
const ccols = (db.prepare("PRAGMA table_info(contacts)").all() as { name: string }[]).map((c) => c.name);
for (const [c, def] of [
  ["stage", "TEXT"],                 // etapa del embudo (NULL = nuevo)
  ["stage_at", "TEXT"],              // cuándo entró a la etapa
  ["stage_manual", "INTEGER NOT NULL DEFAULT 0"], // la movió una persona: la IA no la baja
  ["score", "INTEGER"],              // 0-100 qué tan probable es que compre
  ["temperature", "TEXT"],           // caliente | tibio | frio
  ["crm_summary", "TEXT"],           // qué busca, objeciones
  ["crm_next", "TEXT"],              // siguiente paso sugerido
  ["deal_value", "INTEGER"],         // valor estimado del negocio (moneda del cliente)
  ["scored_at", "TEXT"],
  ["scored_msg_id", "INTEGER"],      // último mensaje considerado al calificar
  ["followup_in_id", "INTEGER"],     // mensaje del cliente tras el cual ya se hizo seguimiento
  ["followup_at", "TEXT"],
] as const) if (!ccols.includes(c)) db.exec(`ALTER TABLE contacts ADD COLUMN ${c} ${def}`);
const tcols = (db.prepare("PRAGMA table_info(tenants)").all() as { name: string }[]).map((c) => c.name);
for (const [c, def] of [
  ["followup_enabled", "INTEGER NOT NULL DEFAULT 1"],
  ["followup_minutes", "INTEGER NOT NULL DEFAULT 60"],
  ["crm_auto", "INTEGER NOT NULL DEFAULT 1"], // la IA califica y mueve de etapa
] as const) if (!tcols.includes(c)) db.exec(`ALTER TABLE tenants ADD COLUMN ${c} ${def}`);

type CrmTenant = Tenant & { followup_enabled?: number; followup_minutes?: number; crm_auto?: number; reply_scope?: string };
export type CrmContact = Contact & {
  stage?: string | null; stage_at?: string | null; stage_manual?: number; score?: number | null; temperature?: string | null;
  crm_summary?: string | null; crm_next?: string | null; deal_value?: number | null; scored_at?: string | null; scored_msg_id?: number | null;
  followup_in_id?: number | null; followup_at?: string | null; from_ad?: number; lead_source?: string | null;
};

/** Cambia la etapa (por una persona o por la IA). */
export function setStage(contactId: number, stage: string, manual: boolean) {
  if (!STAGE_IDS.includes(stage)) throw new Error("Etapa inválida");
  if (stage === "ganado" || stage === "perdido") resolveLabels(contactId, stage === "ganado" ? ["pedido"] : "all", stage === "ganado" ? "venta cerrada" : "perdido");
  db.prepare(`UPDATE contacts SET stage_at = CASE WHEN COALESCE(stage,'nuevo') != ? THEN datetime('now') ELSE COALESCE(stage_at, datetime('now')) END,
    stage = ?, stage_manual = CASE WHEN ? THEN 1 ELSE stage_manual END WHERE id = ?`).run(stage, stage, manual ? 1 : 0, contactId);
}

/** Embudo de un cliente: contactos con actividad en los últimos días. */
export function pipeline(tenantId: string, days = 60) {
  return db.prepare(
    `SELECT c.id, c.wa_id, c.profile_name, c.full_name, c.bot_paused, c.from_ad, c.lead_source,
            COALESCE(c.stage,'nuevo') stage, c.stage_at, c.stage_manual, c.score, c.temperature, c.crm_summary, c.crm_next, c.deal_value, c.scored_at, c.followup_at,
            (SELECT GROUP_CONCAT(label) FROM contact_labels l WHERE l.contact_id = c.id AND l.resolved_at IS NULL) labels,
            lm.body last_message, lm.created_at last_at, lm.direction last_dir, lm.sender last_sender
     FROM contacts c JOIN messages lm ON lm.id = (SELECT id FROM messages m WHERE m.contact_id = c.id ORDER BY m.id DESC LIMIT 1)
     WHERE c.tenant_id = ? AND lm.created_at >= datetime('now', ?) ORDER BY lm.id DESC LIMIT 1500`,
  ).all(tenantId, `-${days} days`);
}

// ---------- Calificación con IA ----------
function transcript(contactId: number): { text: string; lastId: number } {
  const rows = (db.prepare("SELECT id, direction, sender, body, created_at FROM messages WHERE contact_id = ? ORDER BY id DESC LIMIT 40").all(contactId) as
    { id: number; direction: string; sender: string; body: string; created_at: string }[]).reverse();
  return {
    lastId: rows.at(-1)?.id ?? 0,
    text: rows.map((m) => `[${m.created_at.slice(5, 16)}] ${m.direction === "in" ? "CLIENTE" : m.sender === "human" ? "EQUIPO" : m.sender === "system" ? "AUTOMÁTICO" : "ASISTENTE"}: ${m.body.replace(/\s+/g, " ").slice(0, 350)}`).join("\n"),
  };
}

export async function scoreContact(tenantId: string, contactId: number): Promise<CrmContact | undefined> {
  const t = tenants.get(tenantId) as CrmTenant | undefined;
  const c = contacts.get(contactId) as CrmContact | undefined;
  if (!t || !c || c.tenant_id !== t.id) return undefined;
  const { text, lastId } = transcript(c.id);
  if (!text) return c;
  const stages = STAGES.map((s) => `- ${s.id}: ${s.label} (${s.hint})`).join("\n");
  const prompt = `Eres el analista comercial de "${t.name}". Califica a este cliente según su conversación de WhatsApp (hoy es ${new Date().toISOString().slice(0, 10)}).
Etapas del embudo:
${stages}

Etapa actual: ${c.stage || "nuevo"}${c.stage_manual ? " (la puso una persona del equipo)" : ""}.
${c.from_ad ? "Llegó desde un anuncio pagado.\n" : ""}
CONVERSACIÓN:
${text}

Responde SOLO con JSON:
{"etapa": "una de: ${STAGE_IDS.join(", ")}",
 "puntaje": número 0-100 (probabilidad real de compra: 0-30 frío, 31-65 tibio, 66-100 caliente),
 "temperatura": "caliente" | "tibio" | "frio",
 "resumen": "máximo 140 caracteres: qué busca (producto/servicio, talla, cantidad, mayor o detal, ciudad) y objeciones",
 "siguiente_paso": "máximo 100 caracteres: la acción concreta para cerrar",
 "valor": número entero estimado del pedido en pesos si se puede deducir de precios mencionados, si no null}
No incluyas teléfonos, documentos ni datos clínicos. Si el cliente lleva más de 3 días sin responder y no compró, la etapa es "perdido".`;
  const res = await generateWithFallback(modelChain(t.model), (model) => ({
    model,
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    config: { responseMimeType: "application/json", temperature: 0.2, maxOutputTokens: 600, ...(/gemini-([3-9]|\d{2})/.test(model) && { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }) },
  }), tenantGeminiKeys(t));
  const um = res.usageMetadata;
  if (um) aiUsage.add(t.id, "gemini", um.promptTokenCount ?? 0, (um.candidatesTokenCount ?? 0) + (um.thoughtsTokenCount ?? 0));
  let out: { etapa?: string; puntaje?: number; temperatura?: string; resumen?: string; siguiente_paso?: string; valor?: number | null } = {};
  try { out = JSON.parse(res.text ?? "{}"); } catch { throw new Error("La IA no devolvió la calificación en el formato esperado"); }
  const score = Math.max(0, Math.min(100, Math.round(Number(out.puntaje) || 0)));
  const temp = ["caliente", "tibio", "frio"].includes(String(out.temperatura)) ? String(out.temperatura) : score >= 66 ? "caliente" : score >= 31 ? "tibio" : "frio";
  const value = out.valor != null && Number(out.valor) > 0 ? Math.round(Number(out.valor)) : null;
  db.prepare(`UPDATE contacts SET score = ?, temperature = ?, crm_summary = ?, crm_next = ?, deal_value = COALESCE(?, deal_value), scored_at = datetime('now'), scored_msg_id = ? WHERE id = ?`)
    .run(score, temp, String(out.resumen ?? "").slice(0, 200), String(out.siguiente_paso ?? "").slice(0, 160), value, lastId, c.id);
  // Etapa: lo que pone una persona manda; la IA solo avanza (o marca perdido / revive un perdido que vuelve a escribir)
  const ai = String(out.etapa ?? "");
  if (t.crm_auto !== 0 && STAGE_IDS.includes(ai) && ai !== (c.stage || "nuevo")) {
    const cur = c.stage || "nuevo";
    const lockedByHuman = c.stage_manual && (cur === "ganado" || cur === "perdido" || rank(ai) < rank(cur));
    const forward = rank(ai) > rank(cur) && ai !== "perdido";
    const revive = cur === "perdido" && ai !== "perdido" && !c.stage_manual;
    const lost = ai === "perdido" && cur !== "ganado";
    if (!lockedByHuman && (forward || revive || lost)) {
      setStage(c.id, ai, false);
      if (ai === "cierre") addLabel(t, c, "pedido", String(out.resumen ?? "").slice(0, 200) || null, "embudo");
    }
  }
  return contacts.get(c.id) as CrmContact;
}

/** Califica los chats con mensajes nuevos (cuando la conversación se calmó unos minutos). */
async function scoreDue(limit = 25) {
  const due = db.prepare(
    `SELECT c.id, c.tenant_id FROM contacts c JOIN tenants t ON t.id = c.tenant_id
     WHERE t.active = 1 AND t.crm_auto = 1
       AND EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = c.id AND m.direction = 'in' AND m.created_at >= datetime('now','-3 days'))
       AND (SELECT MAX(id) FROM messages m WHERE m.contact_id = c.id) > COALESCE(c.scored_msg_id, 0)
       AND (SELECT MAX(created_at) FROM messages m WHERE m.contact_id = c.id) <= datetime('now','-4 minutes')
     ORDER BY c.id DESC LIMIT ?`,
  ).all(limit) as { id: number; tenant_id: string }[];
  for (const { id, tenant_id } of due) {
    try { await scoreContact(tenant_id, id); } catch (e) {
      console.warn(`[${tenant_id}] no se pudo calificar el contacto ${id}:`, (e as Error).message);
      db.prepare("UPDATE contacts SET scored_msg_id = (SELECT MAX(id) FROM messages WHERE contact_id = ?) WHERE id = ?").run(id, id); // no reintentar en bucle
    }
  }
}

/** Los clientes sin respuesta hace más de 3 días que no compraron pasan a perdido (sin gastar IA). */
function markStale() {
  db.prepare(`UPDATE contacts SET stage = 'perdido', stage_at = datetime('now')
    WHERE COALESCE(stage,'nuevo') NOT IN ('ganado','perdido') AND stage_manual = 0
      AND (SELECT MAX(created_at) FROM messages m WHERE m.contact_id = contacts.id AND m.direction = 'in') <= datetime('now','-3 days')
      AND (SELECT MAX(created_at) FROM messages m WHERE m.contact_id = contacts.id AND m.direction = 'in') >= datetime('now','-30 days')`).run();
}

// ---------- Seguimiento automático ----------
/** Hora local de Bogotá (0-23): no se escribe de noche. */
const bogotaHour = () => Number(new Date().toLocaleString("en-US", { timeZone: "America/Bogota", hour: "numeric", hour12: false })) % 24;
export const FOLLOWUP_FROM_HOUR = 7, FOLLOWUP_TO_HOUR = 21;

/** Chats en los que el asistente preguntó algo, el cliente no contestó y ya pasó el tiempo de espera. */
export function followupCandidates(tenantId?: string) {
  return db.prepare(
    `SELECT c.id contact_id, c.tenant_id, t.followup_minutes mins, li.id last_in_id
     FROM contacts c JOIN tenants t ON t.id = c.tenant_id
     JOIN messages lr ON lr.id = (SELECT id FROM messages m WHERE m.contact_id = c.id AND m.sender != 'system' ORDER BY m.id DESC LIMIT 1)
     JOIN messages li ON li.id = (SELECT id FROM messages m WHERE m.contact_id = c.id AND m.direction = 'in' ORDER BY m.id DESC LIMIT 1)
     WHERE t.active = 1 AND t.followup_enabled = 1 AND (? IS NULL OR c.tenant_id = ?)
       AND c.bot_paused = 0 AND c.opted_out_at IS NULL
       AND COALESCE(c.stage,'nuevo') NOT IN ('ganado','perdido')
       AND lr.direction = 'out' AND lr.sender = 'bot'
       AND lr.created_at <= datetime('now', '-' || t.followup_minutes || ' minutes')
       AND li.created_at >= datetime('now', '-23 hours')           -- ventana de 24 h abierta
       AND COALESCE(c.followup_in_id, 0) != li.id                    -- una sola vez por cada silencio
       AND NOT EXISTS (SELECT 1 FROM handoffs h WHERE h.contact_id = c.id AND h.resolved_at IS NULL)
     LIMIT 40`,
  ).all(tenantId ?? null, tenantId ?? null) as { contact_id: number; tenant_id: string; mins: number; last_in_id: number }[];
}

export async function runFollowups(opts: { anyHour?: boolean; tenantId?: string } = {}): Promise<number> {
  if (!opts.anyHour) { const h = bogotaHour(); if (h < FOLLOWUP_FROM_HOUR || h >= FOLLOWUP_TO_HOUR) return 0; }
  let sent = 0;
  for (const f of followupCandidates(opts.tenantId)) {
    const tenant = tenants.get(f.tenant_id) as CrmTenant | undefined;
    const contact = contacts.get(f.contact_id);
    if (!tenant || !contact || isOldConversation(tenant, contact)) continue;
    // Se marca antes de enviar: aunque falle, nunca se manda dos veces por el mismo silencio
    db.prepare("UPDATE contacts SET followup_in_id = ?, followup_at = datetime('now') WHERE id = ?").run(f.last_in_id, contact.id);
    await serial(contact.id, async () => {
      const c = contacts.get(contact.id)!;
      if (c.bot_paused || (await skipByScope(tenant, c))) return;
      const mins = Math.round((Date.now() - new Date(String((db.prepare("SELECT created_at FROM messages WHERE contact_id = ? AND sender != 'system' ORDER BY id DESC LIMIT 1").get(c.id) as { created_at: string }).created_at).replace(" ", "T") + "Z").getTime()) / 60_000);
      if (await replyWithAgent(tenant, c, [], { followupMinutes: mins })) { sent++; console.log(`[${tenant.id}] seguimiento enviado a ${c.wa_id} (${mins} min sin respuesta)`); }
    });
  }
  return sent;
}

export function startCrmScheduler() {
  const followTick = () => void runFollowups().catch((e) => console.warn("[seguimiento] error:", (e as Error).message));
  const scoreTick = () => void (async () => { markStale(); await scoreDue(); })().catch((e) => console.warn("[crm] error:", (e as Error).message));
  setTimeout(followTick, 90_000).unref();
  setInterval(followTick, 5 * 60_000).unref();
  setTimeout(scoreTick, 120_000).unref();
  setInterval(scoreTick, 5 * 60_000).unref();
}
