/**
 * Registro integrado de Meta (Embedded Signup) — para Proveedores de tecnología.
 *
 * Flujo:
 * 1. La agencia genera un enlace de invitación para un cliente (`/conectar?i=...`).
 * 2. El cliente abre el enlace, toca "Conectar WhatsApp" e inicia sesión con Facebook (ventana oficial de Meta).
 *    Puede elegir un número nuevo o, con coexistencia, su número de la app WhatsApp Business del celular.
 * 3. Meta devuelve un código + los IDs (waba_id, phone_number_id). El servidor cambia el código por un token,
 *    suscribe la app a la WABA y registra el número (si no es coexistencia). Queda conectado a BioAgente.
 *
 * Variables: META_APP_ID, META_APP_SECRET, META_ES_CONFIG_ID (configuración de "Facebook Login for Business").
 */
import crypto from "node:crypto";
import { config } from "./config.js";
import { encrypt } from "./crypto.js";
import { db, tenants } from "./db.js";

db.exec(`
CREATE TABLE IF NOT EXISTS signup_invites (
  token_hash TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  used_at    TEXT
);
`);

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const GRAPH = () => `${process.env.GRAPH_API_BASE ?? "https://graph.facebook.com"}/${config.graphApiVersion}`;

export function signupEnabled(): boolean {
  return !!(config.metaAppId && config.metaEsConfigId && config.metaAppSecret);
}

export const invites = {
  create(tenantId: string, days = 7): string {
    const token = crypto.randomBytes(18).toString("base64url");
    db.prepare("INSERT INTO signup_invites (token_hash, tenant_id, expires_at) VALUES (?, ?, datetime('now', ?))").run(
      sha(token), tenantId, `+${days} days`,
    );
    return token;
  },
  /** Devuelve el cliente si la invitación es válida (no usada ni vencida). */
  check(token: string) {
    const row = db
      .prepare("SELECT tenant_id FROM signup_invites WHERE token_hash = ? AND used_at IS NULL AND expires_at > datetime('now')")
      .get(sha(token)) as { tenant_id: string } | undefined;
    return row ? tenants.get(row.tenant_id) : undefined;
  },
  use(token: string): void {
    db.prepare("UPDATE signup_invites SET used_at = datetime('now') WHERE token_hash = ?").run(sha(token));
  },
};

async function graph(path: string, token: string, init: RequestInit = {}) {
  const res = await fetch(`${GRAPH()}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(20_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body?.error?.message ?? `Meta respondió ${res.status}`), { status: res.status, body });
  return body;
}

export interface SignupResult {
  tenant_id: string;
  phone_number_id: string;
  waba_id: string;
  coexistence: boolean;
  display_phone_number?: string;
  verified_name?: string;
}

/**
 * Completa la conexión: cambia el código por un token de integración del negocio,
 * suscribe la app a la WABA y registra el número (salvo coexistencia).
 */
export async function completeSignup(input: {
  invite: string;
  code: string;
  phone_number_id: string;
  waba_id: string;
  coexistence: boolean;
}): Promise<SignupResult> {
  if (!signupEnabled()) throw Object.assign(new Error("El registro integrado no está configurado en el servidor"), { status: 503 });
  const tenant = invites.check(input.invite);
  if (!tenant) throw Object.assign(new Error("El enlace de conexión no es válido o ya venció"), { status: 410 });
  if (!/^\d{5,25}$/.test(input.phone_number_id) || !/^\d{5,25}$/.test(input.waba_id) || !input.code) {
    throw Object.assign(new Error("Datos de conexión incompletos"), { status: 400 });
  }

  // 1) Código → token de integración del negocio (no vence mientras el cliente no lo revoque)
  const tokenRes = await fetch(
    `${GRAPH()}/oauth/access_token?client_id=${encodeURIComponent(config.metaAppId)}&client_secret=${encodeURIComponent(config.metaAppSecret)}&code=${encodeURIComponent(input.code)}`,
    { signal: AbortSignal.timeout(20_000) },
  );
  const tokenBody = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenBody.access_token) {
    throw Object.assign(new Error(tokenBody?.error?.message ?? "No se pudo obtener el token de Meta"), { status: 502 });
  }
  const token = String(tokenBody.access_token);

  // 2) Suscribir nuestra app a la WABA del cliente (para recibir sus mensajes en el webhook)
  await graph(`/${input.waba_id}/subscribed_apps`, token, { method: "POST" });

  // 3) Registrar el número en la Cloud API (en coexistencia el número ya está activo en la app: no se registra)
  let pin: string | null = null;
  if (!input.coexistence) {
    pin = String(crypto.randomInt(100000, 999999));
    await graph(`/${input.phone_number_id}/register`, token, {
      method: "POST",
      body: JSON.stringify({ messaging_product: "whatsapp", pin }),
    });
  }

  // 4) Guardar en el cliente
  tenants.upsert({
    id: tenant.id,
    phone_number_id: input.phone_number_id,
    waba_id: input.waba_id,
    access_token: token,
    coexistence: input.coexistence ? 1 : 0,
    connected_via: "embedded_signup",
    ...(pin ? { wa_pin_enc: encrypt(pin) } : {}),
  } as any);
  invites.use(input.invite);

  let info: { display_phone_number?: string; verified_name?: string } = {};
  try {
    info = await graph(`/${input.phone_number_id}?fields=display_phone_number,verified_name`, token);
  } catch {}
  return {
    tenant_id: tenant.id,
    phone_number_id: input.phone_number_id,
    waba_id: input.waba_id,
    coexistence: input.coexistence,
    ...info,
  };
}
