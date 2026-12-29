import { markAdContact, recordPricing } from "./usage.js";
import { runAgent } from "./agent.js";
import { config } from "./config.js";
import { contacts, db, handoffs, messages, tenants, type Contact, type Tenant } from "./db.js";
import { recordAiError, recordAiOk } from "./health.js";
import { wa } from "./whatsapp.js";
import { saveUnderstanding, understandMedia } from "./media-ai.js";
import { hadConversationBefore } from "./kapso.js";
import { activeLabels, addLabel, alertFailed, humanReplied, labelsFromReply, parsePhones, teamInbound } from "./labels.js";

const OPT_OUT = /^\s*(baja|stop|parar|no m[aá]s mensajes|cancelar suscripci[oó]n|unsubscribe)\s*[.!]*\s*$/i;
const OPT_IN = /^\s*(alta|start|suscribir(me)?)\s*[.!]*\s*$/i;

interface Pending {
  tenant: Tenant;
  contact: Contact;
  lastMessageId: string;
  media: { id: string; mimeType: string; waId?: string }[]; // fotos / audios / PDF del bloque de mensajes (máx. 4)
  timer: NodeJS.Timeout;
}
const pending = new Map<number, Pending>();
const locks = new Map<number, Promise<void>>();

/** Ejecuta en serie por contacto: nunca dos respuestas cruzadas al mismo paciente. */
export function serial(contactId: number, fn: () => Promise<void>): Promise<void> {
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
      return { text: `[Imagen enviada]${m.image?.caption ? " " + m.image.caption : ""}`, media: { id: m.image.id, mimeType: m.image.mime_type ?? "image/jpeg" } };
    case "document":
      return {
        text: `[Documento enviado: ${m.document?.filename ?? "archivo"}]${m.document?.caption ? " " + m.document.caption : ""}`,
        media: m.document?.id ? { id: m.document.id, mimeType: m.document.mime_type ?? "application/octet-stream" } : undefined,
      };
    case "audio":
      return { text: "[Nota de voz]", media: m.audio?.id ? { id: m.audio.id, mimeType: m.audio.mime_type ?? "audio/ogg" } : undefined };
    case "video":
      return { text: `[Video enviado]${m.video?.caption ? " " + m.video.caption : ""}`, media: m.video?.id ? { id: m.video.id, mimeType: m.video.mime_type ?? "video/mp4" } : undefined };
    case "sticker":
      return { text: "[Sticker]", media: m.sticker?.id ? { id: m.sticker.id, mimeType: m.sticker.mime_type ?? "image/webp" } : undefined };
    case "location":
      return { text: `[Ubicación compartida: ${m.location?.name ?? ""} ${m.location?.address ?? ""} (${m.location?.latitude}, ${m.location?.longitude})]` };
    case "contacts":
      return { text: "[Contacto compartido]" };
    default:
      return { text: `[Mensaje de tipo ${m.type}]` };
  }
}

async function respond(p: Pending): Promise<void> {
  const tenant = tenants.get(p.tenant.id)!;
  let contact = contacts.get(p.contact.id)!;
  if (!tenant.active) return;
  if (contact.bot_paused && shouldAutoResume(contact.id)) {
    contacts.update(contact.id, { bot_paused: 0 });
    contact = contacts.get(contact.id)!;
    console.log(`[${tenant.id}] el equipo no respondió a ${contact.wa_id} en ${AUTO_RESUME_MINUTES} min: el asistente retoma el chat`);
  }
  const skipOld = await skipByScope(tenant, contact);
  if (skipOld) console.log(`[${tenant.id}] ${contact.wa_id} es una conversación antigua: la atiende el equipo (opción "solo nuevas")`);
  const willReply = !contact.bot_paused && !skipOld;
  // "escribiendo…" mientras procesa, solo si el negocio eligió marcar como leído (si no, el chat queda como no leído)
  // Modo 1: leído + "escribiendo…". Modo 2 (inteligente): se marca leído DESPUÉS de responder, y solo si el chat
  // no quedó con una etiqueta de atención: así en el celular quedan sin leer (punto verde) los que necesitan al equipo.
  // Si llegan fotos, se espera a ver si son de una compra (modelos elegidos o comprobante) antes de marcar leído.
  const hasPhoto = p.media.some((x) => /^image\/(?!webp)/.test(x.mimeType));
  if (willReply && markRead(tenant) && !hasPhoto) await wa.markReadAndTyping(tenant, p.lastMessageId);

  // Fotos, PDF y notas de voz del bloque: se descargan, se transcriben / describen y se guardan en el chat
  // (también si atiende una persona, para que lea la transcripción). Video y stickers no se envían a la IA.
  const items = p.media.filter((x) => /^(image\/(?!webp)|application\/pdf|audio\/)/.test(x.mimeType)).slice(-4);
  const files: ({ data: Buffer; mimeType: string } | null)[] = items.map(() => null);
  const seen: string[] = []; // lo que la IA vio en las fotos / documentos
  await Promise.all(items.map(async (md, i) => {
    try {
      const f = await wa.downloadMedia(tenant, md.id);
      if (f.data.length > 15 * 1024 * 1024) return;
      const file = { data: f.data, mimeType: f.mimeType || md.mimeType };
      files[i] = file;
      const text = await Promise.race([understandMedia(tenant, file), new Promise<null>((r) => setTimeout(() => r(null), 12_000))]);
      if (text && md.waId) saveUnderstanding(md.waId, file.mimeType, text);
      if (text) seen.push(text);
    } catch (e) {
      console.warn(`[${tenant.id}] no se pudo descargar media:`, (e as Error).message);
    }
  }));
  const attachments = files.filter((f): f is { data: Buffer; mimeType: string } => !!f); // en el orden en que llegaron
  if (!willReply) return;

  // Cliente nuevo que llega de redes o anuncios y aún no ha recibido respuesta: bienvenida especial
  const lead = contacts.get(contact.id) as ScopeContact;
  const firstTouch = lead?.lead_source && !db.prepare("SELECT 1 FROM messages WHERE contact_id = ? AND direction = 'out' AND sender IN ('bot','human') LIMIT 1").get(contact.id);
  await replyWithAgent(tenant, contact, attachments, firstTouch ? { newLead: lead.lead_source! } : {});
  if (hasPhoto) { try { photoPurchaseLabel(tenant, contact, seen); } catch (e) { console.warn(`[${tenant.id}] etiqueta por fotos:`, (e as Error).message); } }
  // Queda SIN LEER en el celular si el chat necesita al equipo (modo inteligente, o siempre que lleguen fotos de una compra)
  if ((smartRead(tenant) || (hasPhoto && markRead(tenant))) && !activeLabels(contact.id).length && !contacts.get(contact.id)?.bot_paused) await wa.markRead(tenant, p.lastMessageId);
}

/**
 * La clienta mandó fotos y ya decidió comprar (comprobante de pago, o fotos de los modelos que eligió cuando ya está
 * cotizando / dijo que quiere pedir): etiqueta "Pedido" para que el equipo lo concrete (y el chat queda sin leer).
 */
const RECEIPT = /comprobante|transferencia|consignaci[oó]n|pago (exitoso|realizado|aprobado)|nequi|daviplata|bancolombia|bre-?b|llave|recibo de pago|referencia de pago|valor (pagado|transferido)/i;
const BUY_INTENT = /\b((lo|la|los|las) quiero|me (lo|la|los|las) llevo|quiero (comprar|pedir|encargar|hacer (el|un) pedido|est[oa]s?)|hago (el|un) pedido|para (pedir|comprar|encargar)|confirmo|s[eé]par[ae](me|los|las)?|ap[aá]rt[ae](me|los|las)?|est[oa]s? (quiero|me llevo|son los que)|mi pedido|ya (pagu[eé]|transfer[ií]|consign[eé])|cu[aá]nto (ser[ií]a|es) (todo|el total)|c[oó]mo (pago|te pago|les pago))\b/i;
export function photoPurchaseLabel(tenant: Tenant, contact: Contact, seen: string[]): boolean {
  const c = contacts.get(contact.id) as ScopeContact & { stage?: string | null };
  if (seen.some((t) => RECEIPT.test(t))) return addLabel(tenant, c, "pedido", "📸 Envió comprobante de pago: verificar el pago y concretar el pedido", "regla") || true;
  const recent = (db.prepare("SELECT body FROM messages WHERE contact_id = ? AND direction = 'in' AND created_at >= datetime('now','-3 hours') ORDER BY id DESC LIMIT 8").all(c.id) as { body: string }[]).map((r) => r.body).join(" \n ");
  const deciding = ["negociacion", "cierre"].includes(String(c.stage ?? "")) || BUY_INTENT.test(recent);
  if (!deciding) return false;
  addLabel(tenant, c, "pedido", "📸 Envió fotos de los modelos que quiere comprar: concretar el pedido (tallas, envío y pago)", "regla");
  return true;
}

/** Genera y envía la respuesta. Si la IA o WhatsApp fallan, lo registra para el panel y el chat pasa a "Requieren humano". */
export async function replyWithAgent(tenant: Tenant, contact: Contact, attachments: { data: Buffer; mimeType: string }[], opts: { resume?: boolean; newLead?: string; followupMinutes?: number } = {}): Promise<boolean> {
  try {
    const result = await runAgent(tenant, contact, attachments, opts);
    if (result.reply) {
      const ids = await wa.sendText(tenant, contact.wa_id, result.reply);
      messages.insert({ tenant_id: tenant.id, contact_id: contact.id, direction: "out", sender: "bot", type: "text", body: result.reply, wa_message_id: ids[0] ?? null });
    }
    recordAiOk(tenant.id);
    try { labelsFromReply(tenant, contact, result.reply || result.sentText || "", !!result.labeled); } catch (e) { console.warn(`[${tenant.id}] no se pudo etiquetar:`, (e as Error).message); }
    return !!result.reply;
  } catch (e) {
    const why = recordAiError(tenant.id, e);
    console.error(`[${tenant.id}] el asistente no pudo responder a ${contact.wa_id}: ${why}`, e);
    // Que nadie se quede sin respuesta: aparece en "Requieren humano" (sin repetir el aviso si ya hay uno abierto)
    if (!db.prepare("SELECT 1 FROM handoffs WHERE contact_id = ? AND resolved_at IS NULL").get(contact.id)) {
      handoffs.create(tenant.id, contact.id, `⚠ El asistente no pudo responder: ${why}`, false);
    }
    // Chat nuevo: que el cliente no quede en silencio. Se envía una sola vez como mensaje automático (no cuenta como
    // respuesta), así la revisión automática sigue intentando dar la respuesta completa en los próximos minutos.
    if (!opts.followupMinutes && !db.prepare("SELECT 1 FROM messages WHERE contact_id = ? AND direction = 'out' LIMIT 1").get(contact.id)) {
      try {
        const text = `¡Hola! 👋 Gracias por escribir a ${tenant.name}. Ya recibimos tu mensaje y en unos minutos te respondemos 😊`;
        const ids = await wa.sendText(tenant, contact.wa_id, text);
        messages.insert({ tenant_id: tenant.id, contact_id: contact.id, direction: "out", sender: "system", type: "text", body: text, wa_message_id: ids[0] ?? null });
      } catch (err) { console.warn(`[${tenant.id}] no se pudo enviar el mensaje de cortesía:`, (err as Error).message); }
    }
    return false;
  }
}

/** Minutos tras los cuales un mensaje que llega tarde ya no se responde automáticamente. */
const STALE_MINUTES = Number(process.env.STALE_MINUTES ?? 30);

async function handleMessage(tenant: Tenant, value: any, m: any): Promise<void> {
  // Número del equipo que recibe las alertas: escribe para abrir la ventana de 24 h. No es un cliente: no se responde ni se cuenta.
  // Clientes con nombre de usuario (@…): Meta puede omitir su número y enviar solo su ID de usuario (BSUID)
  const from = String(m.from ?? m.from_user_id ?? "");
  if (!from) { console.warn(`[${tenant.id}] mensaje sin remitente:`, JSON.stringify(m).slice(0, 300)); return; }
  if (m.from && parsePhones((tenant as Tenant & { alert_phones?: string }).alert_phones ?? "").includes(String(m.from))) {
    console.log(`[${tenant.id}] mensaje del número de alertas ${m.from}: ventana de 24 h abierta para recibir alertas`);
    await teamInbound(tenant, String(m.from));
    return;
  }
  const who = value.contacts?.find((c: any) => (m.from && c.wa_id === m.from) || (m.from_user_id && c.user_id === m.from_user_id))?.profile;
  const profileName = who?.name || who?.username || m.username || undefined;
  // Si antes llegó solo con su @usuario y ahora llega con su número, se une al mismo chat
  if (m.from && m.from_user_id) {
    db.prepare("UPDATE contacts SET wa_id = ? WHERE tenant_id = ? AND wa_id = ? AND NOT EXISTS (SELECT 1 FROM contacts x WHERE x.tenant_id = ? AND x.wa_id = ?)")
      .run(String(m.from), tenant.id, String(m.from_user_id), tenant.id, String(m.from));
  }
  const contact = contacts.upsert(tenant.id, from, profileName);
  if (m.type === "reaction" || m.type === "unsupported") return;

  const described = describeInbound(m);
  const { media } = described;
  let text = described.text;
  // Anuncio de Facebook / Instagram con botón de WhatsApp (Click to WhatsApp): Meta envía "referral"
  if (m.referral) {
    db.prepare("UPDATE contacts SET from_ad = 1, lead_source = COALESCE(lead_source, ?) WHERE id = ?").run(m.referral.source_type === "post" ? "una publicación de Facebook o Instagram" : "un anuncio de Facebook o Instagram", contact.id);
    markAdContact(contact.id);
    const ad = [m.referral.headline, m.referral.body].filter(Boolean).join(" · ").slice(0, 200);
    text = `${text}\n[Llegó desde un anuncio${m.referral.source_type ? ` (${m.referral.source_type})` : ""}${ad ? `: ${ad}` : ""}]`;
  }
  const isNew = messages.insert({
    tenant_id: tenant.id, contact_id: contact.id, direction: "in", sender: "contact",
    type: m.type, body: text, wa_message_id: m.id, media_id: media?.id ?? null, media_mime: media?.mimeType ?? null,
  });
  if (!isNew) return; // Meta reintentó el webhook: ya lo procesamos
  detectLead(tenant, contact, text);
  contacts.touchInbound(contact.id);

  // Opt-out / opt-in: obligatorio para no recibir reportes ni bloqueos
  if (m.type === "text" && OPT_OUT.test(text)) {
    contacts.update(contact.id, { opted_out_at: new Date().toISOString() });
    noAutoReply.add(m.id);
    const reply = `Listo, no te enviaremos más mensajes promocionales de ${tenant.name}. Si nos escribes, con gusto te atendemos. Para volver a recibirlos escribe ALTA.`;
    const ids = await wa.sendText(tenant, contact.wa_id, reply);
    messages.insert({ tenant_id: tenant.id, contact_id: contact.id, direction: "out", sender: "system", type: "text", body: reply, wa_message_id: ids[0] ?? null });
    return;
  }
  if (m.type === "text" && OPT_IN.test(text)) {
    contacts.update(contact.id, { opted_out_at: null });
  }

  // Mensajes atrasados (p. ej. Kapso/Meta los reenvía tras un bloqueo o una caída): se guardan pero no se responden,
  // para no contestar horas tarde ni escribirle a quien ya atendió el equipo.
  const sentAt = Number(m.timestamp) * 1000;
  if (sentAt && Date.now() - sentAt > STALE_MINUTES * 60_000) {
    noAutoReply.add(m.id);
    console.log(`[${tenant.id}] mensaje de ${contact.wa_id} con ${Math.round((Date.now() - sentAt) / 60_000)} min de atraso: se guarda sin responder`);
    return;
  }

  // Debounce: la gente escribe en varios mensajes seguidos; respondemos una sola vez a todo el bloque
  const prev = pending.get(contact.id);
  if (prev) clearTimeout(prev.timer);
  const entry: Pending = {
    tenant, contact, lastMessageId: m.id,
    media: [...(prev?.media ?? []), ...(media ? [{ ...media, waId: m.id }] : [])].slice(-4),
    timer: setTimeout(() => {
      pending.delete(contact.id);
      void serial(contact.id, () => respond(entry));
    }, config.debounceMs),
  };
  pending.set(contact.id, entry);
}

/**
 * Si una persona del equipo respondió (y por eso se pausó el asistente) pero dejó el chat sin atender un buen rato,
 * el asistente retoma para que el cliente no se quede esperando. No aplica si el chat se tomó a mano sin escribir
 * o si hay una solicitud de atención humana pendiente.
 */
const AUTO_RESUME_MINUTES = Number(process.env.AUTO_RESUME_MINUTES ?? 120);
function shouldAutoResume(contactId: number): boolean {
  if (AUTO_RESUME_MINUTES <= 0) return false;
  if (db.prepare("SELECT 1 FROM handoffs WHERE contact_id = ? AND resolved_at IS NULL").get(contactId)) return false;
  const h = db.prepare("SELECT (julianday('now') - julianday(created_at)) * 1440 AS mins FROM messages WHERE contact_id = ? AND direction = 'out' AND sender = 'human' ORDER BY id DESC LIMIT 1").get(contactId) as { mins: number } | undefined;
  return !!h && h.mins >= AUTO_RESUME_MINUTES;
}

/** ¿El eco llegó a los pocos segundos de un mensaje del cliente? Entonces lo envió la app sola, no una persona. */
const AUTO_ECHO_SECONDS = Number(process.env.AUTO_ECHO_SECONDS ?? 15);
function isAutomaticEcho(contactId: number): boolean {
  const row = db.prepare("SELECT (julianday('now') - julianday(created_at)) * 86400 AS secs FROM messages WHERE contact_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 1").get(contactId) as { secs: number } | undefined;
  return !!row && row.secs >= 0 && row.secs <= AUTO_ECHO_SECONDS;
}

/**
 * Mensaje que el negocio envió desde su app del celular (coexistencia): se guarda en el chat
 * como respuesta humana y se pausa el asistente en esa conversación para no responder encima.
 */
function handleEcho(tenant: Tenant, m: any): void {
  const to = String(m.to ?? m.recipient_id ?? m.to_user_id ?? "");
  if (!to) return;
  const contact = contacts.upsert(tenant.id, to);
  const { text, media } = describeInbound(m);
  // Mensajes automáticos de la app (bienvenida, ausencia, respuestas rápidas automáticas): salen segundos después
  // del mensaje del cliente. No son una persona respondiendo, así que NO pausan al asistente.
  const automatic = isAutomaticEcho(contact.id);
  const isNew = messages.insert({
    tenant_id: tenant.id, contact_id: contact.id, direction: "out", sender: automatic ? "system" : "human",
    type: m.type ?? "text", body: text, wa_message_id: m.id ?? null, status: "app", // enviado desde la app del celular: Meta no lo cobra
    media_id: media?.id ?? null, media_mime: media?.mimeType ?? null,
  });
  if (automatic) {
    if (isNew) console.log(`[${tenant.id}] mensaje automático de la app a ${to}: el asistente sigue activo`);
    return;
  }
  if (isNew) humanReplied(contact.id);
  if (isNew && !contact.bot_paused) {
    contacts.update(contact.id, { bot_paused: 1 });
    console.log(`[${tenant.id}] el equipo respondió desde el celular a ${to}: asistente en pausa para ese chat`);
  }
}

type BehaviorTenant = Tenant & { reply_scope?: string; new_since?: string | null; mark_read?: number };
const markRead = (t: Tenant) => ((t as BehaviorTenant).mark_read ?? 1) === 1;
/** Modo inteligente: deja sin leer en el celular los chats que necesitan a una persona. */
const smartRead = (t: Tenant) => (t as BehaviorTenant).mark_read === 2;
type ScopeContact = Contact & { known_before?: number; known_checked?: number; from_ad?: number; lead_source?: string | null };

/** Para saber de dónde llega un cliente nuevo y darle la bienvenida adecuada. */
function leadSourceOf(text: string): string {
  if (/instagram|insta\b|\big\b/i.test(text)) return "Instagram";
  if (/facebook|\bface\b|\bfb\b/i.test(text)) return "Facebook";
  if (/tiktok/i.test(text)) return "TikTok";
  if (/anuncio|publicidad|publicaci[oó]n|promo/i.test(text)) return "la publicidad";
  return "WhatsApp (escribe por primera vez)";
}
/**
 * Marca como "cliente nuevo" (lead) a todo contacto sin historial con el negocio, sin importar qué escriba
 * ("hola", "precio", "ubicación", "contra entrega", "vengo de Instagram"…). Una clienta de siempre nunca se vuelve lead.
 */
function detectLead(t: Tenant, c: Contact, text: string) {
  const x = contacts.get(c.id) as ScopeContact | undefined;
  if (!x || x.lead_source || x.known_before) return;
  const inbound = (db.prepare("SELECT COUNT(*) n FROM messages WHERE contact_id = ? AND direction = 'in'").get(c.id) as { n: number }).n;
  if (inbound > 3) return; // solo con los primeros mensajes
  const b = t as BehaviorTenant;
  if (b.new_since && c.created_at < b.new_since) return; // ya existía antes de activar la opción: es antiguo
  db.prepare("UPDATE contacts SET lead_source = ? WHERE id = ?").run(leadSourceOf(text), c.id);
}

/** Con "solo nuevas" o "solo anuncios", el asistente no atiende a clientes que el negocio ya tenía (sin consultar a Kapso). */
export function isOldConversation(t: Tenant, c: Contact): boolean {
  const b = t as BehaviorTenant, x = contacts.get(c.id) as ScopeContact ?? (c as ScopeContact);
  if (b.reply_scope === "ads") return !x.from_ad;
  if (b.reply_scope !== "new" && b.reply_scope !== "leads") return false;
  // Quien toca el botón de WhatsApp de un anuncio pagado siempre se atiende, aunque haya escrito antes al negocio
  if (x.from_ad) return false;
  if (b.reply_scope === "leads" && !x.lead_source) return true; // no llegó desde redes/anuncios ni pidió información
  return !!x.known_before || (!!b.new_since && c.created_at < b.new_since);
}
/** Igual, pero si el contacto parece nuevo consulta una vez su historial en Kapso (clientes de antes de conectar). */
export async function skipByScope(t: Tenant, c: Contact): Promise<boolean> {
  if (isOldConversation(t, c)) return true;
  const b = t as BehaviorTenant, x = (contacts.get(c.id) ?? c) as ScopeContact;
  if ((b.reply_scope !== "new" && b.reply_scope !== "leads") || x.from_ad || x.known_checked || !b.new_since) return false;
  const old = await hadConversationBefore(t, c.wa_id, new Date(b.new_since.replace(" ", "T") + "Z").toISOString());
  db.prepare("UPDATE contacts SET known_checked = 1, known_before = ? WHERE id = ?").run(old ? 1 : 0, c.id);
  if (old) console.log(`[${t.id}] ${c.wa_id} ya conversaba con el negocio (historial de Kapso): lo atiende el equipo`);
  return !!old;
}
/** Marca como "ya conocidos" los contactos que llegan en el historial sincronizado de la app WhatsApp Business. */
function markKnownContacts(tenant: Tenant, value: any): number {
  const ids = new Set<string>();
  for (const h of value?.history ?? []) for (const th of h?.threads ?? []) if (th?.id) ids.add(String(th.id));
  for (const s of value?.state_sync ?? []) { const p = s?.contact?.phone_number ?? s?.contact?.wa_id; if (p) ids.add(String(p)); }
  for (const id of ids) {
    const waId = id.replace(/\D/g, "");
    if (waId.length < 7) continue;
    const c = contacts.upsert(tenant.id, waId);
    db.prepare("UPDATE contacts SET known_before = 1 WHERE id = ?").run(c.id);
  }
  return ids.size;
}

/**
 * Retoma un chat al devolverlo al asistente: si el cliente quedó esperando respuesta (su último mensaje no tiene
 * respuesta de una persona ni del asistente) y la ventana de 24 h de WhatsApp sigue abierta, el asistente lee la
 * conversación y responde lo pendiente. Devuelve true si va a responder.
 */
function pendingInbound(contactId: number) {
  const last = db.prepare("SELECT direction, wa_message_id, (julianday('now') - julianday(created_at)) * 24 AS hours FROM messages WHERE contact_id = ? AND sender != 'system' ORDER BY id DESC LIMIT 1")
    .get(contactId) as { direction: string; wa_message_id: string | null; hours: number } | undefined;
  return last && last.direction === "in" && last.hours < 23.5 ? last : null; // nada pendiente o ventana de 24 h cerrada
}
/** ¿El cliente quedó esperando respuesta y aún se le puede escribir? */
export function shouldResume(tenantId: string, contactId: number): boolean {
  const tenant = tenants.get(tenantId), contact = contacts.get(contactId);
  return !!(tenant?.active && contact && contact.tenant_id === tenantId && !isOldConversation(tenant, contact) && pendingInbound(contactId));
}
export function resumeChat(tenantId: string, contactId: number): boolean {
  const tenant = tenants.get(tenantId), contact = contacts.get(contactId);
  if (!tenant?.active || !contact || contact.bot_paused || contact.tenant_id !== tenantId || isOldConversation(tenant, contact)) return false;
  const last = pendingInbound(contactId);
  if (!last) return false;
  void serial(contactId, async () => {
    const c = contacts.get(contactId)!;
    if (c.bot_paused) return; // alguien lo tomó de nuevo mientras tanto
    if (last.wa_message_id && markRead(tenant)) await wa.markReadAndTyping(tenant, last.wa_message_id);
    if (await replyWithAgent(tenant, c, [], { resume: true })) console.log(`[${tenant.id}] el asistente retomó el chat con ${c.wa_id}`);
  });
  return true;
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
      // Coexistencia: historial y contactos que la app WhatsApp Business comparte al conectarse
      if (change.field === "history" || change.field === "smb_app_state_sync") {
        const tenant = tenants.byPhoneNumberId(value?.metadata?.phone_number_id);
        if (tenant) { const n = markKnownContacts(tenant, value); if (n) console.log(`[${tenant.id}] ${n} contactos antiguos sincronizados desde la app`); }
        continue;
      }
      // Enrutamiento de Meta: otra app (otro proveedor o el agente de IA de Meta) controla la conversación y a nosotros
      // solo nos llega una copia ("standby"). No se puede responder: se avisa en el panel con la solución.
      if (change.field === "standby") {
        const tenant = tenants.byPhoneNumberId(value?.metadata?.phone_number_id);
        if (tenant) {
          db.prepare("UPDATE tenants SET ai_error = ?, ai_error_at = datetime('now') WHERE id = ?").run(
            "Meta le está entregando los chats de este número a OTRA app (otro proveedor o el agente de IA de Meta) y Bioagente solo recibe copias, así que no puede responder. En Meta Business Suite → Configuración de WhatsApp → Enrutamiento de conversaciones, deja a Kapso/Bioagente como app principal y desconecta el otro servicio.",
            tenant.id);
          console.warn(`[${tenant.id}] llegan mensajes en "standby": otra app controla las conversaciones`);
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
        if (st.pricing) recordPricing(st.id, st.pricing);
        if (st.status === "failed") {
          console.warn(`[${tenant.id}] envío fallido a ${st.recipient_id ?? st.recipient_user_id}:`, JSON.stringify(st.errors));
          await alertFailed(tenant, st.id, st.errors).catch((e) => console.warn(`[${tenant.id}] reintento de alerta falló:`, (e as Error).message));
        }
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

/**
 * Al apagarse (Railway reinicia en cada publicación): responde de inmediato lo que estaba esperando el agrupado de
 * mensajes y espera a que terminen las respuestas en curso, para que ningún cliente quede sin contestar.
 */
export async function flushPending(maxMs = 20_000): Promise<void> {
  for (const [contactId, p] of pending) {
    clearTimeout(p.timer);
    pending.delete(contactId);
    void serial(contactId, () => respond(p));
  }
  await Promise.race([Promise.allSettled([...locks.values()]), new Promise((r) => setTimeout(r, maxMs))]);
}

/**
 * Al arrancar: si un cliente escribió en los últimos minutos y nadie le respondió (el servidor se reinició en medio),
 * el asistente le responde ahora. Respeta chats en manos del equipo y la opción de solo conversaciones nuevas.
 */
export const RECOVER_MINUTES = Number(process.env.RECOVER_MINUTES ?? 20);
/** Mensajes que a propósito no se responden (atrasados, BAJA): el barrido no los toma. */
const noAutoReply = new Set<string>();
export function recoverPending(minAgeMinutes = 0): number {
  const rows = db.prepare(
    `SELECT c.id, c.tenant_id FROM contacts c JOIN tenants t ON t.id = c.tenant_id
     WHERE t.active = 1 AND c.bot_paused = 0 AND EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = c.id AND m.direction = 'in' AND m.created_at >= datetime('now', ?))`,
  ).all(`-${RECOVER_MINUTES} minutes`) as { id: number; tenant_id: string }[];
  let n = 0;
  for (const { id, tenant_id } of rows) {
    if (pending.has(id) || locks.has(id)) continue;
    const tenant = tenants.get(tenant_id), contact = contacts.get(id);
    if (!tenant || !contact || isOldConversation(tenant, contact)) continue;
    const last = pendingInbound(id);
    if (!last || last.hours * 60 > RECOVER_MINUTES || last.hours * 60 < minAgeMinutes) continue;
    if (last.wa_message_id && noAutoReply.has(last.wa_message_id)) continue;
    n++;
    void serial(id, async () => {
      const c = contacts.get(id)!;
      if (c.bot_paused || !pendingInbound(id)) return; // lo tomó una persona o ya se respondió
      if (await skipByScope(tenant, c)) return;
      if (await replyWithAgent(tenant, c, [])) console.log(`[${tenant.id}] respondido ${minAgeMinutes ? "por la revisión automática" : "tras reinicio"}: ${c.wa_id}`);
    });
  }
  if (n) console.log(minAgeMinutes ? `[revisión] ${n} cliente(s) seguían sin respuesta: el asistente les responde` : `[arranque] ${n} cliente(s) esperaban respuesta tras el reinicio: el asistente les responde`);
  return n;
}

/**
 * Clientes que se quedaron solo con el mensaje de cortesía porque la IA falló (sin cupo, clave vencida…): apenas la IA
 * vuelve a funcionar (o se guarda una clave nueva), el asistente les responde, si siguen dentro de la ventana de 24 h.
 * Cada chat se reintenta como mucho cada 15 minutos para no gastar cupo mientras la IA siga caída.
 */
const failedTry = new Map<number, number>();
export function recoverAiFailures(tenantId?: string): number {
  const rows = db.prepare(
    `SELECT DISTINCT h.contact_id id, h.tenant_id FROM handoffs h JOIN tenants t ON t.id = h.tenant_id JOIN contacts c ON c.id = h.contact_id
     WHERE h.resolved_at IS NULL AND h.reason LIKE '⚠ El asistente no pudo responder%' AND t.active = 1 AND c.bot_paused = 0
       AND h.created_at >= datetime('now', '-24 hours')${tenantId ? " AND h.tenant_id = ?" : ""}`,
  ).all(...(tenantId ? [tenantId] : [])) as { id: number; tenant_id: string }[];
  let n = 0;
  for (const { id, tenant_id } of rows) {
    if (pending.has(id) || locks.has(id) || (!tenantId && (failedTry.get(id) ?? 0) > Date.now() - 15 * 60_000)) continue;
    const tenant = tenants.get(tenant_id), contact = contacts.get(id);
    if (!tenant || !contact || isOldConversation(tenant, contact)) continue;
    if (!pendingInbound(id)) { handoffs.resolveForContact(id); continue; } // ya se respondió o la ventana se cerró
    failedTry.set(id, Date.now());
    n++;
    void serial(id, async () => {
      const c = contacts.get(id)!;
      if (c.bot_paused || !pendingInbound(id)) return;
      if (await skipByScope(tenant, c)) return;
      if (await replyWithAgent(tenant, c, [], { resume: true })) {
        handoffs.resolveForContact(id);
        failedTry.delete(id);
        console.log(`[${tenant.id}] la IA volvió a funcionar: respondido ${c.wa_id}, que había quedado con el mensaje de cortesía`);
      }
    });
  }
  return n;
}

/**
 * Red de seguridad: cada pocos minutos busca clientes que escribieron y siguen sin respuesta (la IA falló, se agotó
 * el cupo un momento, se cayó la conexión…) y el asistente les responde. Respeta chats en manos del equipo.
 */
export const SWEEP_MINUTES = Number(process.env.SWEEP_MINUTES ?? 3);
export function startSweep(): NodeJS.Timeout | null {
  if (SWEEP_MINUTES <= 0) return null;
  const t = setInterval(() => { try { recoverPending(Math.max(2, SWEEP_MINUTES)); recoverAiFailures(); } catch (e) { console.error("[revisión] error:", e); } }, SWEEP_MINUTES * 60_000);
  t.unref?.();
  return t;
}
