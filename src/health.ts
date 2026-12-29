/**
 * Salud del asistente por cliente: guarda el último error de IA / WhatsApp y la última respuesta correcta,
 * y lo traduce a un mensaje claro para el panel (antes los errores solo quedaban en los registros del servidor).
 */
import { db } from "./db.js";

const cols = (db.prepare("PRAGMA table_info(tenants)").all() as { name: string }[]).map((c) => c.name);
for (const [c, def] of [["ai_error", "TEXT"], ["ai_error_at", "TEXT"], ["ai_ok_at", "TEXT"]] as const) {
  if (!cols.includes(c)) db.exec(`ALTER TABLE tenants ADD COLUMN ${c} ${def}`);
}

/** Convierte un error técnico en una explicación con la solución. */
export function explainError(e: unknown): string {
  const err = e as { status?: number; body?: any; message?: string };
  const msg = String(err?.message ?? e);
  const metaCode = err?.body?.error?.code;
  if (/GEMINI_API_KEY/.test(msg)) return "Falta la clave de Gemini (GEMINI_API_KEY) en las variables del servidor.";
  if (err?.status === 429 || /429|RESOURCE_EXHAUSTED|quota|rate limit/i.test(msg))
    return "Gemini se quedó sin cupo (límite del plan gratis). Activa la facturación en Google AI Studio (aistudio.google.com → Billing) para que el asistente responda sin límites.";
  if (/API key not valid|API_KEY_INVALID|PERMISSION_DENIED/i.test(msg) || (err?.status === 403 && /generativelanguage|gemini/i.test(msg)))
    return "La clave de Gemini no es válida o no tiene permiso. Revisa GEMINI_API_KEY en Railway.";
  if (/Kapso rechazó la clave/.test(msg)) return msg;
  if (err?.status === 402 || /service_credits_exhausted|insufficient_credits|spending_limit_reached|402/.test(msg + JSON.stringify(err?.body ?? "")))
    return /spending_limit/.test(msg + JSON.stringify(err?.body ?? ""))
      ? "Kapso frenó el envío porque se llegó al tope de gasto del mes. Súbelo en app.kapso.ai → Billing → Limits."
      : "Kapso pausó los mensajes de WhatsApp porque se acabaron los créditos. Agrega créditos en app.kapso.ai → Billing → Add credits y activa la recarga automática.";
  if (metaCode === 131047 || /131047|re-engagement/i.test(msg)) return "WhatsApp no deja escribir libremente: pasaron más de 24 horas desde el último mensaje del cliente.";
  if (metaCode === 131056 || /131056/.test(msg)) return "WhatsApp frenó los envíos a este cliente por enviar muchos mensajes seguidos. Se normaliza en unos minutos.";
  if (metaCode === 131042 || /131042|payment/i.test(msg)) return "WhatsApp rechazó el envío por un problema de pago de la cuenta de Meta. Agrega un método de pago en el Administrador de WhatsApp.";
  if (/WhatsApp API (401|190)|access token|OAuthException/i.test(msg)) return "La conexión con WhatsApp venció o no es válida. Reconecta el número desde la pestaña WhatsApp del cliente.";
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|network/i.test(msg)) return "No hubo conexión con el servicio de IA o de WhatsApp. Suele ser temporal; si continúa, revisa que el servidor esté activo en Railway.";
  if (/timed? ?out|ETIMEDOUT|503|504|UNAVAILABLE|overloaded/i.test(msg)) return "Gemini está saturado o tardó demasiado. Suele normalizarse solo en unos minutos.";
  return "Error del asistente: " + msg.slice(0, 220);
}

export function recordAiError(tenantId: string, e: unknown): string {
  const text = explainError(e);
  if (/^Kapso (pausó|frenó)/.test(text)) db.prepare("UPDATE tenants SET kapso_pause = ?, kapso_pause_at = COALESCE(kapso_pause_at, datetime('now')) WHERE id = ?").run(text, tenantId);
  db.prepare("UPDATE tenants SET ai_error = ?, ai_error_at = datetime('now') WHERE id = ?").run(text, tenantId);
  return text;
}

export function recordAiOk(tenantId: string): void {
  db.prepare("UPDATE tenants SET ai_ok_at = datetime('now') WHERE id = ?").run(tenantId);
}

/** Estado para el panel: hay problema si el último error es más reciente que la última respuesta correcta. */
export function aiStatus(tenantId: string) {
  const r = db.prepare("SELECT active, ai_error, ai_error_at, ai_ok_at FROM tenants WHERE id = ?").get(tenantId) as
    { active: number; ai_error: string | null; ai_error_at: string | null; ai_ok_at: string | null } | undefined;
  if (!r) return null;
  const failing = !!r.ai_error_at && (!r.ai_ok_at || r.ai_error_at > r.ai_ok_at);
  return { active: !!r.active, failing, error: failing ? r.ai_error : null, error_at: r.ai_error_at, ok_at: r.ai_ok_at };
}
