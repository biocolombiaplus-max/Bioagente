/**
 * Módulo de la agencia: facturación mensual de cada cliente, recibos, contratos,
 * suspensión automática por no pago, prospectos de la landing y ajustes del sitio.
 */
import { whatsappUsage } from "./usage.js";
import crypto from "node:crypto";
import { aiUsage, db, tenants, type Tenant } from "./db.js";
import { onClientPayment } from "./sellers.js";
import { config } from "./config.js";
import { clientCountry, contractDataClause, countryOf, E_SIGNATURE } from "./legal.js";
import { sectorGroup } from "./sector-catalog.js";
import { tenantGeminiKeys } from "./llm/gemini.js";

db.exec(`
CREATE TABLE IF NOT EXISTS billing (
  tenant_id      TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  legal_name     TEXT NOT NULL DEFAULT '',   -- razón social
  nit            TEXT NOT NULL DEFAULT '',
  contact_name   TEXT NOT NULL DEFAULT '',
  contact_phone  TEXT NOT NULL DEFAULT '',   -- WhatsApp del dueño/encargado (para cobros y recibos)
  contact_email  TEXT NOT NULL DEFAULT '',
  city           TEXT NOT NULL DEFAULT '',
  sector         TEXT NOT NULL DEFAULT '',
  plan           TEXT NOT NULL DEFAULT 'Pro',
  monthly_price  INTEGER NOT NULL DEFAULT 0, -- en pesos
  setup_fee      INTEGER NOT NULL DEFAULT 0,
  start_date     TEXT,
  next_due_date  TEXT,                       -- AAAA-MM-DD
  grace_days     INTEGER NOT NULL DEFAULT 3,
  auto_suspend   INTEGER NOT NULL DEFAULT 1,
  suspended_at   TEXT,
  notes          TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS payments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  number      TEXT NOT NULL UNIQUE,          -- RC-000001
  concept     TEXT NOT NULL,
  amount      INTEGER NOT NULL,
  method      TEXT NOT NULL DEFAULT 'Transferencia',
  reference   TEXT NOT NULL DEFAULT '',
  period_from TEXT,
  period_to   TEXT,
  paid_at     TEXT NOT NULL DEFAULT (date('now')),
  token       TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS contracts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  token         TEXT NOT NULL UNIQUE,
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,               -- copia congelada del contrato con los datos del cliente
  accepted_at   TEXT,
  accepted_name TEXT,
  accepted_doc  TEXT,
  accepted_ip   TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS web_leads (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  phone      TEXT NOT NULL,
  company    TEXT NOT NULL DEFAULT '',
  sector     TEXT NOT NULL DEFAULT '',
  message    TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'nuevo',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Migraciones para bases de datos creadas antes (moneda y país)
const addCol = (table: string, col: string, def: string) => {
  const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
};
addCol("billing", "currency", "TEXT NOT NULL DEFAULT 'COP'");
addCol("payments", "currency", "TEXT NOT NULL DEFAULT 'COP'");
addCol("web_leads", "country", "TEXT NOT NULL DEFAULT ''");
addCol("billing", "seller_id", "INTEGER");                 // vendedora/creadora UGC que trajo al cliente
addCol("web_leads", "ref_code", "TEXT NOT NULL DEFAULT ''"); // código de la vendedora en el enlace (?ref=)
addCol("billing", "platform_cost", "INTEGER");                    // costo mensual de su número (vacío = valor general; 0 = cuenta gratis del cliente)
addCol("billing", "meta_paid_by", "TEXT NOT NULL DEFAULT 'cliente'"); // quién paga los mensajes a Meta: cliente | agencia
addCol("billing", "promo_price", "INTEGER");                        // mensualidad con descuento (propuestas)
addCol("billing", "promo_until", "TEXT");                           // hasta qué fecha aplica el descuento (vacío = sin descuento)
addCol("billing", "country", "TEXT NOT NULL DEFAULT ''");           // país del cliente: CO · VE · EC · MX · OTRO
addCol("billing", "hold_until", "TEXT");                            // encendido a mano estando vencido: no se suspende solo hasta esta fecha
// Clientes creados antes: se les asigna el país según su WhatsApp (se puede corregir en el panel)
for (const r of db.prepare("SELECT tenant_id, contact_phone, currency FROM billing WHERE country = ''").all() as { tenant_id: string; contact_phone: string; currency: string }[]) {
  db.prepare("UPDATE billing SET country = ? WHERE tenant_id = ?").run(countryOf(r.contact_phone, r.currency), r.tenant_id);
}

// Formulario de alta que llena el cliente (respuestas completas en JSON)
db.exec(`CREATE TABLE IF NOT EXISTS intake_forms (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  data       TEXT NOT NULL,
  ref_code   TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

// ---------------- Utilidades de fechas (zona Colombia) ----------------
export function today(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/Bogota" }); // AAAA-MM-DD
}
export function addDays(date: string, days: number): string {
  const d = new Date(date + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export function daysBetween(from: string, to: string): number {
  return Math.round((new Date(to + "T12:00:00Z").getTime() - new Date(from + "T12:00:00Z").getTime()) / 86_400_000);
}
export const money = (n: number) => "$" + Math.round(n).toLocaleString("es-CO");
/** Valor con su moneda: "$80.000 COP" o "US$25 USD". */
export const fmtMoney = (n: number, currency = "COP") =>
  currency === "USD" ? `US$${Math.round(n).toLocaleString("en-US")} USD` : `${money(n)} COP`;
export const token = () => crypto.randomBytes(18).toString("base64url");

// ---------------- Facturación ----------------
export interface Billing {
  tenant_id: string;
  legal_name: string;
  nit: string;
  contact_name: string;
  contact_phone: string;
  contact_email: string;
  city: string;
  sector: string;
  plan: string;
  seller_id: number | null;
  platform_cost: number | null;
  meta_paid_by: string;
  promo_price: number | null;
  promo_until: string | null;
  country: string;
  currency: string; // COP (Colombia) | USD (Venezuela, Ecuador, México...)
  monthly_price: number;
  setup_fee: number;
  start_date: string | null;
  next_due_date: string | null;
  grace_days: number;
  auto_suspend: number;
  suspended_at: string | null;
  hold_until?: string | null;
  notes: string;
}

export const BILLING_FIELDS = [
  "legal_name", "nit", "contact_name", "contact_phone", "contact_email", "city", "sector", "plan", "currency",
  "monthly_price", "setup_fee", "start_date", "next_due_date", "grace_days", "auto_suspend", "notes", "seller_id",
  "platform_cost", "meta_paid_by", "promo_price", "promo_until", "country",
] as const;

/** Mensualidad vigente: la promocional mientras dure el descuento, si no la normal. */
export const priceNow = (b: Pick<Billing, "monthly_price" | "promo_price" | "promo_until">): number =>
  b.promo_price != null && b.promo_until && b.promo_until >= today() ? b.promo_price : b.monthly_price || 0;

export type BillingStatus = "al_dia" | "por_vencer" | "vence_hoy" | "en_gracia" | "suspendido" | "sin_fecha";

export function billingStatus(b: Billing, t: Tenant): { status: BillingStatus; days: number | null } {
  if (b.suspended_at && !t.active) return { status: "suspendido", days: b.next_due_date ? daysBetween(today(), b.next_due_date) : null };
  if (!b.next_due_date) return { status: "sin_fecha", days: null };
  const days = daysBetween(today(), b.next_due_date);
  if (days > 5) return { status: "al_dia", days };
  if (days > 0) return { status: "por_vencer", days };
  if (days === 0) return { status: "vence_hoy", days };
  return { status: "en_gracia", days };
}

export const billing = {
  get(tenantId: string): Billing {
    db.prepare("INSERT OR IGNORE INTO billing (tenant_id) VALUES (?)").run(tenantId);
    return db.prepare("SELECT * FROM billing WHERE tenant_id = ?").get(tenantId) as Billing;
  },
  update(tenantId: string, patch: Partial<Billing>): Billing {
    billing.get(tenantId);
    const cols = Object.keys(patch).filter((k) => (BILLING_FIELDS as readonly string[]).includes(k));
    if (cols.length) {
      db.prepare(`UPDATE billing SET ${cols.map((c) => `${c} = @${c}`).join(", ")} WHERE tenant_id = @tenant_id`).run({
        ...Object.fromEntries(cols.map((c) => [c, (patch as any)[c] === "" && /date/.test(c) ? null : (patch as any)[c]])),
        tenant_id: tenantId,
      });
    }
    return billing.get(tenantId);
  },
};

function nextReceiptNumber(): string {
  const row = db.prepare("SELECT MAX(id) AS n FROM payments").get() as { n: number | null };
  return "RC-" + String((row.n ?? 0) + 1).padStart(6, "0");
}

export interface Payment {
  id: number;
  tenant_id: string;
  number: string;
  concept: string;
  amount: number;
  currency: string;
  method: string;
  reference: string;
  period_from: string | null;
  period_to: string | null;
  paid_at: string;
  token: string;
  created_at: string;
}

/**
 * Registra un pago: genera el recibo, corre la próxima fecha de cobro N×30 días
 * y reactiva el agente si estaba suspendido por falta de pago.
 */
export function registerPayment(
  tenantId: string,
  input: { amount: number; method?: string; reference?: string; months?: number; concept?: string; paid_at?: string },
): Payment {
  const t = tenants.get(tenantId);
  if (!t) throw new Error("Cliente no encontrado");
  const b = billing.get(tenantId);
  const months = Math.max(0, Math.min(12, Math.floor(input.months ?? 1)));
  const amount = Math.round(Number(input.amount));
  if (!(amount > 0)) throw new Error("El valor del pago debe ser mayor a 0");

  const paidAt = input.paid_at || today();
  // Para comisiones: ¿es el primer pago de mensualidad? ¿pagó en o antes de la fecha de corte?
  const isFirst = !db.prepare("SELECT 1 FROM payments WHERE tenant_id = ? AND period_from IS NOT NULL").get(tenantId);
  const onTime = !!b.next_due_date && paidAt <= b.next_due_date;

  return db.transaction(() => {
    let from: string | null = null;
    let to: string | null = null;
    if (months > 0) {
      // Si está al día, el nuevo periodo empieza en la fecha de corte; si estaba vencido o sin fecha, desde hoy
      from = b.next_due_date && b.next_due_date >= today() ? b.next_due_date : today();
      to = addDays(from, 30 * months);
      billing.update(tenantId, { next_due_date: to, ...(b.start_date ? {} : { start_date: from }) });
      db.prepare("UPDATE billing SET suspended_at = NULL, hold_until = NULL WHERE tenant_id = ?").run(tenantId);
      if (b.suspended_at) tenants.upsert({ id: tenantId, active: 1 });
    }
    const p = {
      tenant_id: tenantId,
      number: nextReceiptNumber(),
      concept: input.concept || (months > 0 ? `Mensualidad agente WhatsApp IA – Plan ${b.plan}${months > 1 ? ` (${months} meses)` : ""}` : "Pago"),
      amount,
      currency: b.currency || "COP",
      method: input.method || "Transferencia",
      reference: input.reference || "",
      period_from: from,
      period_to: to,
      paid_at: input.paid_at || today(),
      token: token(),
    };
    const res = db
      .prepare(
        `INSERT INTO payments (tenant_id, number, concept, amount, currency, method, reference, period_from, period_to, paid_at, token)
         VALUES (@tenant_id, @number, @concept, @amount, @currency, @method, @reference, @period_from, @period_to, @paid_at, @token)`,
      )
      .run(p);
    const s = site.get();
    onClientPayment(tenantId, Number(res.lastInsertRowid), months, isFirst, onTime, {
      sale: s.commission_sale ?? 50000,
      renewal: s.commission_renewal ?? 12000,
    });
    return db.prepare("SELECT * FROM payments WHERE id = ?").get(res.lastInsertRowid) as Payment;
  })();
}

export const payments = {
  forTenant: (tenantId: string) =>
    db.prepare("SELECT * FROM payments WHERE tenant_id = ? ORDER BY id DESC").all(tenantId) as Payment[],
  byToken: (tok: string) => db.prepare("SELECT * FROM payments WHERE token = ?").get(tok) as Payment | undefined,
  /** Lo cobrado en el mes, separado por moneda. */
  monthTotal: () => {
    const rows = db
      .prepare("SELECT currency, COALESCE(SUM(amount),0) AS s FROM payments WHERE paid_at >= ? GROUP BY currency")
      .all(today().slice(0, 7) + "-01") as { currency: string; s: number }[]; // mes en hora de Colombia
    return { COP: rows.find((r) => r.currency === "COP")?.s ?? 0, USD: rows.find((r) => r.currency === "USD")?.s ?? 0 };
  },
};

/** Suspende los agentes con pago vencido más allá de los días de gracia. Se ejecuta cada hora. */
/**
 * Apagar / encender el agente a mano (botón de la lista de clientes).
 * Apagado: queda "suspendido" (el panel del cliente lo muestra y al registrar el pago se enciende solo).
 * Encendido estando vencido: se le dan HOLD_DAYS días antes de que el cobro automático lo vuelva a apagar.
 */
export const HOLD_DAYS = 5;
export function setAgentActive(tenantId: string, active: boolean): { active: boolean; hold_until: string | null } {
  const b = billing.get(tenantId);
  tenants.upsert({ id: tenantId, active: active ? 1 : 0 });
  let hold: string | null = null;
  if (!active) {
    db.prepare("UPDATE billing SET suspended_at = COALESCE(suspended_at, datetime('now')), hold_until = NULL WHERE tenant_id = ?").run(tenantId);
  } else {
    const overdue = !!b?.next_due_date && b.next_due_date < today();
    hold = overdue ? addDays(today(), HOLD_DAYS) : null;
    db.prepare("UPDATE billing SET suspended_at = NULL, hold_until = ? WHERE tenant_id = ?").run(hold, tenantId);
  }
  console.log(`[cobros] ${tenantId} ${active ? "encendido" : "apagado"} a mano${hold ? ` (sin auto-suspensión hasta ${hold})` : ""}`);
  return { active, hold_until: hold };
}

export function runBillingCheck(): string[] {
  const suspended: string[] = [];
  const rows = db
    .prepare(
      `SELECT b.*, t.active FROM billing b JOIN tenants t ON t.id = b.tenant_id
       WHERE b.auto_suspend = 1 AND b.next_due_date IS NOT NULL AND t.active = 1
         AND (b.hold_until IS NULL OR b.hold_until < date('now'))`,
    )
    .all() as (Billing & { active: number })[];
  for (const b of rows) {
    if (daysBetween(b.next_due_date!, today()) > b.grace_days) {
      tenants.upsert({ id: b.tenant_id, active: 0 });
      db.prepare("UPDATE billing SET suspended_at = datetime('now') WHERE tenant_id = ?").run(b.tenant_id);
      suspended.push(b.tenant_id);
      console.warn(`[cobros] ${b.tenant_id} suspendido por falta de pago (vencía ${b.next_due_date})`);
    }
  }
  return suspended;
}

// ---------------- Ajustes del sitio / landing ----------------
export { DEFAULT_SITE, type Plan, type SiteSettings } from "./site-defaults.js";
import { DEFAULT_SITE, type SiteSettings } from "./site-defaults.js";

export const site = {
  get(): SiteSettings {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'site'").get() as { value: string } | undefined;
    return { ...DEFAULT_SITE, ...(row ? JSON.parse(row.value) : {}) };
  },
  set(patch: Partial<SiteSettings>): SiteSettings {
    const merged = { ...site.get(), ...patch };
    db.prepare("INSERT INTO settings (key, value) VALUES ('site', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      JSON.stringify(merged),
    );
    return merged;
  },
};

// ---------------- Contratos ----------------
export const DEFAULT_CONTRACT = `CONTRATO DE PRESTACIÓN DE SERVICIOS DE AGENTE VIRTUAL DE WHATSAPP CON INTELIGENCIA ARTIFICIAL

Entre {{agencia}}{{agencia_nit}}, en adelante EL PRESTADOR, y {{cliente}}{{cliente_nit}}, representada por {{contacto}}, en adelante EL CLIENTE, se celebra el presente contrato, que se rige por las siguientes cláusulas:

PRIMERA – OBJETO. EL PRESTADOR configurará, pondrá en funcionamiento y mantendrá un agente virtual con inteligencia artificial conectado a la línea de WhatsApp Business de EL CLIENTE mediante la API oficial de WhatsApp Business Platform (Meta), bajo el plan {{plan}}.

SEGUNDA – VALOR Y FORMA DE PAGO. EL CLIENTE pagará una mensualidad de {{valor}} por periodos de treinta (30) días, de forma anticipada, a partir del {{fecha_inicio}}. {{instalacion}}Los cargos que Meta cobre por mensajes de plantilla y los costos de uso de los proveedores de inteligencia artificial que superen lo incluido en el plan se informarán previamente a EL CLIENTE.

TERCERA – SUSPENSIÓN. Si el pago no se recibe dentro de los {{gracia}} días siguientes a la fecha de corte, el servicio se suspenderá automáticamente y se reactivará al registrarse el pago.

CUARTA – OBLIGACIONES DE EL CLIENTE. Suministrar información veraz sobre sus productos y servicios; mantener activa su cuenta de WhatsApp Business y su verificación en Meta; obtener la autorización de sus usuarios antes de enviar mensajes promocionales; cumplir las políticas de WhatsApp Business y la normatividad aplicable.

QUINTA – {{proteccion_datos}}

SEXTA – ALCANCE DE LA INTELIGENCIA ARTIFICIAL. El agente responde con base en la información entregada por EL CLIENTE. Puede cometer errores y no reemplaza el criterio profesional (médico, legal, financiero u otro). EL CLIENTE podrá revisar y tomar el control de las conversaciones en cualquier momento desde el panel.

SÉPTIMA – DURACIÓN Y TERMINACIÓN. El contrato es de duración indefinida y cualquiera de las partes puede terminarlo avisando por escrito con quince (15) días de anticipación. No hay reembolso de periodos ya iniciados.

OCTAVA – ACEPTACIÓN ELECTRÓNICA. Las partes aceptan que este contrato se perfecciona mediante aceptación electrónica, que queda registrada con nombre, documento, fecha, hora y dirección IP, con plena validez conforme a {{ley_electronica}}.

Ciudad: {{ciudad}}. Fecha de emisión: {{fecha}}.`;

export function contractTemplate(): string {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'contract_template'").get() as { value: string } | undefined;
  return row?.value ?? DEFAULT_CONTRACT;
}
export function setContractTemplate(text: string): void {
  db.prepare(
    "INSERT INTO settings (key, value) VALUES ('contract_template', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(text);
}

export interface Contract {
  id: number;
  tenant_id: string;
  token: string;
  title: string;
  body: string;
  accepted_at: string | null;
  accepted_name: string | null;
  accepted_doc: string | null;
  accepted_ip: string | null;
  created_at: string;
}

export const contracts = {
  create(tenantId: string): Contract {
    const t = tenants.get(tenantId);
    if (!t) throw new Error("Cliente no encontrado");
    const b = billing.get(tenantId);
    const s = site.get();
    const vars: Record<string, string> = {
      agencia: s.agency_legal_name || s.agency_name,
      agencia_nit: s.agency_nit ? `, identificada con NIT ${s.agency_nit}` : "",
      cliente: b.legal_name || t.name,
      cliente_nit: b.nit ? `, identificada con NIT/C.C. ${b.nit}` : "",
      contacto: b.contact_name || "su representante legal",
      plan: b.plan,
      valor: b.promo_price != null && b.promo_until && b.promo_until >= today()
        ? `${fmtMoney(b.promo_price, b.currency)} (valor con descuento hasta el ${b.promo_until}; a partir de esa fecha, ${fmtMoney(b.monthly_price, b.currency)})`
        : fmtMoney(b.monthly_price, b.currency),
      fecha_inicio: b.start_date || b.next_due_date || today(),
      instalacion: b.setup_fee ? `Adicionalmente pagará un valor único de configuración de ${fmtMoney(b.setup_fee, b.currency)}. ` : "",
      gracia: String(b.grace_days),
      ciudad: b.city || s.agency_city,
      fecha: today(),
    };
    // Protección de datos según el país del cliente (y confidencialidad clínica si es del sector salud)
    const country = clientCountry(b);
    vars.proteccion_datos = contractDataClause({ country, health: sectorGroup(b.sector || t.business_type) === "salud", place: "", who: "" });
    vars.ley_electronica = E_SIGNATURE[country];
    let tpl = contractTemplate();
    if (!tpl.includes("{{proteccion_datos}}")) {
      // plantillas guardadas antes: se reemplaza la cláusula de datos antigua o se agrega antes de la fecha
      tpl = /QUINTA – DATOS PERSONALES\.[^\n]*/.test(tpl) ? tpl.replace(/QUINTA – DATOS PERSONALES\.[^\n]*/, "QUINTA – {{proteccion_datos}}")
        : /\nCiudad:/.test(tpl) ? tpl.replace(/\nCiudad:/, "\n{{proteccion_datos}}\n\nCiudad:") : tpl + "\n\n{{proteccion_datos}}";
    }
    const body = tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");
    const res = db
      .prepare("INSERT INTO contracts (tenant_id, token, title, body) VALUES (?, ?, ?, ?)")
      .run(tenantId, token(), `Contrato de servicio – ${t.name}`, body);
    return db.prepare("SELECT * FROM contracts WHERE id = ?").get(res.lastInsertRowid) as Contract;
  },
  forTenant: (tenantId: string) =>
    db.prepare("SELECT * FROM contracts WHERE tenant_id = ? ORDER BY id DESC").all(tenantId) as Contract[],
  byToken: (tok: string) => db.prepare("SELECT * FROM contracts WHERE token = ?").get(tok) as Contract | undefined,
  accept(tok: string, name: string, doc: string, ip: string): void {
    db.prepare(
      "UPDATE contracts SET accepted_at = datetime('now'), accepted_name = ?, accepted_doc = ?, accepted_ip = ? WHERE token = ? AND accepted_at IS NULL",
    ).run(name, doc, ip, tok);
  },
};

// ---------------- Prospectos de la landing ----------------
export const webLeads = {
  create(l: { name: string; phone: string; company?: string; sector?: string; message?: string; country?: string; ref_code?: string }): number {
    const res = db
      .prepare("INSERT INTO web_leads (name, phone, company, sector, message, country, ref_code) VALUES (@name, @phone, @company, @sector, @message, @country, @ref_code)")
      .run({ company: "", sector: "", message: "", country: "", ref_code: "", ...l });
    return Number(res.lastInsertRowid);
  },
  list: () => db.prepare("SELECT * FROM web_leads ORDER BY id DESC LIMIT 500").all(),
  setStatus: (id: number, status: string) => db.prepare("UPDATE web_leads SET status = ? WHERE id = ?").run(status, id),
};

/** Tarifas de Meta para un cliente según su país/moneda (configurables en el panel). */
export function metaRates(st: ReturnType<typeof site.get>, b: { currency?: string | null }) {
  const rateUsd = b.currency === "USD" ? st.cost_meta_rate_intl ?? 0.01 : st.cost_meta_rate_co ?? 0.0008;
  return { freeTier: st.cost_meta_free ?? 1000, rateUsd, templateRateUsd: st.cost_meta_rate_marketing ?? 0.0125 };
}

/** Resumen de todos los clientes para el tablero de la agencia. */
export function clientsOverview() {
  return tenants.list().map((t) => {
    const b = billing.get(t.id);
    const last = db.prepare("SELECT number, amount, paid_at, token FROM payments WHERE tenant_id = ? ORDER BY id DESC LIMIT 1").get(t.id);
    const contract = db
      .prepare("SELECT token, accepted_at FROM contracts WHERE tenant_id = ? ORDER BY id DESC LIMIT 1")
      .get(t.id);
    const { access_token_enc, portal_key_hash, wa_pin_enc, kapso_key_enc, gemini_key_enc, gemini_backup_enc, portal_key_enc, ...pub } = t as typeof t & { kapso_key_enc?: string | null; gemini_key_enc?: string | null; gemini_backup_enc?: string | null; portal_key_enc?: string | null };
    const u = aiUsage.thisMonth(t.id);
    const ai_cost_cop = Math.round(
      ((u.input_tokens / 1e6) * config.aiPriceInUsdPerM + (u.output_tokens / 1e6) * config.aiPriceOutUsdPerM) * config.usdToCop,
    );
    const st = site.get();
    const plan = st.plans.find((p) => p.name === b.plan);
    const ready = !!(t.phone_number_id && t.access_token_enc);
    // WhatsApp del mes: Meta cobra solo lo enviado por la API (no lo que el equipo envía desde el celular ni lo de anuncios)
    const wu = whatsappUsage(t.id, metaRates(st, b));
    const service = wu.service;
    const billable = wu.billable_service + wu.billable_templates;
    const meta_cost_cop = b.meta_paid_by === "agencia" ? Math.round(wu.meta_cost_usd * config.usdToCop) : 0;
    // Plataforma: solo los números conectados por Kapso pagan plataforma (conexión directa con Meta = $0), salvo valor propio del cliente
    const platform_cost_cop = ready ? b.platform_cost ?? (t.connected_via === "kapso" ? st.cost_platform ?? 0 : 0) : 0;
    const commission_cop = b.seller_id ? st.commission_renewal ?? 0 : 0;
    const revenue_cop = priceNow(b) * (b.currency === "USD" ? config.usdToCop : 1);
    return {
      ...pub,
      usage: {
        ...u,
        ai_cost_cop,
        conversation_limit: plan?.conversations ?? 0,
        service_messages: service,
        meta_billable: billable,
        meta_cost_cop,
        meta_paid_by: b.meta_paid_by,
        meta_cost_usd: wu.meta_cost_usd,
        whatsapp: wu,
        platform_cost_cop,
        commission_cop,
        revenue_cop,
        // ganancia real en pesos: mensualidad − IA − plataforma − Meta − comisión de la vendedora
        margin_cop: revenue_cop - ai_cost_cop - platform_cost_cop - meta_cost_cop - commission_cop,
      },
      whatsapp_ready: !!(t.phone_number_id && t.access_token_enc),
      has_portal_key: !!portal_key_hash,
      has_own_kapso_key: !!kapso_key_enc,
      has_own_gemini_key: !!gemini_key_enc,
      // Claves de respaldo: solo los 4 últimos caracteres para reconocerlas
      gemini_backups: tenantGeminiKeys({ gemini_backup_enc }).map((k) => "…" + k.slice(-4)),
      billing: { ...b, price_now: priceNow(b) },
      billing_status: billingStatus(b, t),
      last_payment: last ?? null,
      contract: contract ?? null,
      intake_at: (db.prepare("SELECT created_at FROM intake_forms WHERE tenant_id = ? ORDER BY id DESC LIMIT 1").get(t.id) as { created_at: string } | undefined)?.created_at ?? null,
    };
  });
}
