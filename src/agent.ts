import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { config } from "./config.js";
import { appointments, contacts, handoffs, messages, type Contact, type Tenant } from "./db.js";
import { buildSystemPrompt, buildTurnContext } from "./prompt.js";
import { notifyTeam } from "./notify.js";
import { wa } from "./whatsapp.js";

const client = new Anthropic();
type Msg = Anthropic.Beta.BetaMessageParam;

// ---------- Herramientas ----------
const schemas = {
  solicitar_cita: z.object({
    nombre_paciente: z.string().min(2),
    servicio: z.string().min(2),
    fecha_preferida: z.string().optional(),
    documento: z.string().optional(),
    notas: z.string().optional(),
  }),
  guardar_datos_contacto: z.object({
    nombre_completo: z.string().optional(),
    correo: z.string().optional(),
    ciudad: z.string().optional(),
    interes: z.string().optional(),
  }),
  registrar_consentimiento: z.object({ acepta: z.boolean() }),
  transferir_a_humano: z.object({ motivo: z.string().min(2), urgente: z.boolean() }),
  enviar_botones: z.object({ texto: z.string().min(1), opciones: z.array(z.string().min(1)).min(2).max(3) }),
};
type ToolName = keyof typeof schemas;

const tools: Anthropic.Beta.BetaTool[] = [
  {
    name: "solicitar_cita",
    description:
      "Registra una SOLICITUD de cita/examen/toma de muestra para que el equipo la confirme. Úsala cuando ya tengas nombre del paciente, servicio y preferencia de fecha.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        nombre_paciente: { type: "string", description: "Nombre completo del paciente" },
        servicio: { type: "string", description: "Servicio, examen o especialidad solicitada" },
        fecha_preferida: { type: "string", description: "Fecha/franja preferida tal como la dijo la persona" },
        documento: { type: "string", description: "Documento de identidad, solo si el negocio lo requiere" },
        notas: { type: "string", description: "Detalles útiles para el equipo (EPS, particular, domicilio...)" },
      },
      required: ["nombre_paciente", "servicio"],
    },
  },
  {
    name: "guardar_datos_contacto",
    description: "Guarda datos del lead/paciente cuando los comparta: nombre, correo, ciudad o servicio de interés.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        nombre_completo: { type: "string" },
        correo: { type: "string" },
        ciudad: { type: "string" },
        interes: { type: "string", description: "Servicio o producto que le interesa" },
      },
      required: [],
    },
  },
  {
    name: "registrar_consentimiento",
    description: "Registra que la persona aceptó (o rechazó) la política de tratamiento de datos personales.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: { acepta: { type: "boolean" } },
      required: ["acepta"],
    },
  },
  {
    name: "transferir_a_humano",
    description:
      "Pasa la conversación a una persona del equipo y PAUSA el bot para este contacto. Para quejas, pagos, resultados, emergencias, solicitudes de hablar con alguien o casos que no puedas resolver.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        motivo: { type: "string", description: "Resumen breve para el asesor" },
        urgente: { type: "boolean", description: "true si es una posible emergencia médica o un caso crítico" },
      },
      required: ["motivo", "urgente"],
    },
  },
  {
    name: "enviar_botones",
    description:
      "Envía un mensaje con 2-3 botones de respuesta rápida (títulos de máx. 20 caracteres). Si lo usas, ese mensaje ya es tu respuesta: no repitas el mismo texto después.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        texto: { type: "string" },
        opciones: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 3 },
      },
      required: ["texto", "opciones"],
    },
  },
];

interface TurnState {
  tenant: Tenant;
  contact: Contact;
  sentInteractive: boolean;
  handedOff: boolean;
}

async function runTool(name: string, input: unknown, s: TurnState): Promise<string> {
  if (!(name in schemas)) return `Herramienta desconocida: ${name}`;
  const parsed = schemas[name as ToolName].safeParse(input);
  if (!parsed.success) throw new Error(`Entrada inválida: ${parsed.error.message}`);
  const data = parsed.data as any;
  const { tenant, contact } = s;

  switch (name as ToolName) {
    case "solicitar_cita": {
      const id = appointments.create({
        tenant_id: tenant.id,
        contact_id: contact.id,
        patient_name: data.nombre_paciente,
        service: data.servicio,
        preferred_date: data.fecha_preferida,
        document_id: data.documento,
        notes: data.notas,
      });
      await notifyTeam(tenant, "nueva_cita", { id, wa_id: contact.wa_id, ...data });
      return `Solicitud #${id} registrada. El equipo la confirmará por este medio.`;
    }
    case "guardar_datos_contacto": {
      contacts.update(contact.id, {
        ...(data.nombre_completo && { full_name: data.nombre_completo }),
        ...(data.correo && { email: data.correo }),
        ...(data.ciudad && { city: data.ciudad }),
        ...(data.interes && { interest: data.interes }),
      });
      await notifyTeam(tenant, "lead_actualizado", { wa_id: contact.wa_id, ...data });
      return "Datos guardados.";
    }
    case "registrar_consentimiento": {
      contacts.update(contact.id, { consent_at: data.acepta ? new Date().toISOString() : null });
      return data.acepta
        ? "Consentimiento registrado. Ya puedes solicitar los datos necesarios."
        : "La persona no aceptó. No solicites datos personales ni de salud; ofrece información general o pasar con un asesor.";
    }
    case "transferir_a_humano": {
      contacts.update(contact.id, { bot_paused: 1 });
      handoffs.create(tenant.id, contact.id, data.motivo, data.urgente);
      await notifyTeam(tenant, data.urgente ? "escalamiento_URGENTE" : "escalamiento", {
        wa_id: contact.wa_id,
        nombre: contact.full_name ?? contact.profile_name,
        motivo: data.motivo,
      });
      s.handedOff = true;
      return "Transferido. El bot queda en pausa para este contacto. Despídete brevemente indicando que un asesor escribirá pronto.";
    }
    case "enviar_botones": {
      const waId = await wa.sendButtons(tenant, contact.wa_id, data.texto, data.opciones);
      messages.insert({
        tenant_id: tenant.id, contact_id: contact.id, direction: "out", sender: "bot",
        type: "interactive", body: `${data.texto}\n[Botones: ${data.opciones.join(" | ")}]`, wa_message_id: waId,
      });
      s.sentInteractive = true;
      return "Botones enviados. No repitas el texto.";
    }
  }
}

// ---------- Historial -> mensajes de Claude ----------
function buildHistory(contactId: number): Msg[] {
  const rows = messages.recent(contactId, config.historyLimit);
  const out: Msg[] = [];
  for (const r of rows) {
    if (r.sender === "system") continue;
    const role = r.direction === "in" ? "user" : "assistant";
    const text = r.sender === "human" ? `[Mensaje del asesor humano] ${r.body}` : r.body;
    const last = out[out.length - 1];
    if (last && last.role === role && typeof last.content === "string") {
      last.content += "\n" + text;
    } else {
      out.push({ role, content: text || "(vacío)" });
    }
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

export interface AgentResult {
  reply: string | null; // texto a enviar (null si ya se envió algo interactivo o no hay nada)
  handedOff: boolean;
}

/**
 * Genera la respuesta del agente para el último mensaje de un contacto.
 * `image` opcional: imagen o PDF que el usuario acaba de enviar (orden médica, fórmula, etc.).
 */
export async function runAgent(
  tenant: Tenant,
  contact: Contact,
  image?: { data: Buffer; mimeType: string },
): Promise<AgentResult> {
  const history = buildHistory(contact.id);
  if (!history.length) return { reply: null, handedOff: false };

  // Adjunta la imagen o PDF recibido (orden médica, fórmula, carné...) al último mensaje del usuario
  const last = history[history.length - 1];
  if (image && last.role === "user") {
    const text: Anthropic.Beta.BetaTextBlockParam = { type: "text", text: typeof last.content === "string" ? last.content : "" };
    if (/^image\/(jpeg|png|gif|webp)$/.test(image.mimeType)) {
      last.content = [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: image.mimeType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
            data: image.data.toString("base64"),
          },
        },
        text,
      ];
    } else if (image.mimeType === "application/pdf") {
      last.content = [
        { type: "document", source: { type: "base64", media_type: "application/pdf", data: image.data.toString("base64") } },
        text,
      ];
    }
  }

  // Contexto dinámico al final (mensaje de sistema a mitad de conversación) => la caché del prompt se conserva
  const convo: Msg[] = [...history, { role: "system", content: buildTurnContext(contact) }];
  const state: TurnState = { tenant, contact, sentInteractive: false, handedOff: false };
  const effort = (tenant.effort ?? config.defaultEffort) as "low" | "medium" | "high";

  for (let i = 0; i < 6; i++) {
    const response = await client.beta.messages.create({
      model: tenant.model ?? config.defaultModel,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default", // si el modelo declina por política, el servidor reintenta en un modelo alterno
      output_config: { effort },
      cache_control: { type: "ephemeral" },
      system: [{ type: "text", text: buildSystemPrompt(tenant), cache_control: { type: "ephemeral" } }],
      tools,
      messages: convo,
    });

    if (response.stop_reason === "refusal") {
      return {
        reply: "Disculpa, no puedo ayudarte con eso por este medio. Si quieres, te comunico con una persona del equipo.",
        handedOff: false,
      };
    }

    const toolUses = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();

    if (response.stop_reason === "pause_turn") {
      convo.push({ role: "assistant", content: response.content });
      continue;
    }
    if (!toolUses.length || response.stop_reason !== "tool_use") {
      return { reply: text || null, handedOff: state.handedOff };
    }

    convo.push({ role: "assistant", content: response.content });
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const tu of toolUses) {
      try {
        results.push({ type: "tool_result", tool_use_id: tu.id, content: await runTool(tu.name, tu.input, state) });
      } catch (e) {
        results.push({ type: "tool_result", tool_use_id: tu.id, is_error: true, content: (e as Error).message });
      }
    }
    convo.push({ role: "user", content: results });
  }
  return { reply: null, handedOff: state.handedOff };
}
