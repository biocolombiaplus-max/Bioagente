import { runAgent } from "./agent.js";
import { config } from "./config.js";
import { contacts, messages, tenants, type Contact, type Tenant } from "./db.js";
import { wa } from "./whatsapp.js";

const OPT_OUT = /^\s*(baja|stop|parar|no m[aá]s mensajes|cancelar suscripci[oó]n|unsubscribe)\s*[.!]*\s*$/i;
const OPT_IN = /^\s*(alta|start|suscribir(me)?)\s*[.!]*\s*$/i;

interface Pending {
  tenant: Tenant;
  contact: Contact;
  lastMessageId: string;
  media?: { id: string; mimeType: string };
  timer: NodeJS.Timeout;
}
const pending = new Map<number, Pending>();
const locks = new Map<number, Promise<void>>();

/** Ejecuta en serie por contacto: nunca dos respuestas cruzadas al mismo paciente. */
function serial(contactId: number, fn: () => Promise<void>): Promise<void> {
  const prev = locks.get(contactId) ?? Promise.resolve();
  const next = prev.then(fn, fn).catch((e) => console.error("[agent] error:", e));
  locks.set(contactId, next);
  next.finally(() => locks.get(contactId) === next && locks.delete(contactId));
  return next;
}

/** Convierte un mensaje entrante de WhatsApp en texto para el historial. */
export function describeInbound(m: any): { text: string; media?: { id: string; mimeType: string } } {
  switch (m.type) {
    case "text":
      return { text: m.text?.body ?? "" };
    case "interactive":
      return { text: m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? "(opción)" };
    case "button":
      return { text: m.button?.text ?? "(botón)" };
    case "image":
      return { text: `[Imagen enviada]${m.image?.caption ? " " + m.image.caption : ""}`, media: { id: m.image.id, mimeType: m.image.mime_type } };
    case "document":
      return {
        text: `[Documento enviado: ${m.document?.filename ?? "archivo"}]${m.document?.caption ? " " + m.document.caption : ""}`,
        media: m.document?.mime_type === "application/pdf" ? { id: m.document.id, mimeType: "application/pdf" } : undefined,
      };
    case "audio":
      return { text: "[Nota de voz: no puedes escucharla. Pide amablemente que lo escriba en texto]" };
    case "video":
      return { text: "[Video enviado]" };
    case "location":
      return { text: `[Ubicación compartida: ${m.location?.name ?? ""} ${m.location?.address ?? ""} (${m.location?.latitude}, ${m.location?.longitude})]` };
    case "contacts":
      return { text: "[Contacto compartido]" };
    case "sticker":
      return { text: "[Sticker]" };
    default:
      return { text: `[Mensaje de tipo ${m.type}]` };
  }
}

async function respond(p: Pending): Promise<void> {
  const tenant = tenants.get(p.tenant.id)!;
  const contact = contacts.get(p.contact.id)!;
  if (!tenant.active || contact.bot_paused) return;

  await wa.markReadAndTyping(tenant, p.lastMessageId);

  let image: { data: Buffer; mimeType: string } | undefined;
  if (p.media) {
    try {
      image = await wa.downloadMedia(tenant, p.media.id);
    } catch (e) {
      console.warn(`[${tenant.id}] no se pudo descargar media:`, (e as Error).message);
    }
  }

  const result = await runAgent(tenant, contact, image);
  if (result.reply) {
    const ids = await wa.sendText(tenant, contact.wa_id, result.reply);
    messages.insert({
      tenant_id: tenant.id, contact_id: contact.id, direction: "out", sender: "bot",
      type: "text", body: result.reply, wa_message_id: ids[0] ?? null,
    });
  }
}

async function handleMessage(tenant: Tenant, value: any, m: any): Promise<void> {
  const profileName = value.contacts?.find((c: any) => c.wa_id === m.from)?.profile?.name;
  const contact = contacts.upsert(tenant.id, m.from, profileName);
  if (m.type === "reaction" || m.type === "unsupported") return;

  const { text, media } = describeInbound(m);
  const isNew = messages.insert({
    tenant_id: tenant.id, contact_id: contact.id, direction: "in", sender: "contact",
    type: m.type, body: text, wa_message_id: m.id,
  });
  if (!isNew) return; // Meta reintentó el webhook: ya lo procesamos
  contacts.touchInbound(contact.id);

  // Opt-out / opt-in: obligatorio para no recibir reportes ni bloqueos
  if (m.type === "text" && OPT_OUT.test(text)) {
    contacts.update(contact.id, { opted_out_at: new Date().toISOString() });
    const reply = `Listo, no te enviaremos más mensajes promocionales de ${tenant.name}. Si nos escribes, con gusto te atendemos. Para volver a recibirlos escribe ALTA.`;
    const ids = await wa.sendText(tenant, contact.wa_id, reply);
    messages.insert({ tenant_id: tenant.id, contact_id: contact.id, direction: "out", sender: "system", type: "text", body: reply, wa_message_id: ids[0] ?? null });
    return;
  }
  if (m.type === "text" && OPT_IN.test(text)) {
    contacts.update(contact.id, { opted_out_at: null });
  }

  // Debounce: la gente escribe en varios mensajes seguidos; respondemos una sola vez a todo el bloque
  const prev = pending.get(contact.id);
  if (prev) clearTimeout(prev.timer);
  const entry: Pending = {
    tenant, contact, lastMessageId: m.id,
    media: media ?? prev?.media,
    timer: setTimeout(() => {
      pending.delete(contact.id);
      void serial(contact.id, () => respond(entry));
    }, config.debounceMs),
  };
  pending.set(contact.id, entry);
}

/**
 * Mensaje que el negocio envió desde su app del celular (coexistencia): se guarda en el chat
 * como respuesta humana y se pausa el asistente en esa conversación para no responder encima.
 */
function handleEcho(tenant: Tenant, m: any): void {
  const to = String(m.to ?? m.recipient_id ?? "");
  if (!to) return;
  const contact = contacts.upsert(tenant.id, to);
  const { text } = describeInbound(m);
  const isNew = messages.insert({
    tenant_id: tenant.id, contact_id: contact.id, direction: "out", sender: "human",
    type: m.type ?? "text", body: text, wa_message_id: m.id ?? null, status: "app", // enviado desde la app del celular: Meta no lo cobra
  });
  if (isNew && !contact.bot_paused) {
    contacts.update(contact.id, { bot_paused: 1 });
    console.log(`[${tenant.id}] el equipo respondió desde el celular a ${to}: asistente en pausa para ese chat`);
  }
}

/** Procesa el cuerpo completo de un webhook de Meta (puede traer varios números/clientes). */
export async function processWebhook(body: any): Promise<void> {
  if (body?.object !== "whatsapp_business_account") return;
  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      // Coexistencia: el dueño respondió desde la app WhatsApp Business de su celular
      if (change.field === "smb_message_echoes") {
        const tenant = tenants.byPhoneNumberId(value?.metadata?.phone_number_id);
        if (tenant) for (const m of value.message_echoes ?? value.messages ?? []) {
          try { handleEcho(tenant, m); } catch (e) { console.error(`[${tenant.id}] error con eco:`, e); }
        }
        continue;
      }
      if (change.field !== "messages") continue;
      const tenant = tenants.byPhoneNumberId(value?.metadata?.phone_number_id);
      if (!tenant) {
        console.warn("[webhook] número sin cliente configurado:", value?.metadata?.phone_number_id);
        continue;
      }
      for (const st of value.statuses ?? []) {
        messages.updateStatus(st.id, st.status);
        if (st.status === "failed") console.warn(`[${tenant.id}] envío fallido a ${st.recipient_id}:`, JSON.stringify(st.errors));
      }
      for (const m of value.messages ?? []) {
        try {
          await handleMessage(tenant, value, m);
        } catch (e) {
          console.error(`[${tenant.id}] error manejando mensaje:`, e);
        }
      }
    }
  }
}
