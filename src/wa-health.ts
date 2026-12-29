/**
 * Vigilancia de la conexión de WhatsApp de cada negocio.
 *
 * Si un número que recibía mensajes todos los días deja de recibirlos (los mensajes llegan al celular pero Meta ya no
 * los manda a Bioagente), casi siempre es porque se perdió la suscripción de la app a la cuenta de WhatsApp, el token
 * venció o la coexistencia con la app WhatsApp Business se desconectó. Aquí:
 *  - se detecta ("sin mensajes desde…") para avisarlo en el panel y en la app;
 *  - se intenta reparar solo (volver a suscribir la app, cada 6 horas como máximo);
 *  - y un diagnóstico explica, en palabras sencillas, qué falló y qué hacer.
 */
import { db, tenants, type Tenant } from "./db.js";
import { checkFunding, diagnoseKapso, ensureWebhook, isKapso } from "./kapso.js";
import { wa } from "./whatsapp.js";

const parseDb = (v: string) => Date.parse(v.includes("T") ? v : v.replace(" ", "T") + "Z");

/** ¿Dejaron de llegar mensajes a un número que antes los recibía con frecuencia? */
export function inboundStatus(tenantId: string) {
  const r = db.prepare(`SELECT MAX(created_at) last FROM messages WHERE tenant_id = ? AND direction = 'in'`).get(tenantId) as { last: string | null };
  if (!r?.last) return { last_inbound_at: null, stalled: false, hours: null };
  const hours = (Date.now() - parseDb(r.last)) / 3_600_000;
  // Actividad en los 30 días anteriores al último mensaje: si recibía mensajes seguido, 2 días en silencio no es normal
  const before = (db.prepare(`SELECT COUNT(*) n FROM messages WHERE tenant_id = ? AND direction = 'in' AND created_at >= datetime(?, '-30 days')`)
    .get(tenantId, r.last) as { n: number }).n;
  const stalled = hours >= 48 && before >= 15;
  return { last_inbound_at: r.last, stalled, hours: Math.round(hours) };
}

/** Diagnóstico de la conexión con Meta, en palabras sencillas, e intento de reparación (volver a suscribir la app). */
export async function checkWhatsApp(t: Tenant): Promise<{ ok: boolean; status: string; fixed: boolean; steps: string[]; info?: unknown }> {
  if (!t.phone_number_id) return { ok: false, status: "Este negocio aún no tiene un número de WhatsApp conectado.", fixed: false, steps: ["Conecta el número desde la pestaña WhatsApp del cliente (registro con un botón)."] };
  let info: any;
  try {
    info = await wa.phoneInfo(t);
  } catch (e) {
    const err = e as { status?: number; body?: any; message?: string };
    const code = err?.body?.error?.code;
    if (code === 190 || err?.status === 401 || /access token|OAuthException|session has been invalidated/i.test(String(err?.message)))
      return { ok: false, status: "🔑 La conexión con Meta venció o fue revocada (token inválido). Por eso Meta dejó de enviar los mensajes a Bioagente.", fixed: false,
        steps: ["En el panel de la agencia: Clientes → este cliente → WhatsApp → «Enviar enlace nuevo (reconectar)».", "El negocio abre el enlace, entra con su Facebook y elige el mismo número (con la opción de seguir usando la app WhatsApp Business)."] };
    if (code === 100 || err?.status === 404)
      return { ok: false, status: "📵 Meta ya no reconoce este número en la cuenta conectada (se desconectó, se eliminó o se registró de nuevo en otro lado).", fixed: false,
        steps: ["Reconecta el número con «Enviar enlace nuevo (reconectar)».", "Si usas coexistencia, en el celular revisa WhatsApp Business → Ajustes → Herramientas para la empresa → que siga vinculado a la plataforma."] };
    return { ok: false, status: "No se pudo consultar el número en Meta: " + String(err?.message ?? e).slice(0, 200), fixed: false, steps: ["Intenta de nuevo en unos minutos."] };
  }
  const steps: string[] = [];
  let fixed = false;
  if (isKapso(t)) {
    const d = await diagnoseKapso(t).catch(() => null);
    if (d) { steps.push(...d.notes); fixed = d.notes.some((n) => n.startsWith("🔧")); }
  } else if (t.waba_id) {
    try { await wa.subscribeApp(t); fixed = true; }
    catch (e) { steps.push("No se pudo volver a suscribir la app a la cuenta de WhatsApp: " + String((e as Error).message).slice(0, 160)); }
  } else steps.push("Falta el ID de la cuenta de WhatsApp (WABA) del cliente: sin él no se puede suscribir la app para recibir mensajes.");
  const quality = info?.quality_rating ? ` · calidad ${info.quality_rating}` : "";
  const status = `✅ Meta reconoce el número ${info?.display_phone_number ?? ""} (${info?.verified_name ?? ""}${quality}).${fixed ? " Se volvió a suscribir la app para recibir los mensajes." : ""}`;
  if (t.coexistence) steps.push("Coexistencia: abre la app WhatsApp Business en el celular del negocio al menos una vez cada 14 días; si no, Meta desconecta la API. En Ajustes → Herramientas para la empresa debe seguir apareciendo la conexión.");
  steps.push("Envía un «hola» al número desde otro celular y revisa que aparezca en la app de Bioagente en menos de un minuto.");
  return { ok: true, status, fixed, steps, info };
}

/** Cada hora: a los números que dejaron de recibir mensajes se les vuelve a suscribir la app (máx. cada 6 h por negocio). */
const lastFix = new Map<string, number>();
export async function watchConnections() {
  // Créditos de Kapso: una consulta por cuenta de WhatsApp (varias marcas pueden compartirla)
  const seen = new Set<string>();
  for (const t of tenants.list()) {
    if (!t.active || !isKapso(t) || !t.waba_id || seen.has(t.waba_id)) continue;
    seen.add(t.waba_id);
    const p = await checkFunding(t).catch(() => null);
    if (p) console.warn(`[${t.id}] Kapso tiene pausados los envíos: ${p}`);
  }
  for (const t of tenants.list()) {
    if (!t.active || !t.phone_number_id || (!t.waba_id && !isKapso(t))) continue;
    if (!inboundStatus(t.id).stalled) continue;
    if ((lastFix.get(t.id) ?? 0) > Date.now() - 6 * 3_600_000) continue;
    lastFix.set(t.id, Date.now());
    try { if (isKapso(t)) await ensureWebhook(t); else await wa.subscribeApp(t); console.log(`[${t.id}] sin mensajes entrantes hace días: se volvió a suscribir la app a su WhatsApp`); }
    catch (e) { console.warn(`[${t.id}] sin mensajes entrantes y no se pudo volver a suscribir:`, (e as Error).message); }
  }
}
export function startConnectionWatch() {
  setInterval(() => void watchConnections().catch((e) => console.warn("[conexión] error:", (e as Error).message)), 60 * 60_000).unref();
  setTimeout(() => void watchConnections().catch(() => {}), 3 * 60_000).unref();
}

/** Clientes con los envíos pausados por Kapso (para el aviso del panel de agencia). */
export function kapsoPaused() {
  return (db.prepare("SELECT id, name, kapso_pause, kapso_pause_at FROM tenants WHERE kapso_pause IS NOT NULL AND archived_at IS NULL").all() as
    { id: string; name: string; kapso_pause: string; kapso_pause_at: string }[]);
}
