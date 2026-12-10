import { z } from "zod";
import { appointments, contacts, handoffs, messages, type Contact, type Tenant } from "./db.js";
import { notifyTeam } from "./notify.js";
import { wa } from "./whatsapp.js";
import { addLabel } from "./labels.js";
import { products } from "./catalog.js";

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
  enviar_producto: z.object({ referencias: z.array(z.string().min(1)).min(1).max(4) }),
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
    name: "enviar_producto",
    description:
      "Envía al cliente la FOTO de 1 a 4 productos del catálogo del negocio, cada una con su nombre, precio y enlace. Usa las referencias (ref) de la sección 'Catálogo de productos'. Úsala cuando pregunten por un producto, pidan fotos, el catálogo o precios. Si el negocio no tiene catálogo, no la uses.",
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        referencias: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 4, description: "Referencias (ref) de los productos, o su nombre exacto si no tienen referencia" },
      },
      required: ["referencias"],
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
  /** Modo prueba (app del negocio → "Probar mi asistente"): no envía nada ni guarda datos. */
  dryRun?: boolean;
  preview?: { products: { name: string; price: string; image_url: string; url: string; retailer_id: string }[]; buttons?: string[]; events: string[] };
}

function dryRunTool(name: ToolName, data: any, s: TurnState): string {
  const pv = (s.preview ??= { products: [], events: [] });
  switch (name) {
    case "enviar_producto": {
      const found = (data.referencias as string[]).map((r) => products.find(s.tenant.id, r)).filter((p): p is NonNullable<typeof p> => !!p);
      for (const p of found) pv.products.push({ name: p.name, price: p.price, image_url: p.image_url, url: p.url, retailer_id: p.retailer_id });
      return found.length ? `Fotos enviadas: ${found.map((p) => p.name).join(", ")}. Escribe ahora una frase corta que avance la venta.` : "No se encontraron esas referencias en el catálogo. No inventes: ofrece confirmarlo con el equipo.";
    }
    case "enviar_botones":
      pv.buttons = data.opciones; s.sentInteractive = true; s.sentText = data.texto;
      return "Botones enviados. No repitas el texto.";
    case "transferir_a_humano": s.handedOff = true; pv.events.push(`🙋 Pasaría el chat a una persona del equipo (${data.motivo})`); return "Transferido. Despídete brevemente indicando que un asesor escribirá pronto.";
    case "solicitar_cita": pv.events.push(`📅 Registraría una solicitud de cita: ${data.servicio}${data.fecha_preferida ? " · " + data.fecha_preferida : ""}`); return "Solicitud #0 registrada (prueba). El equipo la confirmará por este medio.";
    case "etiquetar_conversacion": pv.events.push(`🏷️ Marcaría el chat como «${data.etiqueta}»: ${data.detalle}`); return "Chat marcado para el equipo. Sigue atendiendo con normalidad.";
    case "guardar_datos_contacto": pv.events.push("📝 Guardaría los datos del cliente"); return "Datos guardados.";
    case "registrar_consentimiento": pv.events.push(data.acepta ? "✅ Registraría la autorización de datos" : "⛔ El cliente no aceptó el tratamiento de datos"); return data.acepta ? "Consentimiento registrado." : "La persona no aceptó.";
  }
}

export async function runTool(name: string, input: unknown, s: TurnState): Promise<string> {
  if (!(name in schemas)) return `Herramienta desconocida: ${name}`;
  const parsed = schemas[name as ToolName].safeParse(input);
  if (!parsed.success) throw new Error(`Entrada inválida: ${parsed.error.message}`);
  const data = parsed.data as any;
  if (s.dryRun) return dryRunTool(name as ToolName, data, s);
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
    case "enviar_producto": {
      const sent: string[] = [], missing: string[] = [], noPhoto: string[] = [];
      for (const ref of data.referencias as string[]) {
        const p = products.find(tenant.id, ref);
        if (!p) { missing.push(ref); continue; }
        const caption = [`*${p.name}*`, p.price, p.available ? "" : "_Agotado por ahora_", p.url].filter(Boolean).join("\n");
        if (!p.image_url) { noPhoto.push(p.name); continue; }
        try {
          const waId = await wa.sendImage(tenant, contact.wa_id, p.image_url, caption);
          messages.insert({ tenant_id: tenant.id, contact_id: contact.id, direction: "out", sender: "bot", type: "image", body: `🛍️ ${caption.replace(/\*/g, "")}`, wa_message_id: waId });
          sent.push(p.name);
        } catch (e) {
          console.warn(`[${tenant.id}] no se pudo enviar la foto de ${p.retailer_id}:`, (e as Error).message);
          noPhoto.push(p.name);
        }
      }
      return [
        sent.length ? `Fotos enviadas: ${sent.join(", ")}. Escribe ahora UNA frase corta que avance la venta (no repitas nombre ni precio).` : "",
        noPhoto.length ? `Sin foto disponible para: ${noPhoto.join(", ")}: descríbelos tú con nombre y precio del catálogo.` : "",
        missing.length ? `No están en el catálogo: ${missing.join(", ")}. No inventes: ofrece confirmarlo con el equipo.` : "",
      ].filter(Boolean).join(" ");
    }
    case "etiquetar_conversacion": {
      addLabel(tenant, contact, data.etiqueta, data.detalle, "ai");
      s.labeled = true;
      return "Chat marcado para el equipo. Sigue atendiendo con normalidad; si prometiste que alguien confirmará, dile que en breve le escriben.";
    }
  }
}

