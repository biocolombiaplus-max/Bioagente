import { z } from "zod";
import { appointments, contacts, handoffs, messages, type Contact, type Tenant } from "./db.js";
import { notifyTeam } from "./notify.js";
import { wa } from "./whatsapp.js";
import { addLabel } from "./labels.js";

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
  etiquetar_conversacion: z.object({ etiqueta: z.enum(["disponibilidad", "asesora", "duda_pedido", "pedido"]), detalle: z.string().min(2) }),
};
type ToolName = keyof typeof schemas;

/** Definición neutral (JSON Schema) que se traduce al formato de cada proveedor de IA. */
export interface ToolDef {
  name: string;
  description: string;
  input_schema: { type: "object"; additionalProperties: false; properties: Record<string, unknown>; required: string[] };
}

export const tools: ToolDef[] = [
  {
    name: "solicitar_cita",
    description:
      "Registra una SOLICITUD de cita/examen/toma de muestra para que el equipo la confirme. Úsala cuando ya tengas nombre del paciente, servicio y preferencia de fecha.",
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
  {
    name: "etiquetar_conversacion",
    description:
      "Marca el chat para que una persona del equipo lo atienda (NO pausa el bot). Úsala SIEMPRE que: (disponibilidad) digas que vas a consultar o verificar talla, modelo, color, referencia o existencias; (asesora) digas que una asesora o alguien del equipo le confirma, le escribe o lo contacta; (duda_pedido) el cliente quiere comprar pero tiene una duda que no puedes resolver con la información que tienes; (pedido) el cliente confirma su pedido o compra (dice que lo quiere, envía datos de envío, pide cómo pagar, envía el comprobante de pago o manda fotos de los modelos que eligió para comprar).",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        etiqueta: { type: "string", enum: ["disponibilidad", "asesora", "duda_pedido", "pedido"] },
        detalle: { type: "string", description: "Qué hay que hacer, concreto, para la asesora. Ej: 'Confirmar tenis negros talla 38 · envío a Cali' o 'Pedido: 2 pares ref. 102 talla 37, contra entrega, Montería'" },
      },
      required: ["etiqueta", "detalle"],
    },
  },
];

export interface TurnState {
  tenant: Tenant;
  contact: Contact;
  sentInteractive: boolean;
  handedOff: boolean;
  labeled?: boolean;
  sentText?: string;
}

export async function runTool(name: string, input: unknown, s: TurnState): Promise<string> {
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
      s.sentText = data.texto;
      return "Botones enviados. No repitas el texto.";
    }
    case "etiquetar_conversacion": {
      addLabel(tenant, contact, data.etiqueta, data.detalle, "ai");
      s.labeled = true;
      return "Chat marcado para el equipo. Sigue atendiendo con normalidad; si prometiste que alguien confirmará, dile que en breve le escriben.";
    }
  }
}

