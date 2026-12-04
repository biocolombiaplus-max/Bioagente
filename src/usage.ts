/**
 * Consumo de WhatsApp por cliente y costo real de Meta.
 *
 * Meta cobra POR MENSAJE ENVIADO (los que llegan son gratis):
 * - Respuestas libres dentro de las 24 h (servicio): 1.000 gratis al mes por número y luego tarifa por mensaje.
 * - Lo que el equipo envía desde la app WhatsApp Business del celular (coexistencia): gratis.
 * - Respuestas a quien llega por un anuncio Click-to-WhatsApp: gratis 72 h (free entry point).
 * - Plantillas de marketing / utilidad / autenticación: se cobran según su categoría.
 *
 * Cada estado "sent" que envía Meta trae `pricing` (billable, category, type): lo guardamos por mensaje para
 * que la cifra sea la real; si aún no llegó, se estima con las mismas reglas.
 */
import { db } from "./db.js";

const mcols = (db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]).map((c) => c.name);
if (!mcols.includes("billable")) db.exec("ALTER TABLE messages ADD COLUMN billable INTEGER");     // 1 cobrado · 0 gratis · NULL sin dato
if (!mcols.includes("price_category")) db.exec("ALTER TABLE messages ADD COLUMN price_category TEXT"); // service | marketing | utility | referral_conversion…
const ccols = (db.prepare("PRAGMA table_info(contacts)").all() as { name: string }[]).map((c) => c.name);
if (!ccols.includes("ad_at")) db.exec("ALTER TABLE contacts ADD COLUMN ad_at TEXT"); // último mensaje recibido desde un anuncio

export const AD_FREE_HOURS = 72;

/** Guarda lo que Meta informa sobre el cobro de un mensaje enviado. */
export function recordPricing(waMessageId: string, pricing: any) {
  if (!waMessageId || !pricing) return;
  const category = pricing.type === "free_entry_point" ? "referral_conversion" : String(pricing.category ?? "service");
  // En servicio, el cupo de 1.000 gratis lo aplicamos al calcular el mes (Meta puede marcarlos gratis uno a uno):
  // solo se toma como gratis definitivo lo que viene de un anuncio.
  const free = category === "referral_conversion" || (category !== "service" && (pricing.billable === false || /free/.test(String(pricing.type ?? ""))));
  db.prepare("UPDATE messages SET billable = ?, price_category = ? WHERE wa_message_id = ?").run(free ? 0 : 1, category, waMessageId);
}

/** El contacto escribió desde un anuncio: sus respuestas son gratis durante 72 h. */
export function markAdContact(contactId: number) {
  db.prepare("UPDATE contacts SET ad_at = datetime('now') WHERE id = ?").run(contactId);
}

export const monthStartUtc = () => {
  const month = new Date().toLocaleDateString("en-CA", { timeZone: "America/Bogota" }).slice(0, 7);
  return `${month}-01 05:00:00`; // medianoche de Bogotá en UTC
};

export interface Usage {
  month: string;
  inbound: number;            // mensajes que llegaron (gratis)
  conversations: number;      // personas distintas que escribieron
  bot: number;                // respuestas del asistente
  panel: number;              // respuestas del equipo desde el panel / app de Bioagente (van por la API)
  app: number;                // respuestas del equipo desde la app WhatsApp Business del celular (gratis)
  automatic: number;          // mensajes automáticos (bienvenida/ausencia de la app, avisos)
  templates: number;          // plantillas enviadas
  free_ad: number;            // respuestas gratis por anuncio (72 h)
  service: number;            // mensajes de servicio que cuentan para el cupo de 1.000 gratis
  service_free_tier: number;  // cupo gratis del mes
  billable_service: number;   // de servicio que se pagan
  billable_templates: number; // plantillas que se pagan
  rate_usd: number;
  template_rate_usd: number;     // marketing
  meta_cost_usd: number;
  exact: boolean;             // true si todo viene del dato de cobro de Meta
}

/** Consumo del mes actual de un cliente y lo que cobraría Meta. */
export function whatsappUsage(tenantId: string, opts: { freeTier: number; rateUsd: number; templateRateUsd?: number }): Usage {
  const since = monthStartUtc();
  const one = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(tenantId, since, ...a) as { n: number }).n;
  const inbound = one("SELECT COUNT(*) n FROM messages WHERE tenant_id = ? AND created_at >= ? AND direction = 'in'");
  const conversations = one("SELECT COUNT(DISTINCT contact_id) n FROM messages WHERE tenant_id = ? AND created_at >= ? AND direction = 'in'");
  const out = "FROM messages m WHERE m.tenant_id = ? AND m.created_at >= ? AND m.direction = 'out' AND COALESCE(m.status,'') != 'failed'";
  const app = one(`SELECT COUNT(*) n ${out} AND m.status = 'app' AND m.sender = 'human'`);
  const automatic = one(`SELECT COUNT(*) n ${out} AND m.sender = 'system'`);
  const bot = one(`SELECT COUNT(*) n ${out} AND m.sender = 'bot' AND m.type != 'template'`);
  const panel = one(`SELECT COUNT(*) n ${out} AND m.sender = 'human' AND COALESCE(m.status,'') != 'app' AND m.type != 'template'`);
  const templates = one(`SELECT COUNT(*) n ${out} AND m.type = 'template'`);
  // Enviados por la API (los de la app del celular no se cobran)
  const api = `${out} AND COALESCE(m.status,'') != 'app'`;
  // Gratis por anuncio: Meta lo marcó así, o (sin dato) el contacto escribió desde un anuncio en las 72 h previas
  const free_ad = one(`SELECT COUNT(*) n ${api} AND m.type != 'template' AND (m.price_category = 'referral_conversion'
      OR (m.billable IS NULL AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = m.contact_id AND c.ad_at IS NOT NULL
          AND m.created_at <= datetime(c.ad_at, '+${AD_FREE_HOURS} hours') AND m.created_at >= datetime(c.ad_at, '-1 minute'))))`);
  // Mensajes de servicio: los que Meta marcó como tales (o sin dato aún), sin contar los gratis por anuncio
  const service = one(`SELECT COUNT(*) n ${api} AND m.type != 'template' AND COALESCE(m.price_category, 'service') = 'service' AND COALESCE(m.billable, 1) = 1`);
  // De los de servicio, quitar los estimados como gratis por anuncio que aún no tienen dato de Meta
  const adEstimated = one(`SELECT COUNT(*) n ${api} AND m.type != 'template' AND m.billable IS NULL AND m.price_category IS NULL
      AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = m.contact_id AND c.ad_at IS NOT NULL
          AND m.created_at <= datetime(c.ad_at, '+${AD_FREE_HOURS} hours') AND m.created_at >= datetime(c.ad_at, '-1 minute'))`);
  const serviceCount = Math.max(0, service - adEstimated);
  const billable_service = Math.max(0, serviceCount - opts.freeTier);
  const billable_templates = one(`SELECT COUNT(*) n ${api} AND m.type = 'template' AND COALESCE(m.billable, 1) = 1`);
  const billable_marketing = one(`SELECT COUNT(*) n ${api} AND m.type = 'template' AND COALESCE(m.billable, 1) = 1 AND m.price_category = 'marketing'`);
  const templateRate = opts.templateRateUsd ?? opts.rateUsd;
  const unknown = one(`SELECT COUNT(*) n ${api} AND m.billable IS NULL`);
  return {
    month: since.slice(0, 7),
    inbound, conversations, bot, panel, app, automatic, templates, free_ad,
    service: serviceCount,
    service_free_tier: opts.freeTier,
    billable_service,
    billable_templates,
    rate_usd: opts.rateUsd,
    template_rate_usd: templateRate,
    // Plantillas: marketing a su tarifa; utilidad/autenticación (recordatorios, confirmaciones) a la tarifa por mensaje
    meta_cost_usd: Math.round((billable_service * opts.rateUsd + billable_marketing * templateRate + (billable_templates - billable_marketing) * opts.rateUsd) * 100) / 100,
    exact: unknown === 0,
  };
}
