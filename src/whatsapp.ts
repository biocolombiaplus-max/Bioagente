/**
 * Cliente de la API OFICIAL de WhatsApp (Meta Cloud API / Graph API).
 * Nada de librerías no oficiales (Baileys, whatsapp-web.js...) que son las que provocan bloqueos.
 */
import { config } from "./config.js";
import { db, tenants, type Tenant } from "./db.js";
import { isKapso, KAPSO_BASE, kapsoKey } from "./kapso.js";

const GRAPH = () => `${process.env.GRAPH_API_BASE ?? "https://graph.facebook.com"}/${config.graphApiVersion}`;
const MAX_TEXT = 4000; // WhatsApp admite 4096; dejamos margen

export class WhatsAppError extends Error {
  constructor(public status: number, public body: unknown) {
    super(`WhatsApp API ${status}: ${JSON.stringify(body)}`);
  }
}

// ---- Limitador de velocidad por número (evita picos que Meta penaliza) ----
const buckets = new Map<string, { tokens: number; last: number }>();
async function throttle(phoneNumberId: string): Promise<void> {
  const rate = config.maxMessagesPerSecondPerNumber;
  for (;;) {
    const now = Date.now();
    const b = buckets.get(phoneNumberId) ?? { tokens: rate, last: now };
    b.tokens = Math.min(rate, b.tokens + ((now - b.last) / 1000) * rate);
    b.last = now;
    buckets.set(phoneNumberId, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return;
    }
    await new Promise((r) => setTimeout(r, Math.ceil((1 - b.tokens) * (1000 / rate))));
  }
}

async function graphFetch(tenant: Tenant, path: string, init: RequestInit = {}, attempt = 0): Promise<any> {
  await throttle(tenant.phone_number_id ?? tenant.id);
  // Números conectados por Kapso: misma API de Meta a través de su proxy, con la clave de Kapso
  const viaKapso = isKapso(tenant);
  const base = viaKapso ? `${KAPSO_BASE()}/meta/whatsapp/v24.0` : GRAPH();
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...(viaKapso ? { "X-API-Key": kapsoKey(tenant) } : { Authorization: `Bearer ${tenants.accessToken(tenant)}` }),
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if (res.ok) {
    // Si Kapso vuelve a dejar enviar (se recargaron créditos), se quita el aviso de pausa
    if (viaKapso && path.endsWith("/messages") && init.method === "POST") db.prepare("UPDATE tenants SET kapso_pause = NULL, kapso_pause_at = NULL WHERE id = ? AND kapso_pause IS NOT NULL").run(tenant.id);
    return res.json();
  }
  const body = await res.json().catch(() => ({}));
  // Reintenta solo errores transitorios (429 / 5xx) con backoff exponencial
  if ((res.status === 429 || res.status >= 500) && attempt < 4) {
    await new Promise((r) => setTimeout(r, 500 * 2 ** attempt + Math.random() * 250));
    return graphFetch(tenant, path, init, attempt + 1);
  }
  throw new WhatsAppError(res.status, body);
}

/** ¿Es un ID de usuario de WhatsApp (BSUID, p. ej. "CO.1349…") en lugar de un número de teléfono? */
export const isBsuid = (id: string) => /^[A-Z]{2}\.[\w.]+$/.test(String(id ?? ""));

function post(tenant: Tenant, payload: Record<string, unknown>) {
  // Clientes con nombre de usuario (@…): Meta no comparte su número; se les escribe con "recipient" (su BSUID)
  if (typeof payload.to === "string" && isBsuid(payload.to)) { payload = { ...payload, recipient: payload.to }; delete payload.to; }
  return graphFetch(tenant, `/${tenant.phone_number_id}/messages`, {
    method: "POST",
    body: JSON.stringify({ messaging_product: "whatsapp", ...payload }),
  });
}

/** Divide textos largos en párrafos para no superar el límite de WhatsApp. */
export function splitText(text: string): string[] {
  if (text.length <= MAX_TEXT) return [text];
  const parts: string[] = [];
  let current = "";
  for (const para of text.split(/\n\n/)) {
    if ((current + "\n\n" + para).length > MAX_TEXT && current) {
      parts.push(current);
      current = para;
    } else {
      current = current ? current + "\n\n" + para : para;
    }
    while (current.length > MAX_TEXT) {
      parts.push(current.slice(0, MAX_TEXT));
      current = current.slice(MAX_TEXT);
    }
  }
  if (current) parts.push(current);
  return parts;
}

export const wa = {
  /** Marca como leído y muestra "escribiendo..." (se ve humano y profesional). */
  /** Solo marca como leído (sin "escribiendo…"): para dejar leído un chat después de responderlo. */
  async markRead(tenant: Tenant, messageId: string) {
    try {
      await post(tenant, { status: "read", message_id: messageId });
    } catch (e) {
      console.warn("[wa] no se pudo marcar como leído:", (e as Error).message);
    }
  },

  async markReadAndTyping(tenant: Tenant, messageId: string) {
    try {
      await post(tenant, { status: "read", message_id: messageId, typing_indicator: { type: "text" } });
    } catch (e) {
      console.warn("[wa] no se pudo marcar como leído:", (e as Error).message);
    }
  },

  /** Devuelve los IDs de mensaje de WhatsApp enviados. */
  async sendText(tenant: Tenant, to: string, text: string): Promise<string[]> {
    const ids: string[] = [];
    for (const chunk of splitText(text)) {
      const r = await post(tenant, { to, type: "text", text: { body: chunk, preview_url: true } });
      ids.push(r.messages?.[0]?.id);
    }
    return ids;
  },

  /** Foto por enlace público (por ejemplo, la imagen de un producto del catálogo) con un texto debajo. */
  async sendImage(tenant: Tenant, to: string, link: string, caption = ""): Promise<string> {
    const r = await post(tenant, { to, type: "image", image: { link, ...(caption ? { caption: caption.slice(0, 1024) } : {}) } });
    return r.messages?.[0]?.id;
  },

  /** Lectura genérica de la Graph API con el token del negocio (catálogo de productos, etc.). */
  graph(tenant: Tenant, path: string): Promise<any> {
    return graphFetch(tenant, path);
  },

  /** Botones de respuesta rápida (máx. 3, títulos de máx. 20 caracteres). */
  async sendButtons(tenant: Tenant, to: string, body: string, buttons: string[]): Promise<string> {
    const r = await post(tenant, {
      to,
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: body.slice(0, 1024) },
        action: {
          buttons: buttons.slice(0, 3).map((title, i) => ({
            type: "reply",
            reply: { id: `btn_${i}`, title: title.slice(0, 20) },
          })),
        },
      },
    });
    return r.messages?.[0]?.id;
  },

  /**
   * Plantilla aprobada por Meta. Es la ÚNICA forma permitida de escribir a alguien
   * fuera de la ventana de 24 horas (recordatorios de cita, resultados listos, etc.).
   */
  async sendTemplate(
    tenant: Tenant,
    to: string,
    name: string,
    language = "es",
    bodyParams: string[] = [],
  ): Promise<string> {
    const r = await post(tenant, {
      to,
      type: "template",
      template: {
        name,
        language: { code: language },
        components: bodyParams.length
          ? [{ type: "body", parameters: bodyParams.map((text) => ({ type: "text", text })) }]
          : [],
      },
    });
    return r.messages?.[0]?.id;
  },

  /** Verifica la conexión y trae los datos del número (nombre verificado, calidad, límite de mensajes). */
  async phoneInfo(tenant: Tenant) {
    if (!tenant.phone_number_id) throw new Error("Falta el Phone Number ID");
    return graphFetch(
      tenant,
      `/${tenant.phone_number_id}?fields=display_phone_number,verified_name,quality_rating,messaging_limit_tier,code_verification_status,name_status`,
    );
  },

  /**
   * Registra el número en la Cloud API con un PIN de 6 dígitos (verificación en dos pasos).
   * Es obligatorio una vez por número antes de poder enviar mensajes.
   */
  async register(tenant: Tenant, pin: string) {
    if (!/^\d{6}$/.test(pin)) throw new Error("El PIN debe tener 6 dígitos");
    return graphFetch(tenant, `/${tenant.phone_number_id}/register`, {
      method: "POST",
      body: JSON.stringify({ messaging_product: "whatsapp", pin }),
    });
  },

  /** Suscribe nuestra app a la WABA del cliente para que Meta nos envíe sus mensajes al webhook. */
  async subscribeApp(tenant: Tenant) {
    if (isKapso(tenant)) return { kapso: true }; // Kapso ya recibe los eventos de ese número
    if (!tenant.waba_id) throw new Error("Falta el WhatsApp Business Account ID");
    return graphFetch(tenant, `/${tenant.waba_id}/subscribed_apps`, { method: "POST" });
  },

  /** Plantillas de mensaje de la cuenta (WABA) del cliente. */
  async listTemplates(tenant: Tenant) {
    if (!tenant.waba_id) throw new Error("Falta el WhatsApp Business Account ID del cliente");
    const r = await graphFetch(tenant, `/${tenant.waba_id}/message_templates?fields=name,status,category,language,components,rejected_reason&limit=200`);
    return r.data ?? [];
  },

  /**
   * Crea una plantilla y la envía a aprobación de Meta.
   * body admite variables {{1}}, {{2}}... con sus ejemplos (obligatorios para la aprobación).
   */
  async createTemplate(
    tenant: Tenant,
    t: { name: string; category: "UTILITY" | "MARKETING" | "AUTHENTICATION"; language: string; header?: string; body: string; footer?: string; examples?: string[]; buttons?: string[] },
  ) {
    if (!tenant.waba_id) throw new Error("Falta el WhatsApp Business Account ID del cliente");
    const vars = (t.body.match(/\{\{\d+\}\}/g) ?? []).length;
    const components: Record<string, unknown>[] = [];
    if (t.header) components.push({ type: "HEADER", format: "TEXT", text: t.header });
    components.push({
      type: "BODY",
      text: t.body,
      ...(vars ? { example: { body_text: [Array.from({ length: vars }, (_, i) => t.examples?.[i] || `ejemplo ${i + 1}`)] } } : {}),
    });
    if (t.footer) components.push({ type: "FOOTER", text: t.footer });
    if (t.buttons?.length) components.push({ type: "BUTTONS", buttons: t.buttons.slice(0, 3).map((text) => ({ type: "QUICK_REPLY", text: text.slice(0, 25) })) });
    return graphFetch(tenant, `/${tenant.waba_id}/message_templates`, {
      method: "POST",
      body: JSON.stringify({ name: t.name, category: t.category, language: t.language, components }),
    });
  },

  async deleteTemplate(tenant: Tenant, name: string) {
    if (!tenant.waba_id) throw new Error("Falta el WhatsApp Business Account ID del cliente");
    return graphFetch(tenant, `/${tenant.waba_id}/message_templates?name=${encodeURIComponent(name)}`, { method: "DELETE" });
  },

  /** Descarga un archivo multimedia (imagen, documento) recibido del usuario. */
  async downloadMedia(tenant: Tenant, mediaId: string): Promise<{ data: Buffer; mimeType: string }> {
    const meta = await graphFetch(tenant, `/${mediaId}`);
    const res = isKapso(tenant)
      ? await fetch(meta.download_url ?? meta.url, meta.download_url ? {} : { headers: { "X-API-Key": kapsoKey(tenant) } })
      : await fetch(meta.url, { headers: { Authorization: `Bearer ${tenants.accessToken(tenant)}` } });
    if (!res.ok) throw new WhatsAppError(res.status, await res.text());
    return { data: Buffer.from(await res.arrayBuffer()), mimeType: meta.mime_type };
  },
};
