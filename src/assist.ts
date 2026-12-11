/**
 * Copiloto para el asesor humano: cuando una persona del equipo atiende un chat, la IA le propone respuestas
 * listas (con la información del negocio y el contexto de la conversación) o mejora lo que escribió.
 */
import { ThinkingLevel } from "@google/genai";
import { config } from "./config.js";
import { aiUsage, db, messages, type Contact, type Tenant } from "./db.js";
import { clientCountry } from "./legal.js";
import { generateWithFallback, modelChain, tenantGeminiKey, tenantGeminiKeys } from "./llm/gemini.js";
import { buildSystemPrompt } from "./prompt.js";

export type AssistMode = "suggest" | "improve";

const SENDER: Record<string, string> = { contact: "CLIENTE", bot: "ASISTENTE IA", human: "ASESOR", system: "MENSAJE AUTOMÁTICO" };

function transcript(contactId: number): string {
  return messages.recent(contactId, 24)
    .map((m) => `${m.direction === "in" ? "CLIENTE" : SENDER[m.sender] ?? "NEGOCIO"}: ${m.body.slice(0, 600)}`)
    .join("\n");
}

export async function assist(t: Tenant, c: Contact, mode: AssistMode, draft = ""): Promise<string[]> {
  if (!process.env.GEMINI_API_KEY && !tenantGeminiKey(t)) throw new Error("Las sugerencias necesitan GEMINI_API_KEY en el servidor");
  const b = db.prepare("SELECT contact_phone, currency, country FROM billing WHERE tenant_id = ?").get(t.id) as { contact_phone?: string; currency?: string; country?: string } | undefined;
  const base = buildSystemPrompt(t, clientCountry(b));
  const task = mode === "improve"
    ? `Ahora NO hablas con el cliente: ayudas a una persona del equipo de ${t.name} que está atendiendo este chat.
Mejora el borrador que escribió: corrige ortografía, hazlo claro, cálido y profesional, con formato de WhatsApp, sin inventar datos que no estén en la información del negocio ni en el borrador.
Devuelve 2 versiones: la primera muy parecida al borrador pero pulida; la segunda un poco más persuasiva y orientada a cerrar (cita, compra o siguiente paso).`
    : `Ahora NO hablas con el cliente: ayudas a una persona del equipo de ${t.name} que está atendiendo este chat.
Propón 3 respuestas distintas que esa persona podría enviar AHORA al último mensaje del cliente:
1) directa y útil, 2) cálida y cercana, 3) orientada a cerrar (agendar, comprar o dar el siguiente paso).
Cada una lista para enviar por WhatsApp, breve (1 a 3 frases), en el idioma del cliente, usando solo la información del negocio. Si falta un dato, propón preguntarlo o decir que se confirma.`;
  const prompt = `${task}

CONVERSACIÓN (más reciente al final):
${transcript(c.id) || "(sin mensajes)"}
${mode === "improve" ? `\nBORRADOR DEL ASESOR:\n${draft.slice(0, 1500)}` : ""}

Responde SOLO con JSON: {"respuestas": ["...", "..."]}`;

  const res = await generateWithFallback(modelChain(t.model), (model) => ({
    model,
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    config: {
      systemInstruction: base,
      responseMimeType: "application/json",
      temperature: 0.7,
      maxOutputTokens: 900,
      ...(/gemini-([3-9]|\d{2})/.test(model) && { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }),
    },
  }), tenantGeminiKeys(t));
  const um = res.usageMetadata;
  if (um) aiUsage.add(t.id, "gemini", um.promptTokenCount ?? 0, (um.candidatesTokenCount ?? 0) + (um.thoughtsTokenCount ?? 0));
  let list: unknown = [];
  try { list = JSON.parse(res.text ?? "{}").respuestas; } catch { list = []; }
  return (Array.isArray(list) ? list : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 3);
}
