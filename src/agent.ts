import { config } from "./config.js";
import { db, messages, type Contact, type Tenant } from "./db.js";
import { clientCountry } from "./legal.js";
import { claudeProvider } from "./llm/claude.js";
import { geminiProvider } from "./llm/gemini.js";
import type { Attachment, ChatTurn, Provider } from "./llm/types.js";
import { buildSystemPrompt, buildTurnContext } from "./prompt.js";
import type { TurnState } from "./tools.js";

const PROVIDERS: Record<string, Provider> = { gemini: geminiProvider, claude: claudeProvider };

// ---------- Historial de la base de datos -> historial neutral ----------
function buildHistory(contactId: number): ChatTurn[] {
  const rows = messages.recent(contactId, config.historyLimit);
  const out: ChatTurn[] = [];
  for (const r of rows) {
    const role = r.direction === "in" ? "user" : "assistant";
    // Los mensajes automáticos (saludo de la app WhatsApp Business, avisos) también cuentan: el cliente les responde
    const text = r.sender === "human" ? `[Mensaje del asesor humano] ${r.body}` : r.sender === "system" ? `[Mensaje automático del negocio] ${r.body}` : r.body || "(vacío)";
    const last = out[out.length - 1];
    if (last && last.role === role) last.text += "\n" + text;
    else out.push({ role, text });
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

export interface AgentResult {
  reply: string | null; // texto a enviar (null si ya se envió algo interactivo o no hay nada)
  handedOff: boolean;
  labeled?: boolean;
  sentText?: string;
}

/**
 * Genera la respuesta del agente para el último mensaje de un contacto.
 * `attachment` opcional: imagen o PDF que el usuario acaba de enviar (orden médica, fórmula, etc.).
 * El proveedor de IA (gemini | claude) se elige por cliente; por defecto AI_PROVIDER.
 */
/** País del negocio (según el WhatsApp de contacto del cliente) para aplicar su ley de datos y su línea de emergencias. */
function tenantCountry(tenantId: string) {
  try {
    const b = db.prepare("SELECT contact_phone, currency, country FROM billing WHERE tenant_id = ?").get(tenantId) as { contact_phone?: string; currency?: string; country?: string } | undefined;
    return clientCountry(b);
  } catch {
    return "CO" as const;
  }
}

/** Instrucción para retomar un chat que estaba en manos de una persona o de la app. */
const RESUME_NOTE = `[Indicación interna, no visible para el cliente] Retomas esta conversación: antes la atendió una persona del equipo o la app del negocio y ahora vuelves tú. Lee TODO lo hablado y responde lo que el cliente dejó pendiente (sus últimas preguntas, respuestas, fotos o audios), con naturalidad y continuidad: no vuelvas a saludar como si fuera la primera vez, no repitas lo que ya se le dijo y no menciones que eres otro asistente ni que "retomas". Si su último mensaje fue hace más de 30 minutos, empieza con una disculpa breve y cálida por la demora. Si no queda nada pendiente, haz una sola pregunta corta para avanzar al siguiente paso (pedido, cita o lo que corresponda).`;

const LEAD_NOTE = (source: string) => `[Indicación interna, no visible para el cliente] Es un CLIENTE NUEVO que llega desde ${source}. Dale una bienvenida cálida, cercana y muy profesional en nombre del negocio (si en la conversación ya hubo un saludo automático, no lo repitas). Responde de forma concreta a lo que pregunta o muestra (si envió foto del producto, menciónalo con detalle), y guíalo al siguiente paso con UNA pregunta clara (por ejemplo talla, color, cantidad, si es por mayor o al detal, o ciudad de envío). Mensaje breve, que genere confianza y ganas de comprar.`;

/** Seguimiento: el cliente dejó de responder a la última pregunta del asistente. */
const FOLLOWUP_NOTE = (mins: number) => `[Indicación interna, no visible para el cliente] El cliente dejó de responder hace unos ${mins >= 90 ? Math.round(mins / 60) + " horas" : mins + " minutos"}. Escribe UN solo mensaje corto para reenganchar la conversación, con naturalidad, como lo haría una buena asesora por WhatsApp.
Reglas:
- NO repitas la misma pregunta que quedó sin responder ni la parafrasees: intenta OTRO camino.
- Ideas (elige la que mejor encaje con lo hablado y con la base de conocimiento): destacar un beneficio concreto de lo que le interesó; ofrecer el catálogo, fotos o el modelo/servicio más pedido; mencionar una promoción o condición vigente (envío, pago contra entrega, descuento) SOLO si está en la base de conocimiento; hacer una pregunta mucho más fácil de contestar, con opciones cerradas o con botones (enviar_botones); o resolver una posible duda que lo frenó (precio, envío, tallas, confianza).
- Cálido y sin presión. No digas "no me respondiste", no reclames, no uses mayúsculas ni varios signos de exclamación. No saludes de nuevo como si fuera la primera vez.
- Máximo 2 líneas. No inventes precios, promociones ni datos.`;

const EMPTY_RETRY_NOTE = "[Indicación del sistema: el cliente está esperando. Escríbele ahora una respuesta corta y útil en texto, siguiendo tus instrucciones (por ejemplo, saluda y haz la pregunta clave o comparte el catálogo si lo pide).]";

export async function runAgent(tenant: Tenant, contact: Contact, attachments: Attachment[] = [], opts: { resume?: boolean; newLead?: string; followupMinutes?: number } = {}): Promise<AgentResult> {
  const history = buildHistory(contact.id);
  if (opts.followupMinutes && history.length) {
    if (history[history.length - 1].role === "assistant") history.push({ role: "user", text: FOLLOWUP_NOTE(opts.followupMinutes) });
    else return { reply: null, handedOff: false }; // el cliente ya respondió: no hace falta seguimiento
  }
  if (opts.newLead && history.length && history[history.length - 1].role === "user") history[history.length - 1].text += "\n\n" + LEAD_NOTE(opts.newLead);
  if (opts.resume && history.length) {
    // Si lo último fue un mensaje del negocio (por ejemplo el saludo automático), se agrega la indicación como turno del sistema
    if (history[history.length - 1].role === "assistant") history.push({ role: "user", text: RESUME_NOTE });
    else history[history.length - 1].text += "\n\n" + RESUME_NOTE;
  }
  if (!history.length || history[history.length - 1].role !== "user") return { reply: null, handedOff: false };

  const providerName = tenant.provider || config.aiProvider;
  const provider = PROVIDERS[providerName];
  if (!provider) throw new Error(`Proveedor de IA desconocido: ${providerName}`);

  const state: TurnState = { tenant, contact, sentInteractive: false, handedOff: false };
  const ask = (h: ChatTurn[]) => provider({
    tenant,
    contact,
    system: buildSystemPrompt(tenant, tenantCountry(tenant.id)),
    turnContext: buildTurnContext(contact, tenant),
    history: h,
    attachments,
    state,
  });
  let reply = await ask(history);
  // A veces el modelo solo "piensa" o usa herramientas y no escribe nada: el cliente quedaría sin respuesta.
  // Se le pide una vez más que responda; si tampoco, se avisa al equipo (el error lo registra replyWithAgent).
  if (!reply && !state.sentInteractive && !state.handedOff) {
    console.warn(`[${tenant.id}] la IA no escribió respuesta para ${contact.wa_id}: se reintenta`);
    const retry = history.map((t) => ({ ...t }));
    retry[retry.length - 1].text += "\n\n" + EMPTY_RETRY_NOTE;
    reply = await ask(retry);
    if (!reply && !state.sentInteractive && !state.handedOff) throw new Error("La IA no generó una respuesta para este mensaje");
  }
  // Si ya se enviaron botones (con su texto), no se manda otro mensaje aparte: cada mensaje enviado cuenta para el cobro de Meta
  return { reply: state.sentInteractive ? null : reply, handedOff: state.handedOff, labeled: state.labeled, sentText: state.sentText };
}

/**
 * "Probar mi asistente" (app del negocio): responde con la configuración actual SIN enviar nada por WhatsApp
 * ni guardar datos. Las herramientas se simulan y se devuelven para mostrarlas (fotos, botones, citas…).
 */
export async function testAgent(tenant: Tenant, history: ChatTurn[]) {
  const providerName = tenant.provider || config.aiProvider;
  const provider = PROVIDERS[providerName];
  if (!provider) throw new Error(`Proveedor de IA desconocido: ${providerName}`);
  const contact: Contact = {
    id: 0, tenant_id: tenant.id, wa_id: "prueba", profile_name: "Cliente de prueba", full_name: null, email: null, city: null, interest: null,
    consent_at: null, opted_out_at: null, bot_paused: 0, last_inbound_at: new Date().toISOString(), created_at: new Date().toISOString(),
  };
  const state: TurnState = { tenant, contact, sentInteractive: false, handedOff: false, dryRun: true, preview: { products: [], events: [] } };
  const reply = await provider({
    tenant, contact,
    system: buildSystemPrompt(tenant, tenantCountry(tenant.id)),
    turnContext: buildTurnContext(contact, tenant),
    history, state,
  });
  return { reply: state.sentInteractive ? state.sentText ?? null : reply, ...state.preview! };
}
