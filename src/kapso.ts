/**
 * Conexión de WhatsApp a través de Kapso (proveedor de tecnología oficial de Meta).
 *
 * - El cliente recibe un enlace, inicia sesión con Facebook y conecta su número (con coexistencia:
 *   sigue usando WhatsApp Business en el celular).
 * - Los mensajes se envían por el "Meta proxy" de Kapso, que usa el mismo formato de la API de Meta.
 * - Kapso reenvía los eventos de Meta tal cual a /webhook/kapso, firmados con nuestra clave.
 */
import crypto from "node:crypto";
import { config } from "./config.js";
import { decrypt, encrypt } from "./crypto.js";
import { db, tenants, type Tenant } from "./db.js";

export const KAPSO_BASE = () => process.env.KAPSO_API_BASE ?? "https://api.kapso.ai";
export const KAPSO_TOKEN = "kapso"; // marcador guardado como "token" para los números conectados por Kapso

const cols = (db.prepare("PRAGMA table_info(tenants)").all() as { name: string }[]).map((c) => c.name);
if (!cols.includes("kapso_customer_id")) db.exec("ALTER TABLE tenants ADD COLUMN kapso_customer_id TEXT");
if (!cols.includes("kapso_key_enc")) db.exec("ALTER TABLE tenants ADD COLUMN kapso_key_enc TEXT"); // clave propia si el cliente usa su cuenta de Kapso

type KTenant = Tenant & { kapso_customer_id?: string | null; kapso_key_enc?: string | null };

export class KapsoError extends Error {
  constructor(public status: number, public body: unknown) {
    super(kapsoMessage(status, body));
  }
}
function kapsoMessage(status: number, body: any): string {
  if (status === 401 || status === 403) return "Kapso rechazó la clave (revisa KAPSO_API_KEY en el servidor o la clave del cliente)";
  const detail = body?.error?.message ?? body?.error ?? body?.errors?.[0] ?? body?.message;
  return `Kapso respondió ${status}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`;
}

export const kapsoEnabled = () => !!config.kapsoApiKey;
export const isKapso = (t: Tenant) => t.connected_via === "kapso";

/** Clave de Kapso que se usa para este cliente: la suya propia o la de la agencia. */
export function kapsoKey(t: Tenant): string {
  const own = (t as KTenant).kapso_key_enc;
  const key = own ? decrypt(own) : config.kapsoApiKey;
  if (!key) throw new Error("Falta KAPSO_API_KEY en las variables del servidor");
  return key;
}
export function setOwnKey(tenantId: string, key: string | null) {
  db.prepare("UPDATE tenants SET kapso_key_enc = ?, kapso_customer_id = NULL WHERE id = ?").run(key ? encrypt(key.trim()) : null, tenantId);
}

/** Clave con la que Kapso firma los eventos que nos reenvía (derivada de MASTER_KEY: no hay que configurarla). */
export const webhookSecret = () => crypto.createHmac("sha256", config.masterKey).update("kapso-webhook").digest("hex");

export function verifyKapsoSignature(raw: Buffer, signature: string | undefined): boolean {
  if (!signature) return false;
  const expected = crypto.createHmac("sha256", webhookSecret()).update(raw).digest("hex");
  const a = Buffer.from(expected), b = Buffer.from(signature.trim());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function platform(t: Tenant, path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`${KAPSO_BASE()}/platform/v1${path}`, {
    ...init,
    headers: { "X-API-Key": kapsoKey(t), "Content-Type": "application/json", Accept: "application/json", ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new KapsoError(res.status, body);
  return body;
}

/** Firma del enlace de regreso para que nadie pueda asignar un número a otro cliente. */
const sign = (tenantId: string) => crypto.createHmac("sha256", config.masterKey).update("kapso-return:" + tenantId).digest("hex").slice(0, 24);
export const checkReturn = (tenantId: string, sig: string) => {
  const a = Buffer.from(sign(tenantId)), b = Buffer.from(String(sig));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

async function ensureCustomer(t: KTenant): Promise<string> {
  if (t.kapso_customer_id) return t.kapso_customer_id;
  // Si ya existe en Kapso (p. ej. se creó antes con el mismo ID), se reutiliza
  const found = await platform(t, `/customers?external_customer_id=${encodeURIComponent(t.id)}&per_page=1`).catch(() => null);
  let id = found?.data?.[0]?.id as string | undefined;
  if (!id) {
    const r = await platform(t, "/customers", { method: "POST", body: JSON.stringify({ customer: { name: t.name, external_customer_id: t.id } }) });
    id = r.data?.id;
  }
  if (!id) throw new Error("Kapso no devolvió el cliente creado");
  db.prepare("UPDATE tenants SET kapso_customer_id = ? WHERE id = ?").run(id, t.id);
  return id;
}

export type ConnectionMode = "coexistence" | "dedicated" | "both";

/** Crea el enlace de conexión (vence en 30 días; al crear uno nuevo, Kapso anula el anterior). */
export async function createSetupLink(tenantId: string, opts: { mode: ConnectionMode; metaBilling: "customer_managed" | "partner_managed" }) {
  const t = tenants.get(tenantId) as KTenant | undefined;
  if (!t) throw new Error("Cliente no encontrado");
  const customerId = await ensureCustomer(t);
  const back = `${config.publicUrl}/kapso/${encodeURIComponent(t.id)}.${sign(t.id)}`;
  const r = await platform(t, `/customers/${customerId}/setup_links`, {
    method: "POST",
    body: JSON.stringify({
      setup_link: {
        success_redirect_url: `${back}/listo`,
        failure_redirect_url: `${back}/error`,
        allowed_connection_types: opts.mode === "both" ? ["coexistence", "dedicated"] : [opts.mode],
        meta_billing_mode: opts.metaBilling,
        language: "es",
        theme_config: { primary_color: "#0e9f6e", background_color: "#ffffff", text_color: "#0f1d18", muted_text_color: "#62736d", card_color: "#f3f7f5", border_color: "#e2e9e6" },
      },
    }),
  });
  return { url: r.data?.url as string, expires_at: r.data?.expires_at as string | undefined };
}

/** Comprueba en Kapso que el número es de este cliente, lo guarda y activa el reenvío de mensajes. */
export async function linkNumber(tenantId: string, phoneNumberId: string, fromAdmin = false) {
  const t = tenants.get(tenantId) as KTenant | undefined;
  if (!t) throw new Error("Cliente no encontrado");
  const n = (await platform(t, `/whatsapp/phone_numbers/${encodeURIComponent(phoneNumberId)}`)).data;
  if (!n) throw new Error("Kapso no encontró ese número");
  if (!fromAdmin && t.kapso_customer_id && n.customer_id && n.customer_id !== t.kapso_customer_id) throw new Error("Ese número pertenece a otro cliente en Kapso");
  const other = tenants.byPhoneNumberId(String(n.phone_number_id));
  if (other && other.id !== t.id) throw new Error(`Ese número ya está asignado al cliente ${other.name}`);
  tenants.upsert({
    id: t.id,
    phone_number_id: String(n.phone_number_id),
    waba_id: n.business_account_id ? String(n.business_account_id) : t.waba_id,
    access_token: KAPSO_TOKEN,
    connected_via: "kapso",
    coexistence: n.is_coexistence ? 1 : 0,
  });
  await ensureWebhook(tenants.get(t.id)!);
  return { phone: n.display_phone_number as string | undefined, name: (n.display_name ?? n.name) as string | undefined, coexistence: !!n.is_coexistence };
}

/**
 * Kapso reenvía a nuestro servidor los eventos de Meta de ese número (solo se permite uno por número).
 * Siempre se reescribe con nuestra URL, nuestra clave de firma y activo: si Kapso lo pausó por fallos, o alguien lo
 * creó desde el panel de Kapso con otra clave (firma inválida → Kapso reintenta, falla y lo pausa), queda reparado.
 * Un webhook tipo "kapso" que apunte a Bioagente se apaga: manda otro formato y no sirve aquí.
 */
export async function ensureWebhook(t: Tenant) {
  const url = `${config.publicUrl}/webhook/kapso`;
  const list = await platform(t, `/whatsapp/phone_numbers/${t.phone_number_id}/webhooks`).catch(() => ({ data: [] }));
  const hooks: any[] = list.data ?? [];
  for (const w of hooks.filter((w) => w.kind !== "meta" && w.active !== false && String(w.url ?? "").startsWith(config.publicUrl))) {
    await platform(t, `/whatsapp/phone_numbers/${t.phone_number_id}/webhooks/${w.id}`, { method: "PATCH", body: JSON.stringify({ whatsapp_webhook: { active: false } }) }).catch(() => {});
  }
  const existing = hooks.find((w) => w.kind === "meta");
  const body = JSON.stringify({ whatsapp_webhook: { kind: "meta", url, secret_key: webhookSecret(), active: true } });
  if (existing) {
    await platform(t, `/whatsapp/phone_numbers/${t.phone_number_id}/webhooks/${existing.id}`, { method: "PATCH", body });
    return { repaired: existing.url !== url || existing.active === false, was_paused: existing.active === false, other_url: existing.url !== url ? existing.url : undefined };
  }
  await platform(t, `/whatsapp/phone_numbers/${t.phone_number_id}/webhooks`, { method: "POST", body });
  return { repaired: true, created: true };
}

/** Últimos envíos de Kapso hacia Bioagente para este número (¿llegan?, ¿fallan?, ¿con qué código?). */
export async function webhookDeliveries(t: Tenant) {
  const r = await platform(t, `/webhook_deliveries?period=7d&limit=50`).catch(() => null);
  if (!r) return null;
  const mine = (r.data ?? []).filter((d: any) => String(d.phone_number_id ?? "") === String(t.phone_number_id));
  const failed = mine.filter((d: any) => d.status === "failed");
  return {
    total: mine.length, failed: failed.length,
    last_at: mine[0]?.created_at ?? null,
    last_status: mine[0] ? `${mine[0].status}${mine[0].response_status ? " (" + mine[0].response_status + ")" : ""}` : null,
    last_failed_code: failed[0]?.response_status ?? null,
  };
}

/** Motivos de pausa de Kapso en palabras sencillas. */
export function explainKapsoPause(reasons: string[]): string {
  const r = reasons.join(" ");
  if (/credit|balance|funds|service_credits_exhausted/i.test(r))
    return "Kapso pausó los mensajes de WhatsApp porque se acabaron los créditos de la cuenta. Agrega créditos en app.kapso.ai → Billing → Add credits (y activa la recarga automática para que no se repita).";
  if (/spending_limit/i.test(r)) return "Kapso pausó las plantillas porque se llegó al tope de gasto del mes. Súbelo o quítalo en app.kapso.ai → Billing → Limits.";
  if (/currency/i.test(r)) return "Kapso pausó los mensajes pagos porque Meta cambió la moneda de la cuenta de WhatsApp. Escríbele al soporte de Kapso.";
  return "Kapso pausó los mensajes pagos de este número (" + r.slice(0, 120) + "). Revisa app.kapso.ai → Billing.";
}

/** ¿Kapso tiene pausados los envíos de la cuenta de WhatsApp de este cliente (sin créditos, tope, etc.)? Lo guarda para el panel. */
export async function checkFunding(t: Tenant): Promise<string | null> {
  if (!isKapso(t) || !t.waba_id) return null;
  const r = await platform(t, `/whatsapp/accounts/${encodeURIComponent(t.waba_id)}/funding`).catch(() => null);
  if (!r?.data) return (db.prepare("SELECT kapso_pause FROM tenants WHERE id = ?").get(t.id) as { kapso_pause: string | null })?.kapso_pause ?? null;
  const pm = r.data.paid_messages ?? {};
  const text = pm.paused ? explainKapsoPause((pm.reasons ?? []).map(String)) : null;
  db.prepare("UPDATE tenants SET kapso_pause = ?, kapso_pause_at = CASE WHEN ? IS NULL THEN NULL ELSE COALESCE(kapso_pause_at, datetime('now')) END WHERE id = ?").run(text, text, t.id);
  return text;
}
export function setKapsoPause(tenantId: string, text: string) {
  db.prepare("UPDATE tenants SET kapso_pause = ?, kapso_pause_at = COALESCE(kapso_pause_at, datetime('now')) WHERE id = ?").run(text, tenantId);
}

/** Diagnóstico completo de un número conectado por Kapso, en palabras sencillas, reparando lo que se pueda. */
export async function diagnoseKapso(t: Tenant) {
  const notes: string[] = [];
  const pause = await checkFunding(t).catch(() => null);
  if (pause) notes.push("⛔ " + pause);
  let hook: Awaited<ReturnType<typeof ensureWebhook>> | null = null;
  try { hook = await ensureWebhook(t); }
  catch (e) { notes.push("❌ No se pudo configurar el reenvío de mensajes en Kapso: " + (e as Error).message.slice(0, 160)); }
  if (hook?.was_paused) notes.push("🔧 Kapso había PAUSADO el reenvío de mensajes a Bioagente (por fallos). Ya se reactivó.");
  else if (hook?.other_url) notes.push(`🔧 Los mensajes se estaban enviando a otra dirección (${hook.other_url}). Ya apuntan a Bioagente.`);
  else if (hook?.created) notes.push("🔧 El número no tenía configurado el reenvío de mensajes a Bioagente. Ya se creó.");
  else if (hook) notes.push("✅ Reenvío de mensajes de Kapso → Bioagente activo (se renovó su clave de firma).");
  const d = await webhookDeliveries(t);
  if (d) {
    if (!d.total) notes.push("⚠️ En los últimos 7 días Kapso no ha intentado enviar ningún mensaje de este número a Bioagente. Si te escriben y no aparece nada, Meta no le está entregando los mensajes a Kapso: revisa el enrutamiento de conversaciones en Meta Business Suite (que la app principal sea Kapso) y que no haya otro proveedor o el agente de IA de Meta conectado al número.");
    else if (d.failed) notes.push(`⚠️ ${d.failed} de ${d.total} envíos recientes de Kapso a Bioagente fallaron${d.last_failed_code ? ` (código ${d.last_failed_code})` : ""}. Último: ${d.last_status}. Si el código es 401 era la clave de firma: ya se renovó.`);
    else notes.push(`✅ Kapso entregó ${d.total} eventos recientes a Bioagente sin errores.`);
  }
  return { notes, deliveries: d };
}

/** ¿Meta le deja a Kapso usar este Phone Number ID? */
async function metaReachable(t: Tenant, pid: string) {
  return fetch(`${KAPSO_BASE()}/meta/whatsapp/v24.0/${encodeURIComponent(pid)}?fields=display_phone_number`,
    { headers: { "X-API-Key": kapsoKey(t), Accept: "application/json" } }).then((x) => x.ok).catch(() => false);
}
const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "");

/**
 * Busca si el cliente ya conectó un número (por si cerró la página antes de volver).
 * Tras una reconexión Kapso puede tener el registro viejo (sin acceso en Meta) y uno nuevo, a veces sin asociar al
 * cliente (cuando el registro terminó en Meta y no volvió). Se revisan todos los del mismo teléfono y se usa el que Meta reconoce.
 */
export async function checkConnection(tenantId: string) {
  const t = tenants.get(tenantId) as KTenant | undefined;
  if (!t) throw new Error("Cliente no encontrado");
  const own: any[] = t.kapso_customer_id
    ? ((await platform(t, `/whatsapp/phone_numbers?customer_id=${encodeURIComponent(t.kapso_customer_id)}&per_page=20`)).data ?? [])
    : [];
  const phones = new Set(own.map((n) => digits(n.display_phone_number)).filter(Boolean));
  let currentPhone = "";
  if (t.phone_number_id) {
    const cur = await platform(t, `/whatsapp/phone_numbers/${encodeURIComponent(t.phone_number_id)}`).catch(() => null);
    currentPhone = digits(cur?.data?.display_phone_number);
    if (currentPhone) phones.add(currentPhone);
  }
  let all: any[] = [];
  if (phones.size) all = ((await platform(t, `/whatsapp/phone_numbers?per_page=100`).catch(() => ({ data: [] }))).data ?? [])
    .filter((n: any) => phones.has(digits(n.display_phone_number)));
  const candidates = [...own, ...all.filter((n) => !own.some((o) => String(o.phone_number_id) === String(n.phone_number_id)))]
    .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
  if (!candidates.length) return null;
  const tried: { id: string; ok: boolean; created_at?: string }[] = [];
  for (const n of candidates) {
    const ok = await metaReachable(t, String(n.phone_number_id));
    tried.push({ id: String(n.phone_number_id), ok, created_at: n.created_at });
    if (ok) return { ...(await linkNumber(t.id, String(n.phone_number_id), true)), records: tried,
      switched_from: t.phone_number_id && t.phone_number_id !== String(n.phone_number_id) ? t.phone_number_id : undefined };
  }
  return { ...(await linkNumber(t.id, String(candidates[0].phone_number_id), true)), records: tried };
}

/**
 * ¿Este número ya conversaba con el negocio antes de `beforeIso`? Se consulta el historial que guarda Kapso
 * (incluye el historial que la app WhatsApp Business comparte al conectarse). null = no se pudo saber.
 */
export async function hadConversationBefore(t: Tenant, waId: string, beforeIso: string): Promise<boolean | null> {
  if (!isKapso(t) || !t.phone_number_id) return null;
  const base = `${KAPSO_BASE()}/meta/whatsapp/v24.0/${t.phone_number_id}`;
  const get = async (path: string) => {
    const r = await fetch(base + path, { headers: { "X-API-Key": kapsoKey(t), Accept: "application/json" } });
    if (!r.ok) throw new KapsoError(r.status, await r.json().catch(() => ({})));
    return r.json() as Promise<any>;
  };
  try {
    const convs = (await get(`/conversations?phone_number=${encodeURIComponent(waId)}&limit=20`)).data ?? [];
    if (convs.some((c: any) => c.created_at && c.created_at < beforeIso)) return true;
    for (const c of convs.slice(0, 3)) {
      const msgs = (await get(`/messages?conversation_id=${encodeURIComponent(c.id)}&until=${encodeURIComponent(beforeIso)}&limit=1`)).data ?? [];
      if (msgs.length) return true;
    }
    return false;
  } catch (e) {
    console.warn(`[${t.id}] no se pudo consultar el historial en Kapso:`, (e as Error).message);
    return null;
  }
}
